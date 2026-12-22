import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type {
  AchillesEvidenceItem,
  AchillesRunRecord,
  AchillesTargetScore,
  AlertLogEntry,
  ChannelClass,
  ModelHealthRow,
  MonitoredModel,
  PelicanRunDetail,
  PelicanRunRecord,
  PelicanSubScores,
  ProductionStatus,
  PulseSettings,
  SparkPoint,
} from "../shared/types.ts";

export const DEFAULT_SETTINGS: PulseSettings = {
  judgeModel: "",
  judgeMode: "auto",
  pelicanReasoningEffort: "default",
  achillesReasoningEffort: "none",
  concurrency: 3,
  timeoutMs: 360_000,
  pelicanSchedule: {
    enabled: false,
    intervalMinutes: 360, // 6 hours
  },
  achillesSchedule: {
    enabled: false,
    intervalMinutes: 1440, // 24 hours
    autoEscalateDeep: true,
  },
  alerts: {
    enabled: true,
    dropPercentThreshold: 15,
    baselineMinSamples: 3,
    enableGlobalMinScore: false,
    minScoreThreshold: 55,
    alertOnSpoof: true,
    cooldownMinutes: 360,
    reuseGatewayNotify: false,
    channels: [],
  },
  maxArtworkStorageMb: 32,
  communityIndex: {
    mode: "offline",
    endpointUrl: "",
  },
};

function median(sorted: number[]): number | null {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
}

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] ?? sorted[base];
  return Math.round((sorted[base] + rest * (next - sorted[base])) * 10) / 10;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class PulseStore {
  readonly db: Database;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = dirname(dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {}
    }
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      try {
        chmodSync(dbPath, 0o600);
      } catch {}
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS monitored_models (
        model_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_class TEXT NOT NULL DEFAULT 'unknown',
        claimed_family TEXT,
        custom_min_score REAL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pelican_runs (
        id TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        total_score REAL,
        sub_scores_json TEXT,
        judge_mode TEXT,
        judge_model TEXT,
        rubric_version TEXT NOT NULL,
        benchmark_id TEXT NOT NULL,
        summary TEXT,
        defects_json TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        output_length INTEGER NOT NULL DEFAULT 0,
        actual_route TEXT,
        error TEXT,
        artwork_kind TEXT,
        artwork_gzip BLOB,
        collage_gzip BLOB,
        blob_bytes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pelican_model_time ON pelican_runs(model_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS achilles_runs (
        id TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        source TEXT NOT NULL,
        mode TEXT NOT NULL,
        claimed_family TEXT,
        verdict TEXT NOT NULL,
        top_family TEXT,
        top_target_label TEXT,
        top_failures INTEGER NOT NULL DEFAULT 0,
        top_total INTEGER NOT NULL DEFAULT 0,
        total_probes INTEGER NOT NULL DEFAULT 0,
        actual_route TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        target_scores_json TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_achilles_model_time ON achilles_runs(model_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS alert_logs (
        id TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        channel_results_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_alerts_model_kind_time ON alert_logs(model_id, kind, created_at DESC);
    `);

    // Idempotent column migration for existing DBs
    try {
      this.db.exec("ALTER TABLE monitored_models ADD COLUMN custom_min_score REAL;");
    } catch {}
  }

  close() {
    this.db.close();
  }

  getSettings(): PulseSettings {
    const row = this.db.query("SELECT value FROM settings WHERE key = 'pulse_settings'").get() as { value: string } | null;
    if (!row) return structuredClone(DEFAULT_SETTINGS);
    const parsed = safeJsonParse<Partial<PulseSettings>>(row.value, {});
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      pelicanSchedule: { ...DEFAULT_SETTINGS.pelicanSchedule, ...(parsed.pelicanSchedule ?? {}) },
      achillesSchedule: { ...DEFAULT_SETTINGS.achillesSchedule, ...(parsed.achillesSchedule ?? {}) },
      alerts: {
        ...DEFAULT_SETTINGS.alerts,
        ...(parsed.alerts ?? {}),
        dropPercentThreshold:
          parsed.alerts?.dropPercentThreshold ??
          parsed.alerts?.dropDeltaThreshold ??
          DEFAULT_SETTINGS.alerts.dropPercentThreshold,
        baselineMinSamples: parsed.alerts?.baselineMinSamples ?? DEFAULT_SETTINGS.alerts.baselineMinSamples,
        enableGlobalMinScore:
          parsed.alerts?.enableGlobalMinScore ?? DEFAULT_SETTINGS.alerts.enableGlobalMinScore,
        channels: Array.isArray(parsed.alerts?.channels) ? parsed.alerts.channels : [],
      },
      communityIndex: { ...DEFAULT_SETTINGS.communityIndex, ...(parsed.communityIndex ?? {}) },
    };
  }

  saveSettings(next: PulseSettings): PulseSettings {
    const clean: PulseSettings = {
      judgeModel: String(next.judgeModel ?? "").trim(),
      judgeMode: ["auto", "vision", "code"].includes(next.judgeMode) ? next.judgeMode : "auto",
      pelicanReasoningEffort: ["default", "none", "low", "medium", "high"].includes(next.pelicanReasoningEffort)
        ? next.pelicanReasoningEffort
        : "default",
      achillesReasoningEffort: ["none", "low", "default"].includes(next.achillesReasoningEffort)
        ? next.achillesReasoningEffort
        : "none",
      concurrency: Math.min(4, Math.max(1, Math.round(Number(next.concurrency) || 2))),
      timeoutMs: Math.min(900_000, Math.max(30_000, Math.round(Number(next.timeoutMs) || 360_000))),
      pelicanSchedule: {
        enabled: Boolean(next.pelicanSchedule?.enabled),
        intervalMinutes: Math.min(10080, Math.max(60, Math.round(Number(next.pelicanSchedule?.intervalMinutes) || 360))),
      },
      achillesSchedule: {
        enabled: Boolean(next.achillesSchedule?.enabled),
        intervalMinutes: Math.min(10080, Math.max(60, Math.round(Number(next.achillesSchedule?.intervalMinutes) || 1440))),
        autoEscalateDeep: next.achillesSchedule?.autoEscalateDeep !== false,
      },
      alerts: {
        enabled: next.alerts?.enabled !== false,
        dropPercentThreshold: Math.min(
          60,
          Math.max(5, Math.round(Number(next.alerts?.dropPercentThreshold ?? next.alerts?.dropDeltaThreshold) || 15)),
        ),
        baselineMinSamples: Math.min(10, Math.max(2, Math.round(Number(next.alerts?.baselineMinSamples) || 3))),
        enableGlobalMinScore: Boolean(next.alerts?.enableGlobalMinScore),
        minScoreThreshold: Math.min(95, Math.max(5, Math.round(Number(next.alerts?.minScoreThreshold) || 55))),
        alertOnSpoof: next.alerts?.alertOnSpoof !== false,
        cooldownMinutes: Math.min(10080, Math.max(5, Math.round(Number(next.alerts?.cooldownMinutes) || 360))),
        reuseGatewayNotify: Boolean(next.alerts?.reuseGatewayNotify),
        channels: Array.isArray(next.alerts?.channels) ? next.alerts.channels.slice(0, 16) : [],
      },
      maxArtworkStorageMb: Math.min(512, Math.max(4, Math.round(Number(next.maxArtworkStorageMb) || 32))),
      communityIndex: {
        mode: ["offline", "readonly", "contribute"].includes(next.communityIndex?.mode)
          ? next.communityIndex.mode
          : "offline",
        endpointUrl: String(next.communityIndex?.endpointUrl ?? "").trim(),
      },
    };
    this.db
      .query("INSERT INTO settings(key, value) VALUES('pulse_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(clean));
    this.enforceArtworkStorageBudget(clean.maxArtworkStorageMb);
    return clean;
  }

  getScheduleState(): {
    pelicanIntervalMinutes: number | null;
    nextPelicanRunAt: number | null;
    lastPelicanScheduledAt: number | null;
    achillesIntervalMinutes: number | null;
    nextAchillesRunAt: number | null;
    lastAchillesScheduledAt: number | null;
  } {
    const empty = {
      pelicanIntervalMinutes: null,
      nextPelicanRunAt: null,
      lastPelicanScheduledAt: null,
      achillesIntervalMinutes: null,
      nextAchillesRunAt: null,
      lastAchillesScheduledAt: null,
    };
    const row = this.db.query("SELECT value FROM settings WHERE key = 'schedule_state'").get() as { value: string } | null;
    if (!row) return empty;
    const parsed = safeJsonParse<Partial<typeof empty>>(row.value, {});
    return {
      pelicanIntervalMinutes:
        typeof parsed.pelicanIntervalMinutes === "number" ? parsed.pelicanIntervalMinutes : null,
      nextPelicanRunAt: typeof parsed.nextPelicanRunAt === "number" ? parsed.nextPelicanRunAt : null,
      lastPelicanScheduledAt:
        typeof parsed.lastPelicanScheduledAt === "number" ? parsed.lastPelicanScheduledAt : null,
      achillesIntervalMinutes:
        typeof parsed.achillesIntervalMinutes === "number" ? parsed.achillesIntervalMinutes : null,
      nextAchillesRunAt: typeof parsed.nextAchillesRunAt === "number" ? parsed.nextAchillesRunAt : null,
      lastAchillesScheduledAt:
        typeof parsed.lastAchillesScheduledAt === "number" ? parsed.lastAchillesScheduledAt : null,
    };
  }

  saveScheduleState(state: {
    pelicanIntervalMinutes: number | null;
    nextPelicanRunAt: number | null;
    lastPelicanScheduledAt: number | null;
    achillesIntervalMinutes: number | null;
    nextAchillesRunAt: number | null;
    lastAchillesScheduledAt: number | null;
  }): void {
    this.db
      .query(
        "INSERT INTO settings(key, value) VALUES('schedule_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify(state));
  }

  getLatestRunTimestamps(): { latestPelicanAt: number | null; latestAchillesAt: number | null } {
    const pel = this.db
      .query(
        `SELECT MAX(p.created_at) AS ts
         FROM pelican_runs p
         INNER JOIN monitored_models m ON m.model_id = p.model_id AND m.enabled = 1
         WHERE p.source != 'lab'`,
      )
      .get() as { ts: number | null } | null;
    const ach = this.db
      .query(
        `SELECT MAX(a.created_at) AS ts
         FROM achilles_runs a
         INNER JOIN monitored_models m ON m.model_id = a.model_id AND m.enabled = 1
         WHERE a.source != 'lab'`,
      )
      .get() as { ts: number | null } | null;
    return {
      latestPelicanAt: pel?.ts ?? null,
      latestAchillesAt: ach?.ts ?? null,
    };
  }

  listMonitoredModels(): MonitoredModel[] {
    const rows = this.db
      .query(
        "SELECT model_id, display_name, provider, channel_class, claimed_family, custom_min_score, enabled, created_at FROM monitored_models ORDER BY created_at ASC",
      )
      .all() as Array<{
      model_id: string;
      display_name: string;
      provider: string;
      channel_class: string;
      claimed_family: string | null;
      custom_min_score: number | null;
      enabled: number;
      created_at: number;
    }>;
    return rows.map((r) => ({
      modelId: r.model_id,
      displayName: r.display_name,
      provider: r.provider,
      channelClass: (r.channel_class as ChannelClass) || "unknown",
      claimedFamily: r.claimed_family,
      customMinScore: r.custom_min_score == null ? null : Number(r.custom_min_score),
      enabled: r.enabled === 1,
      createdAt: r.created_at,
    }));
  }

  upsertMonitoredModel(
    model: Omit<MonitoredModel, "createdAt" | "customMinScore"> & {
      createdAt?: number;
      customMinScore?: number | null;
    },
  ): MonitoredModel {
    const now = model.createdAt ?? Date.now();
    const existing = this.db
      .query("SELECT custom_min_score FROM monitored_models WHERE model_id = ?")
      .get(model.modelId) as { custom_min_score: number | null } | null;
    const customMin =
      model.customMinScore !== undefined
        ? model.customMinScore
        : existing?.custom_min_score ?? null;
    this.db
      .query(`
        INSERT INTO monitored_models(model_id, display_name, provider, channel_class, claimed_family, custom_min_score, enabled, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model_id) DO UPDATE SET
          display_name = excluded.display_name,
          provider = excluded.provider,
          channel_class = excluded.channel_class,
          claimed_family = excluded.claimed_family,
          custom_min_score = excluded.custom_min_score,
          enabled = excluded.enabled
      `)
      .run(
        model.modelId,
        model.displayName,
        model.provider,
        model.channelClass,
        model.claimedFamily,
        customMin,
        model.enabled ? 1 : 0,
        now,
      );
    return { ...model, customMinScore: customMin, createdAt: now };
  }

  setModelCustomMinScore(modelId: string, customMinScore: number | null): void {
    const clean =
      customMinScore === null || customMinScore === undefined || Number.isNaN(Number(customMinScore))
        ? null
        : Math.min(98, Math.max(5, Math.round(Number(customMinScore))));
    this.db
      .query("UPDATE monitored_models SET custom_min_score = ? WHERE model_id = ?")
      .run(clean, modelId);
  }

  removeMonitoredModel(modelId: string): void {
    this.db.query("DELETE FROM monitored_models WHERE model_id = ?").run(modelId);
  }

  insertPelicanRun(
    record: Omit<PelicanRunRecord, "hasArtwork" | "hasCollage"> & {
      artworkKind?: "svg" | "html" | null;
      artworkCode?: string | null;
      collageDataUrl?: string | null;
    },
  ): PelicanRunRecord {
    const artworkGzip = record.artworkCode ? gzipSync(Buffer.from(record.artworkCode, "utf8")) : null;
    const collageGzip = record.collageDataUrl ? gzipSync(Buffer.from(record.collageDataUrl, "utf8")) : null;
    const blobBytes = (artworkGzip?.length ?? 0) + (collageGzip?.length ?? 0);

    this.db
      .query(`
        INSERT INTO pelican_runs(
          id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
          rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
          actual_route, error, artwork_kind, artwork_gzip, collage_gzip, blob_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.modelId,
        record.source,
        record.status,
        record.totalScore,
        record.subScores ? JSON.stringify(record.subScores) : null,
        record.judgeMode,
        record.judgeModel,
        record.rubricVersion,
        record.benchmarkId,
        record.summary,
        JSON.stringify(record.defects ?? []),
        record.latencyMs,
        record.outputLength,
        record.actualRoute,
        record.error,
        record.artworkKind ?? null,
        artworkGzip,
        collageGzip,
        blobBytes,
        record.createdAt,
      );

    this.enforceArtworkStorageBudget(this.getSettings().maxArtworkStorageMb);

    return {
      id: record.id,
      modelId: record.modelId,
      source: record.source,
      status: record.status,
      totalScore: record.totalScore,
      subScores: record.subScores,
      judgeMode: record.judgeMode,
      judgeModel: record.judgeModel,
      rubricVersion: record.rubricVersion,
      benchmarkId: record.benchmarkId,
      summary: record.summary,
      defects: record.defects ?? [],
      latencyMs: record.latencyMs,
      outputLength: record.outputLength,
      actualRoute: record.actualRoute,
      error: record.error,
      hasArtwork: Boolean(artworkGzip),
      hasCollage: Boolean(collageGzip),
      createdAt: record.createdAt,
    };
  }

  enforceArtworkStorageBudget(maxMb: number) {
    const capBytes = Math.max(4, maxMb) * 1024 * 1024;
    const totalRow = this.db.query("SELECT COALESCE(SUM(blob_bytes), 0) AS total FROM pelican_runs").get() as { total: number };
    let total = totalRow?.total ?? 0;
    if (total <= capBytes) return;

    const oldRows = this.db
      .query("SELECT id, blob_bytes FROM pelican_runs WHERE blob_bytes > 0 ORDER BY created_at ASC")
      .all() as Array<{ id: string; blob_bytes: number }>;

    const clearStmt = this.db.query(
      "UPDATE pelican_runs SET artwork_gzip = NULL, collage_gzip = NULL, blob_bytes = 0 WHERE id = ?",
    );
    for (const row of oldRows) {
      if (total <= capBytes) break;
      clearStmt.run(row.id);
      total -= row.blob_bytes;
    }
  }

  listPelicanRuns(modelId: string, limit = 120): PelicanRunRecord[] {
    const rows = this.db
      .query(`
        SELECT id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
               rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
               actual_route, error, (artwork_gzip IS NOT NULL) AS has_artwork,
               (collage_gzip IS NOT NULL) AS has_collage, created_at
        FROM pelican_runs
        WHERE model_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(modelId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapPelicanRow(r));
  }

  getPelicanRunDetail(id: string): PelicanRunDetail | null {
    const row = this.db
      .query(`
        SELECT id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
               rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
               actual_route, error, artwork_kind, artwork_gzip, collage_gzip,
               (artwork_gzip IS NOT NULL) AS has_artwork,
               (collage_gzip IS NOT NULL) AS has_collage, created_at
        FROM pelican_runs WHERE id = ?
      `)
      .get(id) as Record<string, unknown> | null;
    if (!row) return null;

    const base = this.mapPelicanRow(row);
    const artworkGzip = row.artwork_gzip as Uint8Array | null;
    const collageGzip = row.collage_gzip as Uint8Array | null;
    return {
      ...base,
      artworkKind: (row.artwork_kind as "svg" | "html" | null) ?? null,
      artworkCode: artworkGzip ? gunzipSync(Buffer.from(artworkGzip)).toString("utf8") : null,
      collageDataUrl: collageGzip ? gunzipSync(Buffer.from(collageGzip)).toString("utf8") : null,
    };
  }

  private mapPelicanRow(r: Record<string, unknown>): PelicanRunRecord {
    return {
      id: String(r.id),
      modelId: String(r.model_id),
      source: r.source as PelicanRunRecord["source"],
      status: r.status as PelicanRunRecord["status"],
      totalScore: r.total_score == null ? null : Number(r.total_score),
      subScores: safeJsonParse<PelicanSubScores | null>(r.sub_scores_json as string | null, null),
      judgeMode: (r.judge_mode as PelicanRunRecord["judgeMode"]) ?? null,
      judgeModel: (r.judge_model as string | null) ?? null,
      rubricVersion: String(r.rubric_version),
      benchmarkId: String(r.benchmark_id),
      summary: (r.summary as string | null) ?? null,
      defects: safeJsonParse<string[]>(r.defects_json as string | null, []),
      latencyMs: Number(r.latency_ms ?? 0),
      outputLength: Number(r.output_length ?? 0),
      actualRoute: (r.actual_route as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      hasArtwork: Boolean(r.has_artwork),
      hasCollage: Boolean(r.has_collage),
      createdAt: Number(r.created_at),
    };
  }

  insertAchillesRun(record: AchillesRunRecord): AchillesRunRecord {
    this.db
      .query(`
        INSERT INTO achilles_runs(
          id, model_id, source, mode, claimed_family, verdict, top_family, top_target_label,
          top_failures, top_total, total_probes, actual_route, latency_ms,
          target_scores_json, evidence_json, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.modelId,
        record.source,
        record.mode,
        record.claimedFamily,
        record.verdict,
        record.topFamily,
        record.topTargetLabel,
        record.topFailures,
        record.topTotal,
        record.totalProbes,
        record.actualRoute,
        record.latencyMs,
        JSON.stringify(record.targetScores ?? []),
        JSON.stringify(record.evidence ?? []),
        record.error,
        record.createdAt,
      );
    return record;
  }

  listAchillesRuns(modelId: string, limit = 40): AchillesRunRecord[] {
    const rows = this.db
      .query(`
        SELECT * FROM achilles_runs
        WHERE model_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(modelId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      modelId: String(r.model_id),
      source: r.source as AchillesRunRecord["source"],
      mode: r.mode as AchillesRunRecord["mode"],
      claimedFamily: (r.claimed_family as string | null) ?? null,
      verdict: r.verdict as AchillesRunRecord["verdict"],
      topFamily: (r.top_family as string | null) ?? null,
      topTargetLabel: (r.top_target_label as string | null) ?? null,
      topFailures: Number(r.top_failures ?? 0),
      topTotal: Number(r.top_total ?? 0),
      totalProbes: Number(r.total_probes ?? 0),
      actualRoute: (r.actual_route as string | null) ?? null,
      latencyMs: Number(r.latency_ms ?? 0),
      targetScores: safeJsonParse<AchillesTargetScore[]>(r.target_scores_json as string | null, []),
      evidence: safeJsonParse<AchillesEvidenceItem[]>(r.evidence_json as string | null, []),
      error: (r.error as string | null) ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  insertAlertLog(entry: AlertLogEntry): void {
    this.db
      .query(`
        INSERT INTO alert_logs(id, model_id, kind, title, body, delivered, channel_results_json, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.modelId,
        entry.kind,
        entry.title,
        entry.body,
        entry.delivered ? 1 : 0,
        JSON.stringify(entry.channelResults ?? []),
        entry.createdAt,
      );
  }

  listAlertLogs(limit = 50): AlertLogEntry[] {
    const rows = this.db
      .query("SELECT * FROM alert_logs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      modelId: String(r.model_id),
      kind: r.kind as AlertLogEntry["kind"],
      title: String(r.title),
      body: String(r.body),
      delivered: Boolean(r.delivered),
      channelResults: safeJsonParse(r.channel_results_json as string | null, []),
      createdAt: Number(r.created_at),
    }));
  }

  lastAlertAt(modelId: string, kind: AlertLogEntry["kind"]): number | null {
    const row = this.db
      .query("SELECT created_at FROM alert_logs WHERE model_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1")
      .get(modelId, kind) as { created_at: number } | null;
    return row ? row.created_at : null;
  }

  getStorageBytes(): number {
    if (this.dbPath === ":memory:") return 0;
    try {
      return statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }

  getDashboardRows(now = Date.now()): ModelHealthRow[] {
    const settings = this.getSettings();
    const monitored = this.listMonitoredModels();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;

    return monitored.map((m) => {
      const pelicanRuns = this.listPelicanRuns(m.modelId, 60);
      const achillesRuns = this.listAchillesRuns(m.modelId, 5);

      const latestPelican = pelicanRuns[0] ?? null;
      const latestScored = pelicanRuns.find((r) => r.totalScore !== null) ?? null;
      const latestAchilles = achillesRuns[0] ?? null;

      // Adaptive rolling baseline: use recent scored history (excluding the latest run) once enough samples exist.
      const baselineMinSamples = Math.max(2, settings.alerts.baselineMinSamples || 3);
      const dropPctThreshold = Math.max(5, settings.alerts.dropPercentThreshold || 15);
      const warnPctThreshold = Math.max(6, Math.round(dropPctThreshold * 0.65));

      const allScoredRuns = pelicanRuns.filter((r) => r.totalScore !== null);
      const scored7dRuns = allScoredRuns.filter((r) => r.createdAt >= sevenDaysAgo);
      const windowRuns = scored7dRuns.length >= baselineMinSamples + 1 ? scored7dRuns : allScoredRuns.slice(0, 21);
      const priorRuns = windowRuns.length >= 2 ? windowRuns.slice(1) : [];
      const baselinePriorCount = priorRuns.length;
      const baselineReady = baselinePriorCount >= baselineMinSamples;

      const sortedRef = priorRuns.map((r) => r.totalScore as number).sort((a, b) => a - b);
      const baseline7d = baselinePriorCount >= 1 ? median(sortedRef) : null;
      const baselineP25 = baselineReady ? quantile(sortedRef, 0.25) : null;
      const baselineP75 = baselineReady ? quantile(sortedRef, 0.75) : null;
      const latestScore = latestScored?.totalScore ?? null;

      const deltaFromBaseline =
        latestScore !== null && baseline7d !== null && baselinePriorCount >= 1
          ? Math.round((latestScore - baseline7d) * 10) / 10
          : null;
      const deltaPercentFromBaseline =
        latestScore !== null && baseline7d !== null && baseline7d > 0 && baselinePriorCount >= 1
          ? Math.round(((latestScore - baseline7d) / baseline7d) * 100)
          : null;

      // Per-model effective warning threshold (adaptive % drop vs per-model custom floor vs optional global floor)
      const adaptiveThreshold =
        baselineReady && baseline7d !== null
          ? Math.max(1, Math.round(baseline7d * (1 - dropPctThreshold / 100)))
          : null;
      const customMinScore = m.customMinScore ?? null;
      const globalMinScore = settings.alerts.enableGlobalMinScore ? settings.alerts.minScoreThreshold : null;

      const candidates: Array<{ value: number; source: "custom" | "adaptive" | "global" }> = [];
      if (customMinScore !== null) candidates.push({ value: customMinScore, source: "custom" });
      if (adaptiveThreshold !== null) candidates.push({ value: adaptiveThreshold, source: "adaptive" });
      if (globalMinScore !== null) candidates.push({ value: globalMinScore, source: "global" });
      candidates.sort((a, b) => b.value - a.value);
      const effectiveWarningThreshold = candidates[0]?.value ?? null;
      const warningThresholdSource = candidates[0]?.source ?? null;

      // Baseline sub-scores (median per cognitive dimension across prior scored runs) for radar comparison
      const refSubRuns = priorRuns
        .map((r) => r.subScores)
        .filter((s): s is PelicanSubScores => Boolean(s));
      const baselineSubScores: PelicanSubScores | null =
        refSubRuns.length >= 2
          ? {
              staticGate: median(refSubRuns.map((s) => s.staticGate).sort((a, b) => a - b)) ?? 0,
              spatial: median(refSubRuns.map((s) => s.spatial).sort((a, b) => a - b)) ?? 0,
              alignment: median(refSubRuns.map((s) => s.alignment).sort((a, b) => a - b)) ?? 0,
              geometry: median(refSubRuns.map((s) => s.geometry).sort((a, b) => a - b)) ?? 0,
              kinematics: median(refSubRuns.map((s) => s.kinematics).sort((a, b) => a - b)) ?? 0,
            }
          : null;

      const suspectedFamily =
        latestAchilles?.verdict === "suspected_spoof" ? latestAchilles.topFamily : null;

      let productionStatus: ProductionStatus = "untested";
      let productionReason = "尚未采集检测数据，点击立即体检";

      if (latestAchilles?.verdict === "suspected_spoof") {
        productionStatus = "spoof";
        productionReason = `高度疑似套壳：命中 ${latestAchilles.topFamily}（${latestAchilles.topFailures}/${latestAchilles.topTotal}），建议立即核查渠道`;
      } else if (latestScore !== null) {
        if (customMinScore !== null && latestScore < customMinScore) {
          productionStatus = "degraded";
          productionReason = `当前智分 ${latestScore} 低于该模型自定义阈值（${customMinScore}），建议排查`;
        } else if (
          baselineReady &&
          deltaPercentFromBaseline !== null &&
          deltaPercentFromBaseline <= -dropPctThreshold
        ) {
          productionStatus = "degraded";
          productionReason = `智分较自身基线（${baseline7d}）骤降 ${Math.abs(deltaPercentFromBaseline)}%（跌破 -${dropPctThreshold}% 预警线），疑似降智`;
        } else if (globalMinScore !== null && latestScore < globalMinScore) {
          productionStatus = "degraded";
          productionReason = `当前智分 ${latestScore} 低于全局固定下限（${globalMinScore}），建议排查`;
        } else if (latestPelican && latestPelican.status !== "completed") {
          productionStatus = "warning";
          productionReason = `最近一次巡检异常（${latestPelican.error || latestPelican.status}），沿用前次有效智分`;
        } else if (
          baselineReady &&
          deltaPercentFromBaseline !== null &&
          deltaPercentFromBaseline <= -warnPctThreshold
        ) {
          productionStatus = "warning";
          productionReason = `智分较自身基线（${baseline7d}）回落 ${Math.abs(deltaPercentFromBaseline)}%，建议持续观察`;
        } else {
          productionStatus = "healthy";
          if (!baselineReady) {
            productionReason =
              allScoredRuns.length >= baselineMinSamples
                ? `已攒够 ${baselineMinSamples} 次基线样本，下次采样起自动启用 -${dropPctThreshold}% 降智预警`
                : `基线累积中（${allScoredRuns.length}/${baselineMinSamples}），满 ${baselineMinSamples} 次历史后自动启用 -${dropPctThreshold}% 自适应降智预警`;
          } else {
            productionReason =
              latestAchilles?.verdict === "verified"
                ? `智力稳定且血统吻合（${latestAchilles.topFamily}），生产可用`
                : latestAchilles?.verdict === "closed_clean"
                  ? "智力稳定，未检出已知开源词表套壳痕迹，生产可用"
                  : "智力表现稳定（尚未执行血统验真）";
          }
        }
      } else if (latestPelican) {
        productionStatus = "warning";
        productionReason = `最近检测失败：${latestPelican.error || latestPelican.status}`;
      } else if (latestAchilles) {
        productionStatus = latestAchilles.verdict === "error" ? "warning" : "healthy";
        productionReason =
          latestAchilles.verdict === "verified"
            ? `血统吻合（${latestAchilles.topFamily}），尚未跑智力评分`
            : latestAchilles.verdict === "closed_clean"
              ? "未检出套壳痕迹，尚未跑智力评分"
              : `血统检测异常：${latestAchilles.error || latestAchilles.verdict}`;
      }

      const sparkline: SparkPoint[] = pelicanRuns
        .slice(0, 40)
        .reverse()
        .map((r) => ({
          id: r.id,
          score: r.totalScore,
          subScores: r.subScores,
          createdAt: r.createdAt,
          judgeModel: r.judgeModel,
          judgeMode: r.judgeMode,
          status: r.status,
          hasArtwork: r.hasArtwork,
          summary: r.summary,
        }));

      return {
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        channelClass: m.channelClass,
        claimedFamily: m.claimedFamily,
        enabled: m.enabled,
        latestScore,
        latestSubScores: latestScored?.subScores ?? null,
        baselineSubScores,
        latestSummary: latestScored?.summary ?? null,
        latestDefects: latestScored?.defects ?? [],
        latestLatencyMs: latestScored?.latencyMs ?? latestPelican?.latencyMs ?? null,
        baseline7d,
        baselineP25,
        baselineP75,
        deltaFromBaseline,
        deltaPercentFromBaseline,
        sampleCount7d: allScoredRuns.length,
        baselinePriorCount,
        baselineMinSamples,
        baselineReady,
        customMinScore,
        effectiveWarningThreshold,
        warningThresholdSource,
        latestJudgeMode: latestScored?.judgeMode ?? null,
        latestJudgeModel: latestScored?.judgeModel ?? null,
        latestPelicanAt: latestPelican?.createdAt ?? null,
        latestPelicanId: latestScored?.id ?? latestPelican?.id ?? null,
        latestVerdict: latestAchilles?.verdict ?? null,
        suspectedFamily,
        latestAchillesAt: latestAchilles?.createdAt ?? null,
        latestAchillesId: latestAchilles?.id ?? null,
        latestAchillesMode: latestAchilles?.mode ?? null,
        latestAchillesTargets: latestAchilles?.targetScores ?? [],
        productionStatus,
        productionReason,
        sparkline,
      };
    });
  }
}
