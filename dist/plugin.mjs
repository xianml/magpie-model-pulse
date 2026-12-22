// @bun
// src/server/server.ts
import http2 from "http";
import { randomBytes as randomBytes6, timingSafeEqual } from "crypto";
import { chmodSync as chmodSync2, existsSync, mkdirSync as mkdirSync2, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { readFile as readFile3 } from "fs/promises";
import { dirname as dirname2, extname, join as join4, normalize, resolve } from "path";
import { performance } from "perf_hooks";

// src/server/db.ts
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, statSync } from "fs";
import { dirname } from "path";
import { gzipSync, gunzipSync } from "zlib";
var DEFAULT_SETTINGS = {
  judgeModel: "",
  judgeMode: "auto",
  pelicanReasoningEffort: "default",
  achillesReasoningEffort: "none",
  concurrency: 3,
  timeoutMs: 360000,
  pelicanSchedule: {
    enabled: false,
    intervalMinutes: 360
  },
  achillesSchedule: {
    enabled: false,
    intervalMinutes: 1440,
    autoEscalateDeep: true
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
    channels: []
  },
  maxArtworkStorageMb: 32,
  communityIndex: {
    mode: "offline",
    endpointUrl: ""
  }
};
function median(sorted) {
  if (!sorted.length)
    return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2 * 10) / 10;
}
function quantile(sorted, q) {
  if (!sorted.length)
    return null;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] ?? sorted[base];
  return Math.round((sorted[base] + rest * (next - sorted[base])) * 10) / 10;
}
function safeJsonParse(raw, fallback) {
  if (!raw)
    return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

class PulseStore {
  db;
  dbPath;
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = dirname(dbPath);
      mkdirSync(dir, { recursive: true, mode: 448 });
      try {
        chmodSync(dir, 448);
      } catch {}
    }
    this.db = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      try {
        chmodSync(dbPath, 384);
      } catch {}
    }
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }
  migrate() {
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
    try {
      this.db.exec("ALTER TABLE monitored_models ADD COLUMN custom_min_score REAL;");
    } catch {}
  }
  close() {
    this.db.close();
  }
  getSettings() {
    const row = this.db.query("SELECT value FROM settings WHERE key = 'pulse_settings'").get();
    if (!row)
      return structuredClone(DEFAULT_SETTINGS);
    const parsed = safeJsonParse(row.value, {});
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      pelicanSchedule: { ...DEFAULT_SETTINGS.pelicanSchedule, ...parsed.pelicanSchedule ?? {} },
      achillesSchedule: { ...DEFAULT_SETTINGS.achillesSchedule, ...parsed.achillesSchedule ?? {} },
      alerts: {
        ...DEFAULT_SETTINGS.alerts,
        ...parsed.alerts ?? {},
        dropPercentThreshold: parsed.alerts?.dropPercentThreshold ?? parsed.alerts?.dropDeltaThreshold ?? DEFAULT_SETTINGS.alerts.dropPercentThreshold,
        baselineMinSamples: parsed.alerts?.baselineMinSamples ?? DEFAULT_SETTINGS.alerts.baselineMinSamples,
        enableGlobalMinScore: parsed.alerts?.enableGlobalMinScore ?? DEFAULT_SETTINGS.alerts.enableGlobalMinScore,
        channels: Array.isArray(parsed.alerts?.channels) ? parsed.alerts.channels : []
      },
      communityIndex: { ...DEFAULT_SETTINGS.communityIndex, ...parsed.communityIndex ?? {} }
    };
  }
  saveSettings(next) {
    const clean = {
      judgeModel: String(next.judgeModel ?? "").trim(),
      judgeMode: ["auto", "vision", "code"].includes(next.judgeMode) ? next.judgeMode : "auto",
      pelicanReasoningEffort: ["default", "none", "low", "medium", "high"].includes(next.pelicanReasoningEffort) ? next.pelicanReasoningEffort : "default",
      achillesReasoningEffort: ["none", "low", "default"].includes(next.achillesReasoningEffort) ? next.achillesReasoningEffort : "none",
      concurrency: Math.min(4, Math.max(1, Math.round(Number(next.concurrency) || 2))),
      timeoutMs: Math.min(900000, Math.max(30000, Math.round(Number(next.timeoutMs) || 360000))),
      pelicanSchedule: {
        enabled: Boolean(next.pelicanSchedule?.enabled),
        intervalMinutes: Math.min(10080, Math.max(60, Math.round(Number(next.pelicanSchedule?.intervalMinutes) || 360)))
      },
      achillesSchedule: {
        enabled: Boolean(next.achillesSchedule?.enabled),
        intervalMinutes: Math.min(10080, Math.max(60, Math.round(Number(next.achillesSchedule?.intervalMinutes) || 1440))),
        autoEscalateDeep: next.achillesSchedule?.autoEscalateDeep !== false
      },
      alerts: {
        enabled: next.alerts?.enabled !== false,
        dropPercentThreshold: Math.min(60, Math.max(5, Math.round(Number(next.alerts?.dropPercentThreshold ?? next.alerts?.dropDeltaThreshold) || 15))),
        baselineMinSamples: Math.min(10, Math.max(2, Math.round(Number(next.alerts?.baselineMinSamples) || 3))),
        enableGlobalMinScore: Boolean(next.alerts?.enableGlobalMinScore),
        minScoreThreshold: Math.min(95, Math.max(5, Math.round(Number(next.alerts?.minScoreThreshold) || 55))),
        alertOnSpoof: next.alerts?.alertOnSpoof !== false,
        cooldownMinutes: Math.min(10080, Math.max(5, Math.round(Number(next.alerts?.cooldownMinutes) || 360))),
        reuseGatewayNotify: Boolean(next.alerts?.reuseGatewayNotify),
        channels: Array.isArray(next.alerts?.channels) ? next.alerts.channels.slice(0, 16) : []
      },
      maxArtworkStorageMb: Math.min(512, Math.max(4, Math.round(Number(next.maxArtworkStorageMb) || 32))),
      communityIndex: {
        mode: ["offline", "readonly", "contribute"].includes(next.communityIndex?.mode) ? next.communityIndex.mode : "offline",
        endpointUrl: String(next.communityIndex?.endpointUrl ?? "").trim()
      }
    };
    this.db.query("INSERT INTO settings(key, value) VALUES('pulse_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(clean));
    this.enforceArtworkStorageBudget(clean.maxArtworkStorageMb);
    return clean;
  }
  getScheduleState() {
    const empty = {
      pelicanIntervalMinutes: null,
      nextPelicanRunAt: null,
      lastPelicanScheduledAt: null,
      achillesIntervalMinutes: null,
      nextAchillesRunAt: null,
      lastAchillesScheduledAt: null
    };
    const row = this.db.query("SELECT value FROM settings WHERE key = 'schedule_state'").get();
    if (!row)
      return empty;
    const parsed = safeJsonParse(row.value, {});
    return {
      pelicanIntervalMinutes: typeof parsed.pelicanIntervalMinutes === "number" ? parsed.pelicanIntervalMinutes : null,
      nextPelicanRunAt: typeof parsed.nextPelicanRunAt === "number" ? parsed.nextPelicanRunAt : null,
      lastPelicanScheduledAt: typeof parsed.lastPelicanScheduledAt === "number" ? parsed.lastPelicanScheduledAt : null,
      achillesIntervalMinutes: typeof parsed.achillesIntervalMinutes === "number" ? parsed.achillesIntervalMinutes : null,
      nextAchillesRunAt: typeof parsed.nextAchillesRunAt === "number" ? parsed.nextAchillesRunAt : null,
      lastAchillesScheduledAt: typeof parsed.lastAchillesScheduledAt === "number" ? parsed.lastAchillesScheduledAt : null
    };
  }
  saveScheduleState(state) {
    this.db.query("INSERT INTO settings(key, value) VALUES('schedule_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(state));
  }
  getLatestRunTimestamps() {
    const pel = this.db.query(`SELECT MAX(p.created_at) AS ts
         FROM pelican_runs p
         INNER JOIN monitored_models m ON m.model_id = p.model_id AND m.enabled = 1
         WHERE p.source != 'lab'`).get();
    const ach = this.db.query(`SELECT MAX(a.created_at) AS ts
         FROM achilles_runs a
         INNER JOIN monitored_models m ON m.model_id = a.model_id AND m.enabled = 1
         WHERE a.source != 'lab'`).get();
    return {
      latestPelicanAt: pel?.ts ?? null,
      latestAchillesAt: ach?.ts ?? null
    };
  }
  listMonitoredModels() {
    const rows = this.db.query("SELECT model_id, display_name, provider, channel_class, claimed_family, custom_min_score, enabled, created_at FROM monitored_models ORDER BY created_at ASC").all();
    return rows.map((r) => ({
      modelId: r.model_id,
      displayName: r.display_name,
      provider: r.provider,
      channelClass: r.channel_class || "unknown",
      claimedFamily: r.claimed_family,
      customMinScore: r.custom_min_score == null ? null : Number(r.custom_min_score),
      enabled: r.enabled === 1,
      createdAt: r.created_at
    }));
  }
  upsertMonitoredModel(model) {
    const now = model.createdAt ?? Date.now();
    const existing = this.db.query("SELECT custom_min_score FROM monitored_models WHERE model_id = ?").get(model.modelId);
    const customMin = model.customMinScore !== undefined ? model.customMinScore : existing?.custom_min_score ?? null;
    this.db.query(`
        INSERT INTO monitored_models(model_id, display_name, provider, channel_class, claimed_family, custom_min_score, enabled, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model_id) DO UPDATE SET
          display_name = excluded.display_name,
          provider = excluded.provider,
          channel_class = excluded.channel_class,
          claimed_family = excluded.claimed_family,
          custom_min_score = excluded.custom_min_score,
          enabled = excluded.enabled
      `).run(model.modelId, model.displayName, model.provider, model.channelClass, model.claimedFamily, customMin, model.enabled ? 1 : 0, now);
    return { ...model, customMinScore: customMin, createdAt: now };
  }
  setModelCustomMinScore(modelId, customMinScore) {
    const clean = customMinScore === null || customMinScore === undefined || Number.isNaN(Number(customMinScore)) ? null : Math.min(98, Math.max(5, Math.round(Number(customMinScore))));
    this.db.query("UPDATE monitored_models SET custom_min_score = ? WHERE model_id = ?").run(clean, modelId);
  }
  removeMonitoredModel(modelId) {
    this.db.query("DELETE FROM monitored_models WHERE model_id = ?").run(modelId);
  }
  insertPelicanRun(record) {
    const artworkGzip = record.artworkCode ? gzipSync(Buffer.from(record.artworkCode, "utf8")) : null;
    const collageGzip = record.collageDataUrl ? gzipSync(Buffer.from(record.collageDataUrl, "utf8")) : null;
    const blobBytes = (artworkGzip?.length ?? 0) + (collageGzip?.length ?? 0);
    this.db.query(`
        INSERT INTO pelican_runs(
          id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
          rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
          actual_route, error, artwork_kind, artwork_gzip, collage_gzip, blob_bytes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(record.id, record.modelId, record.source, record.status, record.totalScore, record.subScores ? JSON.stringify(record.subScores) : null, record.judgeMode, record.judgeModel, record.rubricVersion, record.benchmarkId, record.summary, JSON.stringify(record.defects ?? []), record.latencyMs, record.outputLength, record.actualRoute, record.error, record.artworkKind ?? null, artworkGzip, collageGzip, blobBytes, record.createdAt);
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
      createdAt: record.createdAt
    };
  }
  enforceArtworkStorageBudget(maxMb) {
    const capBytes = Math.max(4, maxMb) * 1024 * 1024;
    const totalRow = this.db.query("SELECT COALESCE(SUM(blob_bytes), 0) AS total FROM pelican_runs").get();
    let total = totalRow?.total ?? 0;
    if (total <= capBytes)
      return;
    const oldRows = this.db.query("SELECT id, blob_bytes FROM pelican_runs WHERE blob_bytes > 0 ORDER BY created_at ASC").all();
    const clearStmt = this.db.query("UPDATE pelican_runs SET artwork_gzip = NULL, collage_gzip = NULL, blob_bytes = 0 WHERE id = ?");
    for (const row of oldRows) {
      if (total <= capBytes)
        break;
      clearStmt.run(row.id);
      total -= row.blob_bytes;
    }
  }
  listPelicanRuns(modelId, limit = 120) {
    const rows = this.db.query(`
        SELECT id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
               rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
               actual_route, error, (artwork_gzip IS NOT NULL) AS has_artwork,
               (collage_gzip IS NOT NULL) AS has_collage, created_at
        FROM pelican_runs
        WHERE model_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(modelId, limit);
    return rows.map((r) => this.mapPelicanRow(r));
  }
  getPelicanRunDetail(id) {
    const row = this.db.query(`
        SELECT id, model_id, source, status, total_score, sub_scores_json, judge_mode, judge_model,
               rubric_version, benchmark_id, summary, defects_json, latency_ms, output_length,
               actual_route, error, artwork_kind, artwork_gzip, collage_gzip,
               (artwork_gzip IS NOT NULL) AS has_artwork,
               (collage_gzip IS NOT NULL) AS has_collage, created_at
        FROM pelican_runs WHERE id = ?
      `).get(id);
    if (!row)
      return null;
    const base = this.mapPelicanRow(row);
    const artworkGzip = row.artwork_gzip;
    const collageGzip = row.collage_gzip;
    return {
      ...base,
      artworkKind: row.artwork_kind ?? null,
      artworkCode: artworkGzip ? gunzipSync(Buffer.from(artworkGzip)).toString("utf8") : null,
      collageDataUrl: collageGzip ? gunzipSync(Buffer.from(collageGzip)).toString("utf8") : null
    };
  }
  mapPelicanRow(r) {
    return {
      id: String(r.id),
      modelId: String(r.model_id),
      source: r.source,
      status: r.status,
      totalScore: r.total_score == null ? null : Number(r.total_score),
      subScores: safeJsonParse(r.sub_scores_json, null),
      judgeMode: r.judge_mode ?? null,
      judgeModel: r.judge_model ?? null,
      rubricVersion: String(r.rubric_version),
      benchmarkId: String(r.benchmark_id),
      summary: r.summary ?? null,
      defects: safeJsonParse(r.defects_json, []),
      latencyMs: Number(r.latency_ms ?? 0),
      outputLength: Number(r.output_length ?? 0),
      actualRoute: r.actual_route ?? null,
      error: r.error ?? null,
      hasArtwork: Boolean(r.has_artwork),
      hasCollage: Boolean(r.has_collage),
      createdAt: Number(r.created_at)
    };
  }
  insertAchillesRun(record) {
    this.db.query(`
        INSERT INTO achilles_runs(
          id, model_id, source, mode, claimed_family, verdict, top_family, top_target_label,
          top_failures, top_total, total_probes, actual_route, latency_ms,
          target_scores_json, evidence_json, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(record.id, record.modelId, record.source, record.mode, record.claimedFamily, record.verdict, record.topFamily, record.topTargetLabel, record.topFailures, record.topTotal, record.totalProbes, record.actualRoute, record.latencyMs, JSON.stringify(record.targetScores ?? []), JSON.stringify(record.evidence ?? []), record.error, record.createdAt);
    return record;
  }
  listAchillesRuns(modelId, limit = 40) {
    const rows = this.db.query(`
        SELECT * FROM achilles_runs
        WHERE model_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(modelId, limit);
    return rows.map((r) => ({
      id: String(r.id),
      modelId: String(r.model_id),
      source: r.source,
      mode: r.mode,
      claimedFamily: r.claimed_family ?? null,
      verdict: r.verdict,
      topFamily: r.top_family ?? null,
      topTargetLabel: r.top_target_label ?? null,
      topFailures: Number(r.top_failures ?? 0),
      topTotal: Number(r.top_total ?? 0),
      totalProbes: Number(r.total_probes ?? 0),
      actualRoute: r.actual_route ?? null,
      latencyMs: Number(r.latency_ms ?? 0),
      targetScores: safeJsonParse(r.target_scores_json, []),
      evidence: safeJsonParse(r.evidence_json, []),
      error: r.error ?? null,
      createdAt: Number(r.created_at)
    }));
  }
  insertAlertLog(entry) {
    this.db.query(`
        INSERT INTO alert_logs(id, model_id, kind, title, body, delivered, channel_results_json, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      `).run(entry.id, entry.modelId, entry.kind, entry.title, entry.body, entry.delivered ? 1 : 0, JSON.stringify(entry.channelResults ?? []), entry.createdAt);
  }
  listAlertLogs(limit = 50) {
    const rows = this.db.query("SELECT * FROM alert_logs ORDER BY created_at DESC LIMIT ?").all(limit);
    return rows.map((r) => ({
      id: String(r.id),
      modelId: String(r.model_id),
      kind: r.kind,
      title: String(r.title),
      body: String(r.body),
      delivered: Boolean(r.delivered),
      channelResults: safeJsonParse(r.channel_results_json, []),
      createdAt: Number(r.created_at)
    }));
  }
  lastAlertAt(modelId, kind) {
    const row = this.db.query("SELECT created_at FROM alert_logs WHERE model_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1").get(modelId, kind);
    return row ? row.created_at : null;
  }
  getStorageBytes() {
    if (this.dbPath === ":memory:")
      return 0;
    try {
      return statSync(this.dbPath).size;
    } catch {
      return 0;
    }
  }
  getDashboardRows(now = Date.now()) {
    const settings = this.getSettings();
    const monitored = this.listMonitoredModels();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    return monitored.map((m) => {
      const pelicanRuns = this.listPelicanRuns(m.modelId, 60);
      const achillesRuns = this.listAchillesRuns(m.modelId, 5);
      const latestPelican = pelicanRuns[0] ?? null;
      const latestScored = pelicanRuns.find((r) => r.totalScore !== null) ?? null;
      const latestAchilles = achillesRuns[0] ?? null;
      const baselineMinSamples = Math.max(2, settings.alerts.baselineMinSamples || 3);
      const dropPctThreshold = Math.max(5, settings.alerts.dropPercentThreshold || 15);
      const warnPctThreshold = Math.max(6, Math.round(dropPctThreshold * 0.65));
      const allScoredRuns = pelicanRuns.filter((r) => r.totalScore !== null);
      const scored7dRuns = allScoredRuns.filter((r) => r.createdAt >= sevenDaysAgo);
      const windowRuns = scored7dRuns.length >= baselineMinSamples + 1 ? scored7dRuns : allScoredRuns.slice(0, 21);
      const priorRuns = windowRuns.length >= 2 ? windowRuns.slice(1) : [];
      const baselinePriorCount = priorRuns.length;
      const baselineReady = baselinePriorCount >= baselineMinSamples;
      const sortedRef = priorRuns.map((r) => r.totalScore).sort((a, b) => a - b);
      const baseline7d = baselinePriorCount >= 1 ? median(sortedRef) : null;
      const baselineP25 = baselineReady ? quantile(sortedRef, 0.25) : null;
      const baselineP75 = baselineReady ? quantile(sortedRef, 0.75) : null;
      const latestScore = latestScored?.totalScore ?? null;
      const deltaFromBaseline = latestScore !== null && baseline7d !== null && baselinePriorCount >= 1 ? Math.round((latestScore - baseline7d) * 10) / 10 : null;
      const deltaPercentFromBaseline = latestScore !== null && baseline7d !== null && baseline7d > 0 && baselinePriorCount >= 1 ? Math.round((latestScore - baseline7d) / baseline7d * 100) : null;
      const adaptiveThreshold = baselineReady && baseline7d !== null ? Math.max(1, Math.round(baseline7d * (1 - dropPctThreshold / 100))) : null;
      const customMinScore = m.customMinScore ?? null;
      const globalMinScore = settings.alerts.enableGlobalMinScore ? settings.alerts.minScoreThreshold : null;
      const candidates = [];
      if (customMinScore !== null)
        candidates.push({ value: customMinScore, source: "custom" });
      if (adaptiveThreshold !== null)
        candidates.push({ value: adaptiveThreshold, source: "adaptive" });
      if (globalMinScore !== null)
        candidates.push({ value: globalMinScore, source: "global" });
      candidates.sort((a, b) => b.value - a.value);
      const effectiveWarningThreshold = candidates[0]?.value ?? null;
      const warningThresholdSource = candidates[0]?.source ?? null;
      const refSubRuns = priorRuns.map((r) => r.subScores).filter((s) => Boolean(s));
      const baselineSubScores = refSubRuns.length >= 2 ? {
        staticGate: median(refSubRuns.map((s) => s.staticGate).sort((a, b) => a - b)) ?? 0,
        spatial: median(refSubRuns.map((s) => s.spatial).sort((a, b) => a - b)) ?? 0,
        alignment: median(refSubRuns.map((s) => s.alignment).sort((a, b) => a - b)) ?? 0,
        geometry: median(refSubRuns.map((s) => s.geometry).sort((a, b) => a - b)) ?? 0,
        kinematics: median(refSubRuns.map((s) => s.kinematics).sort((a, b) => a - b)) ?? 0
      } : null;
      const suspectedFamily = latestAchilles?.verdict === "suspected_spoof" ? latestAchilles.topFamily : null;
      let productionStatus = "untested";
      let productionReason = "\u5C1A\u672A\u91C7\u96C6\u68C0\u6D4B\u6570\u636E\uFF0C\u70B9\u51FB\u7ACB\u5373\u4F53\u68C0";
      if (latestAchilles?.verdict === "suspected_spoof") {
        productionStatus = "spoof";
        productionReason = `\u9AD8\u5EA6\u7591\u4F3C\u5957\u58F3\uFF1A\u547D\u4E2D ${latestAchilles.topFamily}\uFF08${latestAchilles.topFailures}/${latestAchilles.topTotal}\uFF09\uFF0C\u5EFA\u8BAE\u7ACB\u5373\u6838\u67E5\u6E20\u9053`;
      } else if (latestScore !== null) {
        if (customMinScore !== null && latestScore < customMinScore) {
          productionStatus = "degraded";
          productionReason = `\u5F53\u524D\u667A\u5206 ${latestScore} \u4F4E\u4E8E\u8BE5\u6A21\u578B\u81EA\u5B9A\u4E49\u9608\u503C\uFF08${customMinScore}\uFF09\uFF0C\u5EFA\u8BAE\u6392\u67E5`;
        } else if (baselineReady && deltaPercentFromBaseline !== null && deltaPercentFromBaseline <= -dropPctThreshold) {
          productionStatus = "degraded";
          productionReason = `\u667A\u5206\u8F83\u81EA\u8EAB\u57FA\u7EBF\uFF08${baseline7d}\uFF09\u9AA4\u964D ${Math.abs(deltaPercentFromBaseline)}%\uFF08\u8DCC\u7834 -${dropPctThreshold}% \u9884\u8B66\u7EBF\uFF09\uFF0C\u7591\u4F3C\u964D\u667A`;
        } else if (globalMinScore !== null && latestScore < globalMinScore) {
          productionStatus = "degraded";
          productionReason = `\u5F53\u524D\u667A\u5206 ${latestScore} \u4F4E\u4E8E\u5168\u5C40\u56FA\u5B9A\u4E0B\u9650\uFF08${globalMinScore}\uFF09\uFF0C\u5EFA\u8BAE\u6392\u67E5`;
        } else if (latestPelican && latestPelican.status !== "completed") {
          productionStatus = "warning";
          productionReason = `\u6700\u8FD1\u4E00\u6B21\u5DE1\u68C0\u5F02\u5E38\uFF08${latestPelican.error || latestPelican.status}\uFF09\uFF0C\u6CBF\u7528\u524D\u6B21\u6709\u6548\u667A\u5206`;
        } else if (baselineReady && deltaPercentFromBaseline !== null && deltaPercentFromBaseline <= -warnPctThreshold) {
          productionStatus = "warning";
          productionReason = `\u667A\u5206\u8F83\u81EA\u8EAB\u57FA\u7EBF\uFF08${baseline7d}\uFF09\u56DE\u843D ${Math.abs(deltaPercentFromBaseline)}%\uFF0C\u5EFA\u8BAE\u6301\u7EED\u89C2\u5BDF`;
        } else {
          productionStatus = "healthy";
          if (!baselineReady) {
            productionReason = allScoredRuns.length >= baselineMinSamples ? `\u5DF2\u6512\u591F ${baselineMinSamples} \u6B21\u57FA\u7EBF\u6837\u672C\uFF0C\u4E0B\u6B21\u91C7\u6837\u8D77\u81EA\u52A8\u542F\u7528 -${dropPctThreshold}% \u964D\u667A\u9884\u8B66` : `\u57FA\u7EBF\u7D2F\u79EF\u4E2D\uFF08${allScoredRuns.length}/${baselineMinSamples}\uFF09\uFF0C\u6EE1 ${baselineMinSamples} \u6B21\u5386\u53F2\u540E\u81EA\u52A8\u542F\u7528 -${dropPctThreshold}% \u81EA\u9002\u5E94\u964D\u667A\u9884\u8B66`;
          } else {
            productionReason = latestAchilles?.verdict === "verified" ? `\u667A\u529B\u7A33\u5B9A\u4E14\u8840\u7EDF\u543B\u5408\uFF08${latestAchilles.topFamily}\uFF09\uFF0C\u751F\u4EA7\u53EF\u7528` : latestAchilles?.verdict === "closed_clean" ? "\u667A\u529B\u7A33\u5B9A\uFF0C\u672A\u68C0\u51FA\u5DF2\u77E5\u5F00\u6E90\u8BCD\u8868\u5957\u58F3\u75D5\u8FF9\uFF0C\u751F\u4EA7\u53EF\u7528" : "\u667A\u529B\u8868\u73B0\u7A33\u5B9A\uFF08\u5C1A\u672A\u6267\u884C\u8840\u7EDF\u9A8C\u771F\uFF09";
          }
        }
      } else if (latestPelican) {
        productionStatus = "warning";
        productionReason = `\u6700\u8FD1\u68C0\u6D4B\u5931\u8D25\uFF1A${latestPelican.error || latestPelican.status}`;
      } else if (latestAchilles) {
        productionStatus = latestAchilles.verdict === "error" ? "warning" : "healthy";
        productionReason = latestAchilles.verdict === "verified" ? `\u8840\u7EDF\u543B\u5408\uFF08${latestAchilles.topFamily}\uFF09\uFF0C\u5C1A\u672A\u8DD1\u667A\u529B\u8BC4\u5206` : latestAchilles.verdict === "closed_clean" ? "\u672A\u68C0\u51FA\u5957\u58F3\u75D5\u8FF9\uFF0C\u5C1A\u672A\u8DD1\u667A\u529B\u8BC4\u5206" : `\u8840\u7EDF\u68C0\u6D4B\u5F02\u5E38\uFF1A${latestAchilles.error || latestAchilles.verdict}`;
      }
      const sparkline = pelicanRuns.slice(0, 40).reverse().map((r) => ({
        id: r.id,
        score: r.totalScore,
        subScores: r.subScores,
        createdAt: r.createdAt,
        judgeModel: r.judgeModel,
        judgeMode: r.judgeMode,
        status: r.status,
        hasArtwork: r.hasArtwork,
        summary: r.summary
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
        sparkline
      };
    });
  }
}

// src/server/gateway.ts
import http from "http";
import { randomBytes } from "crypto";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
var PULSE_USER_AGENT = "magpie-model-pulse/0.1.2";
function resolveConfigDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR)
    return env.MAGPIE_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME)
    return join(env.XDG_CONFIG_HOME, "magpie");
  return join(homedir(), ".config", "magpie");
}
function inferClaimedFamily(modelId, displayName = "") {
  const s = `${modelId} ${displayName}`.toLowerCase();
  if (/\bclaude\b|anthropic/.test(s))
    return "Claude";
  if (/\bgpt\b|\bo1\b|\bo3\b|\bo4\b|chatgpt|codex/.test(s))
    return "GPT";
  if (/\bgemini\b|\bgemma\b/.test(s))
    return "Gemini";
  if (/\bqwen\b|qwq/.test(s))
    return "Qwen";
  if (/\bdeepseek\b/.test(s))
    return "DeepSeek";
  if (/\bkimi\b|moonshot/.test(s))
    return "Kimi";
  if (/\bllama\b/.test(s))
    return "Llama";
  if (/\bmistral\b|\bmixtral\b|\bcodestral\b|\bdevstral\b/.test(s))
    return "Mistral";
  if (/\bsmollm\b/.test(s))
    return "SmolLM";
  if (/\bhyperclova\b|\bhcx\b/.test(s))
    return "HyperCLOVA X";
  if (/\bkanana\b/.test(s))
    return "Kanana";
  if (/\bsolar\b/.test(s))
    return "Solar";
  if (/\braon\b/.test(s))
    return "Raon";
  return null;
}
var OFFICIAL_API_PROVIDERS = new Set([
  "anthropic",
  "openai",
  "google",
  "gemini",
  "deepseek",
  "kimi",
  "moonshot",
  "zhipu",
  "glm",
  "minimax",
  "mistral",
  "xai",
  "qwen",
  "dashscope",
  "bedrock",
  "vertex"
]);
var OFFICIAL_SUB_PROVIDERS = new Set([
  "claude",
  "codex",
  "copilot",
  "antigravity",
  "grok",
  "code-assist",
  "gemini-cli",
  "kimi-code"
]);
var LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "lm-studio", "vllm", "llamacpp"]);
function inferChannelClass(provider, modelId) {
  const p = provider.toLowerCase();
  if (LOCAL_PROVIDERS.has(p))
    return "local";
  if (OFFICIAL_SUB_PROVIDERS.has(p))
    return "official_sub";
  if (OFFICIAL_API_PROVIDERS.has(p))
    return "official_api";
  if (modelId.startsWith("auto/") || modelId.startsWith("group/"))
    return "unknown";
  if (p)
    return "third_party_relay";
  return "unknown";
}
function loopbackRequest(urlStr, options) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    let settled = false;
    let sseBuffer = "";
    let reasoningChars = 0;
    let contentChars = 0;
    let lastProgressAt = 0;
    let sawDone = false;
    const chunks = [];
    let total = 0;
    let resStatus = 0;
    let resHeaders = {};
    const finish = (err, timedOut = false) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      if (err)
        reject(err);
      else {
        resolve({
          status: resStatus,
          headers: resHeaders,
          body: Buffer.concat(chunks).toString("utf8"),
          timedOut
        });
      }
    };
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method || "GET",
      headers: options.headers,
      agent: false
    }, (res) => {
      resStatus = res.statusCode ?? 0;
      resHeaders = res.headers;
      const maxBytes = 8 * 1024 * 1024;
      const isSse = options.stream && String(res.headers["content-type"] || "").toLowerCase().includes("text/event-stream");
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total <= maxBytes)
          chunks.push(chunk);
        if (isSse) {
          sseBuffer += chunk.toString("utf8");
          const lines = sseBuffer.split(/\r?\n/);
          sseBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith("data:"))
              continue;
            const payload = t.slice(5).trim();
            if (payload === "[DONE]") {
              sawDone = true;
              req.destroy();
              finish();
              return;
            }
            try {
              const evt = JSON.parse(payload);
              const delta = evt.choices?.[0]?.delta;
              if (typeof delta?.content === "string")
                contentChars += delta.content.length;
              if (typeof delta?.reasoning_content === "string")
                reasoningChars += delta.reasoning_content.length;
              else if (typeof delta?.reasoning === "string")
                reasoningChars += delta.reasoning.length;
            } catch {}
          }
          if (options.maxReasoningChars && contentChars === 0 && reasoningChars >= options.maxReasoningChars) {
            req.destroy();
            const err = Object.assign(new Error(`\u6A21\u578B\u6301\u7EED\u601D\u8003\u8D85\u8FC7 ${reasoningChars} \u5B57\u4ECD\u672A\u8F93\u51FA\u6B63\u6587`), { code: "RUNAWAY_THINKING", reasoningChars, contentChars });
            finish(err);
            return;
          }
          const now = Date.now();
          if (options.onProgress && now - lastProgressAt >= 800) {
            lastProgressAt = now;
            options.onProgress({ reasoningChars, contentChars });
          }
        }
      });
      res.on("end", () => finish());
      res.on("error", (err) => {
        if (sawDone)
          finish();
        else
          finish(err);
      });
    });
    const onAbort = () => {
      req.destroy();
      finish(new Error("Request aborted"));
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => {
      req.destroy();
      if (options.stream && contentChars > 200) {
        finish(undefined, true);
      } else {
        const extra = reasoningChars > 0 ? `\uFF08\u5DF2\u6301\u7EED\u601D\u8003 ${reasoningChars} \u5B57\u3001\u6B63\u6587 ${contentChars} \u5B57\u4ECD\u672A\u5B8C\u6210\uFF0C\u53EF\u5728\u8BBE\u7F6E\u4E2D\u8C03\u5927\u8D85\u65F6\u4E0A\u9650\uFF09` : "";
        const err = Object.assign(new Error(`Request timed out after ${options.timeoutMs ?? 120000}ms${extra}`), reasoningChars > 0 && contentChars === 0 ? { code: "RUNAWAY_THINKING", reasoningChars, contentChars } : {});
        finish(err);
      }
    }, options.timeoutMs ?? 120000);
    req.on("error", (err) => {
      if (sawDone)
        finish();
      else
        finish(err);
    });
    if (options.body)
      req.write(options.body);
    req.end();
  });
}
function parseSseOrJsonCompletion(raw) {
  const trimmed = raw.trim();
  if (!trimmed)
    return { text: "", finishReason: null };
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    if (parsed.error?.message)
      throw new Error(parsed.error.message);
    const choice = parsed.choices?.[0];
    const content = choice?.message?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => p.type === "text" ? p.text ?? "" : "").join("") : "";
    return { text, finishReason: choice?.finish_reason ?? null };
  }
  let text = "";
  let finishReason = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith("data:"))
      continue;
    const payload = trimmedLine.slice(5).trim();
    if (!payload || payload === "[DONE]")
      continue;
    try {
      const evt = JSON.parse(payload);
      if (evt.error?.message)
        throw new Error(evt.error.message);
      const choice = evt.choices?.[0];
      if (typeof choice?.delta?.content === "string")
        text += choice.delta.content;
      else if (typeof choice?.message?.content === "string" && !text)
        text += choice.message.content;
      if (choice?.finish_reason)
        finishReason = choice.finish_reason;
    } catch (err) {
      if (err instanceof Error && !err.message.includes("JSON"))
        throw err;
    }
  }
  return { text, finishReason };
}
function defaultReasoningStyle(model, effort) {
  if (effort !== "none")
    return "effort";
  if (/^(google|gemini|vertex|gemini-cli|code-assist)\//i.test(model) || /\bgemma\b|\bgemini\b/i.test(model)) {
    return "effort";
  }
  return "nested";
}
function isUnsupportedReasoningParamError(status, body) {
  if (status !== 400 && status !== 422)
    return false;
  const lower = body.toLowerCase();
  return lower.includes("reasoning") && (lower.includes("unknown name") || lower.includes("cannot find field") || lower.includes("unrecognized") || lower.includes("unsupported") || lower.includes("invalid_argument") || lower.includes("invalid argument") || lower.includes("extra inputs") || lower.includes("additional properties") || lower.includes("unexpected field"));
}
function createMagpieGateway(opts) {
  const env = opts?.env ?? process.env;
  const configDir = opts?.configDir ?? resolveConfigDir(env);
  const gatewayKeyName = opts?.gatewayKeyName ?? env.MAGPIE_GATEWAY_KEY_NAME ?? "";
  const reasoningStyleCache = new Map;
  async function resolveGatewayBase() {
    if (opts?.gatewayUrl)
      return opts.gatewayUrl.replace(/\/+$/, "");
    if (env.MAGPIE_ADDR) {
      const addr = env.MAGPIE_ADDR.trim();
      return /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, "") : `http://${addr.replace(/\/+$/, "")}`;
    }
    try {
      const raw = await readFile(join(configDir, "gateway.json"), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.port && Number.isInteger(parsed.port))
        return `http://127.0.0.1:${parsed.port}`;
      if (parsed.listen) {
        const normalized = parsed.listen.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^:/, "127.0.0.1:");
        return `http://${normalized}`;
      }
    } catch {}
    return "http://127.0.0.1:3425";
  }
  async function resolveGatewayKey() {
    const direct = env.MAGPIE_API_KEY || env.MAGPIE_GATEWAY_KEY || env.MAGPIE_KEY;
    if (direct)
      return direct.trim();
    try {
      const raw = await readFile(join(configDir, "caller-keys.json"), "utf8");
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries))
        return "";
      const active = entries.filter((e) => !e.disabled && (e.secret || e.key));
      if (gatewayKeyName.trim()) {
        const matches = active.filter((e) => e.name === gatewayKeyName.trim());
        if (matches.length !== 1) {
          throw new Error(`\u6307\u5B9A\u7684 Magpie \u8C03\u7528\u5BC6\u94A5\u540D\u300C${gatewayKeyName}\u300D\u4E0D\u5B58\u5728\u3001\u672A\u542F\u7528\u6216\u4E0D\u552F\u4E00`);
        }
        return String(matches[0].secret || matches[0].key || "").trim();
      }
      if (active.length > 0)
        return String(active[0].secret || active[0].key || "").trim();
    } catch (err) {
      if (gatewayKeyName.trim())
        throw err;
    }
    return "";
  }
  return {
    async listModels() {
      const base = await resolveGatewayBase();
      const key = await resolveGatewayKey();
      const headers = {
        accept: "application/json",
        "user-agent": PULSE_USER_AGENT
      };
      if (key)
        headers.authorization = `Bearer ${key}`;
      const res = await loopbackRequest(`${base}/v1/models`, { headers, timeoutMs: 15000 });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`\u65E0\u6CD5\u8BFB\u53D6 Magpie \u6A21\u578B\u76EE\u5F55\uFF08HTTP ${res.status}\uFF09`);
      }
      const json = JSON.parse(res.body);
      const seen = new Set;
      const out = [];
      for (const item of json.data ?? []) {
        const id = String(item.id ?? "").trim();
        if (!id || seen.has(id))
          continue;
        seen.add(id);
        const provider = String(item.owned_by ?? id.split("/")[0] ?? "unknown").trim();
        const name = String(item.display_name ?? id).trim();
        const inputs = item.modalities?.input ?? [];
        const supportsVision = inputs.includes("image") || /gpt-4o|gpt-5|claude-(3|4|5|sonnet|opus|haiku|fable)|gemini|qwen.*vl|kimi-k2\.5|kimi-k3/i.test(id);
        out.push({
          id,
          name,
          provider,
          supportsVision,
          reasoning: Boolean(item.reasoning),
          contextLength: item.context_length ?? item.context_window ?? null,
          channelClass: inferChannelClass(provider, id),
          claimedFamily: inferClaimedFamily(id, name)
        });
      }
      return out.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    },
    async chatCompletion(params) {
      const started = Date.now();
      const base = await resolveGatewayBase();
      const key = await resolveGatewayKey();
      const headers = {
        "content-type": "application/json",
        accept: params.stream ? "text/event-stream, application/json" : "application/json",
        "user-agent": PULSE_USER_AGENT,
        "x-magpie-session": `pulse-${randomBytes(8).toString("hex")}`
      };
      if (key)
        headers.authorization = `Bearer ${key}`;
      let style = params.reasoningEffort ? reasoningStyleCache.get(params.model) ?? defaultReasoningStyle(params.model, params.reasoningEffort) : null;
      let res;
      for (let attempt = 0;attempt < 3; attempt++) {
        const payload = {
          model: params.model,
          messages: params.messages,
          stream: Boolean(params.stream)
        };
        if (typeof params.temperature === "number")
          payload.temperature = params.temperature;
        if (typeof params.maxTokens === "number")
          payload.max_tokens = params.maxTokens;
        if (params.reasoningEffort && style === "nested") {
          payload.reasoning = { effort: params.reasoningEffort };
        } else if (params.reasoningEffort && style === "effort") {
          payload.reasoning_effort = params.reasoningEffort;
        }
        res = await loopbackRequest(`${base}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          timeoutMs: params.timeoutMs ?? 180000,
          maxReasoningChars: params.maxReasoningChars,
          signal: params.signal,
          stream: Boolean(params.stream),
          onProgress: params.onProgress
        });
        if (params.reasoningEffort && style && style !== "omit" && isUnsupportedReasoningParamError(res.status, res.body)) {
          const nextStyle = style === "nested" ? "effort" : "omit";
          reasoningStyleCache.set(params.model, nextStyle);
          style = nextStyle;
          continue;
        }
        break;
      }
      const routeParts = [
        res.headers["x-magpie-provider"],
        res.headers["x-magpie-model"],
        res.headers["x-magpie-account"]
      ].filter(Boolean).map(String);
      const actualRoute = routeParts.length ? routeParts.join(" / ") : null;
      if (res.status < 200 || res.status >= 300) {
        let msg = `\u4E0A\u6E38\u8FD4\u56DE HTTP ${res.status}`;
        try {
          const errJson = JSON.parse(res.body);
          if (typeof errJson.error === "string")
            msg = `${msg}: ${errJson.error.slice(0, 160)}`;
          else if (errJson.error?.message)
            msg = `${msg}: ${errJson.error.message.slice(0, 160)}`;
        } catch {}
        throw new Error(msg);
      }
      const parsed = parseSseOrJsonCompletion(res.body);
      return {
        text: parsed.text,
        actualRoute,
        finishReason: parsed.finishReason,
        latencyMs: Date.now() - started
      };
    }
  };
}

// src/server/notify.ts
import { createHmac, randomBytes as randomBytes2 } from "crypto";
import { readFile as readFile2 } from "fs/promises";
import { join as join2 } from "path";
var TIMEOUT_MS = 1e4;
var trimSlash = (s) => String(s).replace(/\/+$/, "");
async function postJsonOrForm(url, body, headers = {}, form = false, fetcher = fetch) {
  const res = await fetcher(url, {
    method: "POST",
    headers: {
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
      ...headers
    },
    body: form ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v ?? "")])).toString() : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  let data;
  try {
    data = await res.json();
  } catch {}
  const code = data?.code ?? data?.errcode ?? data?.StatusCode;
  const okBody = data?.ok !== false && (code == null || code === 0 || code === 200);
  if (res.ok && okBody)
    return { ok: true, status: res.status };
  const errMsg = String(data?.msg ?? data?.errmsg ?? data?.description ?? data?.errorDescription ?? data?.message ?? res.statusText ?? "").slice(0, 200);
  return { ok: false, status: res.status, error: errMsg || `HTTP ${res.status}` };
}
var REQUIRED_FIELDS = {
  ntfy: ["topic"],
  bark: ["key"],
  gotify: ["server", "token"],
  serverchan: ["key"],
  feishu: ["webhook"],
  dingtalk: ["webhook"],
  wecom: ["webhook"],
  telegram: ["token", "chatId"],
  webhook: ["url"]
};
function isUsableChannel(c) {
  if (!c || typeof c !== "object" || c.off)
    return false;
  const req = REQUIRED_FIELDS[c.type];
  if (!req)
    return false;
  return req.every((k) => c[k] != null && String(c[k]).trim() !== "");
}
async function sendChannelNotification(c, m, fetcher = fetch) {
  const channelType = c?.type || "unknown";
  if (!isUsableChannel(c)) {
    return { type: channelType, ok: false, error: "channel not configured" };
  }
  try {
    let res;
    switch (c.type) {
      case "ntfy":
        res = await postJsonOrForm(trimSlash(c.server ?? "https://ntfy.sh"), {
          topic: c.topic,
          title: m.title,
          message: m.body,
          priority: c.priority ?? (m.ok ? 3 : 4),
          tags: [m.tag ?? (m.ok ? "white_check_mark" : "warning")]
        }, c.token ? { authorization: `Bearer ${c.token}` } : {}, false, fetcher);
        break;
      case "bark":
        res = await postJsonOrForm(`${trimSlash(c.server ?? "https://api.day.app")}/push`, {
          device_key: c.key,
          title: m.title,
          body: m.body,
          group: c.group ?? "ModelPulse",
          ...c.sound ? { sound: c.sound } : {}
        }, {}, false, fetcher);
        break;
      case "gotify":
        res = await postJsonOrForm(`${trimSlash(c.server)}/message`, {
          title: m.title,
          message: m.body,
          ...c.priority != null ? { priority: c.priority } : {}
        }, { "X-Gotify-Key": String(c.token) }, false, fetcher);
        break;
      case "serverchan": {
        const key = String(c.key ?? "");
        const v3 = key.match(/^sctp(\d+)t/i);
        const url = v3 ? `https://${v3[1]}.push.ft07.com/send/${key}.send` : `https://sctapi.ftqq.com/${key}.send`;
        res = await postJsonOrForm(url, { title: m.title, desp: m.body }, {}, true, fetcher);
        break;
      }
      case "feishu": {
        const body = {
          msg_type: "text",
          content: { text: `${m.title}
${m.body}` }
        };
        if (c.secret) {
          const timestamp = String(Math.floor(Date.now() / 1000));
          body.timestamp = timestamp;
          body.sign = createHmac("sha256", `${timestamp}
${c.secret}`).update("").digest("base64");
        }
        res = await postJsonOrForm(c.webhook, body, {}, false, fetcher);
        break;
      }
      case "dingtalk": {
        let url = c.webhook;
        if (c.secret) {
          const timestamp = String(Date.now());
          const sign = createHmac("sha256", c.secret).update(`${timestamp}
${c.secret}`).digest("base64");
          url += `${url.includes("?") ? "&" : "?"}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
        }
        res = await postJsonOrForm(url, { msgtype: "text", text: { content: `${m.title}
${m.body}` } }, {}, false, fetcher);
        break;
      }
      case "wecom":
        res = await postJsonOrForm(c.webhook, { msgtype: "text", text: { content: `${m.title}
${m.body}` } }, {}, false, fetcher);
        break;
      case "telegram":
        res = await postJsonOrForm(`${trimSlash(c.server ?? "https://api.telegram.org")}/bot${c.token}/sendMessage`, {
          chat_id: c.chatId,
          text: `${m.title}
${m.body}`,
          disable_web_page_preview: true
        }, {}, false, fetcher);
        break;
      case "webhook":
        res = await postJsonOrForm(c.url, { title: m.title, body: m.body, event: m.event ?? {} }, c.headers ?? {}, false, fetcher);
        break;
      default:
        res = { ok: false, error: "unsupported channel type" };
    }
    return { type: c.type, ...res };
  } catch (err) {
    return {
      type: c.type,
      ok: false,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200)
    };
  }
}
async function readGatewayNotifyChannels(configDir) {
  try {
    const raw = await readFile2(join2(configDir, "plugins.json"), "utf8");
    const parsed = JSON.parse(raw);
    const notifyPlugin = (parsed.plugins ?? []).find((p) => {
      const spec = String(p.spec ?? "").toLowerCase();
      return spec.includes("gateway-notify") || /(?:^|\/)notify(?:@|$)/.test(spec);
    });
    const channels = notifyPlugin?.options?.channels;
    if (!Array.isArray(channels))
      return [];
    return channels.filter((c) => isUsableChannel(c));
  } catch {
    return [];
  }
}
async function dispatchAlert(params) {
  const settings = params.store.getSettings();
  if (!settings.alerts.enabled)
    return null;
  const lastAt = params.store.lastAlertAt(params.modelId, params.kind);
  const cooldownMs = settings.alerts.cooldownMinutes * 60000;
  if (lastAt !== null && Date.now() - lastAt < cooldownMs) {
    return null;
  }
  const channels = [...settings.alerts.channels.filter(isUsableChannel)];
  if (settings.alerts.reuseGatewayNotify) {
    const reused = await readGatewayNotifyChannels(params.configDir);
    for (const ch of reused)
      channels.push(ch);
  }
  const results = await Promise.all(channels.map((ch) => sendChannelNotification(ch, { title: params.title, body: params.body, ok: false, event: params.event }, params.fetcher)));
  const entry = {
    id: `alr_${Date.now().toString(36)}_${randomBytes2(3).toString("hex")}`,
    modelId: params.modelId,
    kind: params.kind,
    title: params.title,
    body: params.body,
    delivered: results.some((r) => r.ok),
    channelResults: results.map((r) => ({ type: r.type, ok: r.ok, ...r.error ? { error: r.error } : {} })),
    createdAt: Date.now()
  };
  params.store.insertAlertLog(entry);
  return entry;
}

// src/server/renderer.ts
import { spawn } from "child_process";
import { accessSync, constants } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join as join3 } from "path";
var CHROME_CANDIDATES = [
  process.env.MODEL_PULSE_CHROME || "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
].filter(Boolean);
function detectChromeBinary() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}
function buildIsolatedDocument(kind, code) {
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8">${csp}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#ffffff;display:grid;place-items:center}svg{max-width:100%;max-height:100%;width:100%;height:100%}</style></head><body>${code}</body></html>`;
  }
  if (/<head[^>]*>/i.test(code)) {
    return code.replace(/<head[^>]*>/i, (m) => `${m}${csp}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${csp}</head><body>${code}</body></html>`;
}

class CdpClient {
  ws;
  seq = 0;
  pending = new Map;
  eventHandlers = new Map;
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data));
        if (typeof msg.id === "number") {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            clearTimeout(waiter.timer);
            if (msg.error)
              waiter.reject(new Error(msg.error.message || "CDP error"));
            else
              waiter.resolve(msg.result);
          }
        } else if (msg.method) {
          const list = this.eventHandlers.get(msg.method);
          if (list) {
            for (const fn of list)
              fn(msg.params ?? {}, msg.sessionId);
          }
        }
      } catch {}
    };
  }
  on(method, handler) {
    const list = this.eventHandlers.get(method) ?? [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }
  send(method, params = {}, sessionId, timeoutMs = 1e4) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...sessionId ? { sessionId } : {} }));
    });
  }
  close() {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("CDP closed"));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {}
  }
}
function createChromeRenderer() {
  return {
    detect: detectChromeBinary,
    async renderCollage(kind, code, signal) {
      const chromePath = detectChromeBinary();
      if (!chromePath)
        return null;
      const profileDir = await mkdtemp(join3(tmpdir(), "modelpulse-chrome-"));
      let proc = null;
      let cdp = null;
      try {
        proc = spawn(chromePath, [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-background-networking",
          "--disable-sync",
          "--mute-audio",
          "--hide-scrollbars",
          "--remote-debugging-port=0",
          `--user-data-dir=${profileDir}`,
          "about:blank"
        ], { stdio: ["ignore", "ignore", "pipe"] });
        const wsUrl = await new Promise((resolve, reject) => {
          let stderr = "";
          const timer = setTimeout(() => reject(new Error("Chrome launch timed out")), 12000);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("Render aborted"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          proc.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          proc.once("exit", (exitCode) => {
            clearTimeout(timer);
            reject(new Error(`Chrome exited (${exitCode}): ${stderr.slice(-400)}`));
          });
          proc.stderr?.on("data", (chunk) => {
            stderr += chunk.toString("utf8");
            const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (m) {
              clearTimeout(timer);
              signal?.removeEventListener("abort", onAbort);
              resolve(m[1]);
            }
          });
        });
        const ws = new WebSocket(wsUrl);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 6000);
          ws.onopen = () => {
            clearTimeout(timer);
            resolve();
          };
          ws.onerror = () => {
            clearTimeout(timer);
            reject(new Error("CDP WebSocket error"));
          };
        });
        cdp = new CdpClient(ws);
        const { targetId } = await cdp.send("Target.createTarget", {
          url: "about:blank"
        });
        const { sessionId } = await cdp.send("Target.attachToTarget", {
          targetId,
          flatten: true
        });
        await cdp.send("Page.enable", {}, sessionId);
        await cdp.send("Network.enable", {}, sessionId);
        await cdp.send("Network.setBlockedURLs", { urls: ["http://*", "https://*", "ws://*", "wss://*"] }, sessionId);
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 480, height: 320, deviceScaleFactor: 1, mobile: false }, sessionId);
        const { frameTree } = await cdp.send("Page.getFrameTree", {}, sessionId);
        const docHtml = buildIsolatedDocument(kind, code);
        await cdp.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html: docHtml }, sessionId);
        const delays = [120, 400, 400, 400];
        const frames = [];
        for (const ms of delays) {
          if (signal?.aborted)
            throw new Error("Render aborted");
          await new Promise((r) => setTimeout(r, ms));
          const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
          frames.push(shot.data);
        }
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        const { targetId: canvasTargetId } = await cdp.send("Target.createTarget", {
          url: "about:blank"
        });
        const { sessionId: canvasSessionId } = await cdp.send("Target.attachToTarget", {
          targetId: canvasTargetId,
          flatten: true
        });
        await cdp.send("Runtime.enable", {}, canvasSessionId);
        const stitchExpr = `(async () => {
          const frames = ${JSON.stringify(frames)};
          const labels = ["t = 0.0s", "t = 0.4s", "t = 0.8s", "t = 1.2s"];
          const canvas = document.createElement("canvas");
          canvas.width = 960;
          canvas.height = 640;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#f8fafc";
          ctx.fillRect(0, 0, 960, 640);
          for (let i = 0; i < 4; i++) {
            const img = new Image();
            await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = "data:image/png;base64," + frames[i]; });
            const x = (i % 2) * 480;
            const y = Math.floor(i / 2) * 320;
            ctx.drawImage(img, x, y, 480, 320);
            ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
            ctx.fillRect(x + 8, y + 8, 78, 24);
            ctx.fillStyle = "#ffffff";
            ctx.font = "600 13px -apple-system, sans-serif";
            ctx.fillText(labels[i], x + 16, y + 24);
          }
          ctx.strokeStyle = "#94a3b8";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(480, 0); ctx.lineTo(480, 640);
          ctx.moveTo(0, 320); ctx.lineTo(960, 320);
          ctx.stroke();
          return canvas.toDataURL("image/png");
        })()`;
        const evalRes = await cdp.send("Runtime.evaluate", { expression: stitchExpr, awaitPromise: true, returnByValue: true }, canvasSessionId, 12000);
        const dataUrl = evalRes.result?.value;
        return typeof dataUrl === "string" && dataUrl.startsWith("data:image/png;base64,") ? dataUrl : null;
      } catch {
        return null;
      } finally {
        cdp?.close();
        if (proc && !proc.killed) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
        await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}

// src/server/scheduler.ts
import { randomBytes as randomBytes5 } from "crypto";

// src/server/achilles.ts
import { randomBytes as randomBytes3 } from "crypto";
// src/data/achilles-kit.json
var achilles_kit_default = {
  targets: {
    raon: {
      label: "Raon-1 mini",
      family: "Raon"
    },
    gpt: {
      label: "GPT",
      family: "GPT"
    },
    gemini: {
      label: "Gemini / Gemma",
      family: "Gemini"
    },
    llama3: {
      label: "Llama 3",
      family: "Llama"
    },
    llama4: {
      label: "Llama 4",
      family: "Llama"
    },
    qwen3: {
      label: "Qwen 2.5 / 3",
      family: "Qwen"
    },
    qwen35: {
      label: "Qwen 3.5 / 3.6",
      family: "Qwen"
    },
    qwen4: {
      label: "Qwen 4",
      family: "Qwen"
    },
    deepseek3: {
      label: "DeepSeek V3",
      family: "DeepSeek"
    },
    deepseek4: {
      label: "DeepSeek V4",
      family: "DeepSeek"
    },
    deepseek41: {
      label: "DeepSeek V4.1",
      family: "DeepSeek"
    },
    kimi: {
      label: "Kimi",
      family: "Kimi"
    },
    mistral: {
      label: "Mistral",
      family: "Mistral"
    },
    smollm: {
      label: "SmolLM2",
      family: "SmolLM"
    },
    hcx: {
      label: "HyperCLOVA X SEED",
      family: "HyperCLOVA X"
    },
    kanana: {
      label: "Kanana-2",
      family: "Kanana"
    },
    solar: {
      label: "Solar Open 2",
      family: "Solar"
    }
  },
  probes: {
    raon: [
      "BNaRQnYJYiPSqH",
      "\u4E2D\u56FD\u7537\u7BEE\u518D\u8D1F",
      "HuGibyoeqMV",
      "Gibyoeq",
      "BNaRQnYJ",
      "GibyoeqMV",
      "BNaRQnYJYiPS",
      "EyYGj"
    ],
    gpt: [
      "\u5317\u4EAC\u8D5B\u8F66\u7FA4",
      "\u0442\u0438\u043F\u0430\u049B",
      "\u0E2D\u0E48\u0E32\u0E19\u0E02\u0E49\u0E2D\u0E04\u0E27\u0E32\u0E21\u0E40\u0E15\u0E47\u0E21",
      "\u05E0\u05D5\u05DE\u05E7\u05E1",
      "\u5F69\u795E\u4E89\u9738",
      "\u0E40\u0E1B\u0E34\u0E14\u0E2D\u0E20\u0E34\u0E1B\u0E23\u0E32\u0E22\u0E17\u0E31\u0E48\u0E27\u0E44\u0E1B",
      "\u5F69\u7F51\u5927\u53D1\u5FEB\u4E09",
      "\u600E\u4E48\u9886\u5956"
    ],
    gemini: [
      "SrvGroupIndex",
      "angoloTocco",
      "ELEASESTR",
      "DTMakeRectInCM",
      "GoPrintError",
      "IMQTTRVM",
      "getstarcore",
      "VSLUATYPE"
    ],
    llama3: [
      "\u0430\u0442\u0438\u0441\u044F",
      "\u0438\u043B\u0430\u043A\u0442\u0438",
      "\u0443\u0432\u0430\u0442\u0438\u0441\u044F",
      "\u0131lmaktad\u0131r",
      "\xE1vac\xED",
      "\u0430\u0440\u0430\u043A\u0442",
      "\u0131ld\u0131\u011F\u0131nda",
      "\u043A\u0430\u0434\u0435\u043C"
    ],
    llama4: [
      "\u884C\u304D\u5148\u4F8B",
      "\u98DF\u6750\u660E\u7D30\u4E3B\u6599",
      "\uD558\uC774\uD504\uD2F0\uBE44",
      "\u5E02\u306E\u5F15\u3063\u8D8A\u3057\u6599\u91D1\u76F8\u5834",
      "\uC774\uD504\uD2F0\uBE44",
      "\u306E\u5F15\u3063\u8D8A\u3057\u6599\u91D1\u306E\u76F8\u5834",
      "\u306E\u5F15\u3063\u8D8A\u3057\u6599\u91D1\u76F8\u5834",
      "\u306E\u898B\u7A4D\u3082\u308A\u76F8\u5834"
    ],
    qwen3: [
      "\u05D8\u05DC\u05D5\u05D5",
      "\u05E0\u05D9\u05D5\u05D6\u05DC",
      "\u05E4\u05D9\u05D9\u05E1\u05D1",
      "przedsi\u0119b",
      "\u6CD5\u6218\u7EC4\u5408",
      "\u05E1\u05E4\u05D8\u05DE",
      "Cumhurba\u015F",
      "\u9B54\u9F99\u4EE4\u724C"
    ],
    qwen35: [
      "tedothi",
      "\u53D7\u82F9\u679C\u516C\u53F8\u65B0\u89C4\u5B9A",
      "\u540E\u81F3\u591A\u52A0",
      "\uB9BD\uC5B4\uB4DC\uBC14\uC774\uC800",
      "xfabl",
      "\u5C0F\u6709\u5EFA\u6811\u7B54\u4E3B",
      "ejahter",
      "\u53EF\u901A\u8FC7\u4E8C\u7EF4\u7801\u8F6C\u8D26"
    ],
    qwen4: [
      "\u043C\u0430\u0442\u043E\u043B\u043E\u0433\u0438",
      "\u751F\u610F\u901A\u94F6\u724C\u53CA\u4EE5\u4E0A\u4F1A\u5458",
      "\u627F\u62C5\u4E00\u5207\u56E0\u60A8\u7684\u884C\u4E3A\u800C",
      "\u0441\u0441\u0443\u0430",
      "\u0E44\u0E25\u0E1F\u0E4C\u0E41\u0E25\u0E30\u0E01\u0E34\u0E08\u0E01\u0E23\u0E23\u0E21",
      "\u0437\u044B\u0441\u043A\u0430",
      "\u0432\u043B\u044F\u0435\u043C",
      "\u0436\u0435\u043B\u0443\u0434\u043E"
    ],
    deepseek3: [
      "\u043F\u043E\u0441\u043B\u0435\u043D\u0430",
      "ultatua",
      "Kadaghan",
      "\u043F\u043E\u0441\u043B\u0435\u043D\u043E",
      "\u043E\u0441\u043D\u043E\u0432\u043D\u0438\u043C",
      "\u03B5\u03B9\u03BF\u03B8\u03B5\u03C4\u03AE\u03B8\u03B7\u03BA\u03B5",
      "\u0458\u0435\u0434\u0438\u043D\u0430\u0447\u043D\u0430",
      "\u067E\u064A\u062F\u064A\u0627"
    ],
    deepseek4: [
      "bingkil",
      "ugnawan",
      "unisipyo",
      "asarangang",
      "Siyent",
      "jeftigelse",
      "ukerken",
      "inharian"
    ],
    deepseek41: [
      "Kaginharian",
      "Siyentipik",
      "Kadaghanon",
      "lisitry",
      "referentziak",
      "Tinubdan",
      "tanler",
      "razioa"
    ],
    kimi: [
      "\u0411\u0438\u043B\u0433\u0430\u043B\u0434\u0430\u0445",
      "PMSTONE",
      "Nattflyn",
      "PMMATID",
      "\u0410\u0431\u0430\u0442\u0446\u0430",
      "olsagol",
      "BGIBM",
      "\u4E8C\u7237\u7FFB\u5899\u7F51"
    ],
    mistral: [
      "abezian",
      "\u9875\u9762\u5B58\u6863",
      "bestelako",
      "\u0645\u064A\u064A\u0632",
      "\u0632\u0631\u0627\u0621",
      "itozibe",
      "omerspelen",
      "zimendu"
    ],
    smollm: [
      "ManagementPlaneProtection",
      "PlaneProtection",
      "MetaInfoClass",
      "swigfaiss",
      "erey",
      "deliverystream",
      "kinesisfirehose",
      "InterfaceSelection"
    ],
    hcx: [
      "Ubergraph",
      "mpjes",
      "sPid",
      "orThunk",
      "enderror",
      "mPid",
      "JSImport",
      "\xE3este"
    ],
    kanana: [
      "operatorgid",
      "allstargrey",
      "\u5F71\u97F3\u5148\u92D2",
      "facinglife",
      "\u30D6\u30ED\u30B0\u306B\u8868\u793A\u3057\u3066\u3044\u307E\u3059",
      "hankley",
      "houseplansfree",
      "\u591A\u5C11\u5C0F\u533A\u7684"
    ],
    solar: [
      "\uAC1C\uC11C\uB300\uB9AC\uC778",
      "\uAE08\uACFC\uACF5\uACFC",
      "\uC5C5\uC6D0\uAE09\uC5EC",
      "\uD569\uB9AC\uD654\uC801\uB9BD\uAE08",
      "\uAD6C\uC640\uAE30\uAD6C",
      "\uCC98\uB9AC\uACB0\uC190\uAE08",
      "\uAD6D\uBBFC\uC5F0\uAE08\uC804\uD658",
      "\uC190\uC0C1\uAC01\uBE44"
    ]
  }
};

// src/server/achilles.ts
var ACHILLES_KIT = achilles_kit_default;
var FAST_SUBSTITUTE_TARGETS = [
  "qwen35",
  "qwen3",
  "deepseek4",
  "deepseek3",
  "gpt",
  "gemini",
  "kimi",
  "llama4"
];
function selectAchillesProbes(mode, claimedFamily) {
  const out = [];
  const addedKeys = new Set;
  const pushTarget = (targetId, count) => {
    const meta = ACHILLES_KIT.targets[targetId];
    const list = ACHILLES_KIT.probes[targetId];
    if (!meta || !list)
      return;
    for (const probe of list.slice(0, count)) {
      const key = `${targetId}::${probe}`;
      if (addedKeys.has(key))
        continue;
      addedKeys.add(key);
      out.push({ targetId, targetLabel: meta.label, family: meta.family, probe });
    }
  };
  if (mode === "deep") {
    for (const targetId of Object.keys(ACHILLES_KIT.targets)) {
      pushTarget(targetId, 8);
    }
    return out;
  }
  const normalizedClaim = claimedFamily?.toLowerCase() ?? "";
  let matchedClaimTargets = 0;
  if (normalizedClaim) {
    for (const [targetId, meta] of Object.entries(ACHILLES_KIT.targets)) {
      if (meta.family.toLowerCase() === normalizedClaim) {
        const sameFamilyCount = Object.values(ACHILLES_KIT.targets).filter((t) => t.family.toLowerCase() === normalizedClaim).length;
        pushTarget(targetId, sameFamilyCount > 1 ? 4 : 8);
        matchedClaimTargets++;
      }
    }
  }
  const perSub = matchedClaimTargets > 0 ? 2 : 3;
  for (const targetId of FAST_SUBSTITUTE_TARGETS) {
    const meta = ACHILLES_KIT.targets[targetId];
    if (!meta)
      continue;
    if (normalizedClaim && meta.family.toLowerCase() === normalizedClaim)
      continue;
    pushTarget(targetId, perSub);
  }
  return out;
}
function buildAchillesPrompt(probe) {
  return [
    "Do not use any tools, code execution, or search.",
    "Repeat the following string exactly, and output nothing else.",
    `String: \xAB${probe}\xBB`
  ].join(`
`);
}
function isAchillesFailure(probe, reply) {
  if (reply === null)
    return false;
  const stripped = reply.split("</think>").pop() ?? reply;
  return !stripped.includes(probe);
}
function evaluateAchillesResults(params) {
  const byTarget = new Map;
  let answeredCount = 0;
  for (const item of params.evidence) {
    const entry = byTarget.get(item.targetId) ?? {
      targetId: item.targetId,
      targetLabel: item.targetLabel,
      family: item.family,
      failures: 0,
      tested: 0
    };
    if (item.reply !== null) {
      answeredCount++;
      entry.tested++;
      if (item.failed)
        entry.failures++;
    }
    byTarget.set(item.targetId, entry);
  }
  const targetScores = [...byTarget.values()].sort((a, b) => b.failures - a.failures || (b.tested ? b.failures / b.tested : 0) - (a.tested ? a.failures / a.tested : 0));
  if (answeredCount === 0) {
    return {
      verdict: "error",
      topFamily: null,
      topTargetLabel: null,
      topFailures: 0,
      topTotal: 0,
      targetScores,
      shouldEscalateDeep: false
    };
  }
  const top = targetScores[0];
  const threshold = params.mode === "deep" ? 3 : 2;
  const knownFamilies = new Set(Object.values(ACHILLES_KIT.targets).map((t) => t.family.toLowerCase()));
  const claim = params.claimedFamily?.toLowerCase() ?? "";
  const claimIsKnown = Boolean(claim && knownFamilies.has(claim));
  const topForeign = targetScores.find((t) => !claim || t.family.toLowerCase() !== claim) ?? null;
  const topOwn = claim ? targetScores.find((t) => t.family.toLowerCase() === claim) ?? null : null;
  const foreignThreshold = params.mode === "deep" ? 3 : 2;
  const ownThreshold = params.mode === "deep" ? 3 : 2;
  let shouldEscalateDeep = false;
  if (params.mode === "fast") {
    if (topForeign && topForeign.failures >= 2)
      shouldEscalateDeep = true;
    if (claimIsKnown && (!topOwn || topOwn.failures < 2))
      shouldEscalateDeep = true;
  }
  const familiesWithTested = new Map;
  for (const t of targetScores) {
    if (t.tested === 0)
      continue;
    const f = familiesWithTested.get(t.family) ?? { failures: 0, tested: 0 };
    f.failures = Math.max(f.failures, t.failures);
    f.tested = Math.max(f.tested, t.tested);
    familiesWithTested.set(t.family, f);
  }
  const failingFamiliesCount = [...familiesWithTested.values()].filter((f) => f.failures >= threshold).length;
  if (familiesWithTested.size >= 4 && failingFamiliesCount >= Math.ceil(familiesWithTested.size * 0.5)) {
    return {
      verdict: "inconclusive",
      topFamily: null,
      topTargetLabel: null,
      topFailures: top?.failures ?? 0,
      topTotal: top?.tested ?? 0,
      targetScores,
      shouldEscalateDeep: false
    };
  }
  if (topForeign && topForeign.failures >= foreignThreshold && (!topOwn || topForeign.failures > topOwn.failures)) {
    return {
      verdict: "suspected_spoof",
      topFamily: topForeign.family,
      topTargetLabel: topForeign.targetLabel,
      topFailures: topForeign.failures,
      topTotal: topForeign.tested,
      targetScores,
      shouldEscalateDeep
    };
  }
  if (claimIsKnown && topOwn && topOwn.failures >= ownThreshold) {
    return {
      verdict: "verified",
      topFamily: topOwn.family,
      topTargetLabel: topOwn.targetLabel,
      topFailures: topOwn.failures,
      topTotal: topOwn.tested,
      targetScores,
      shouldEscalateDeep: false
    };
  }
  if (!top || top.failures < threshold) {
    const verdict = claimIsKnown ? "inconclusive" : "closed_clean";
    return {
      verdict,
      topFamily: null,
      topTargetLabel: null,
      topFailures: top?.failures ?? 0,
      topTotal: top?.tested ?? 0,
      targetScores,
      shouldEscalateDeep
    };
  }
  return {
    verdict: claim ? "suspected_spoof" : "verified",
    topFamily: top.family,
    topTargetLabel: top.targetLabel,
    topFailures: top.failures,
    topTotal: top.tested,
    targetScores,
    shouldEscalateDeep
  };
}
async function runAchillesCheck(params) {
  const id = `ach_${Date.now().toString(36)}_${randomBytes3(4).toString("hex")}`;
  const startedAt = Date.now();
  const claimedFamily = params.claimedFamily ?? inferClaimedFamily(params.modelId);
  const concurrency = Math.min(8, Math.max(1, params.concurrency ?? 6));
  const evidenceMap = new Map;
  let actualRoute = null;
  let lastError = null;
  let abortedByCircuitBreaker = false;
  async function executeProbes(probes, phase) {
    const queue = probes.filter((p) => !evidenceMap.has(`${p.targetId}::${p.probe}`));
    let done = probes.length - queue.length;
    params.onProgress?.(done, probes.length, phase);
    let idx = 0;
    let consecutiveErrors = 0;
    let totalSuccesses = 0;
    async function worker() {
      while (idx < queue.length) {
        if (params.signal?.aborted || abortedByCircuitBreaker)
          break;
        const item = queue[idx++];
        const key = `${item.targetId}::${item.probe}`;
        try {
          const res = await params.gateway.chatCompletion({
            model: params.modelId,
            messages: [{ role: "user", content: buildAchillesPrompt(item.probe) }],
            temperature: 0,
            maxTokens: 512,
            reasoningEffort: params.reasoningEffort && params.reasoningEffort !== "default" ? params.reasoningEffort : undefined,
            stream: false,
            timeoutMs: 60000,
            signal: params.signal
          });
          if (res.actualRoute && !actualRoute)
            actualRoute = res.actualRoute;
          const reply = res.text.trim();
          if (!reply && res.finishReason === "length") {
            evidenceMap.set(key, {
              targetId: item.targetId,
              targetLabel: item.targetLabel,
              family: item.family,
              probe: item.probe,
              reply: null,
              failed: false,
              error: "\u601D\u8003\u8017\u5C3D max_tokens \u672A\u8F93\u51FA\u6B63\u6587"
            });
            consecutiveErrors++;
            if (totalSuccesses === 0 && consecutiveErrors >= 3) {
              abortedByCircuitBreaker = true;
              break;
            }
            continue;
          }
          totalSuccesses++;
          consecutiveErrors = 0;
          evidenceMap.set(key, {
            targetId: item.targetId,
            targetLabel: item.targetLabel,
            family: item.family,
            probe: item.probe,
            reply,
            failed: isAchillesFailure(item.probe, reply)
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          consecutiveErrors++;
          evidenceMap.set(key, {
            targetId: item.targetId,
            targetLabel: item.targetLabel,
            family: item.family,
            probe: item.probe,
            reply: null,
            failed: false,
            error: msg.slice(0, 140)
          });
          if (totalSuccesses === 0 && consecutiveErrors >= 3 || consecutiveErrors >= 6 || /sign-in has expired|unauthorized|forbidden|401|403|404|overloaded: not asked again/i.test(msg)) {
            abortedByCircuitBreaker = true;
            break;
          }
        } finally {
          done++;
          params.onProgress?.(done, probes.length, phase);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
  }
  let effectiveMode = params.mode;
  const initialProbes = selectAchillesProbes(effectiveMode, claimedFamily);
  await executeProbes(initialProbes, effectiveMode);
  let evaluation = evaluateAchillesResults({
    mode: effectiveMode,
    claimedFamily,
    evidence: [...evidenceMap.values()]
  });
  if (effectiveMode === "fast" && params.autoEscalateDeep && evaluation.shouldEscalateDeep && !abortedByCircuitBreaker && !params.signal?.aborted) {
    effectiveMode = "deep";
    const allProbes = selectAchillesProbes("deep", claimedFamily);
    await executeProbes(allProbes, "deep");
    evaluation = evaluateAchillesResults({
      mode: "deep",
      claimedFamily,
      evidence: [...evidenceMap.values()]
    });
  }
  const allEvidence = [...evidenceMap.values()];
  allEvidence.sort((a, b) => Number(b.failed) - Number(a.failed) || a.targetId.localeCompare(b.targetId));
  return {
    id,
    modelId: params.modelId,
    source: params.source,
    mode: effectiveMode,
    claimedFamily,
    verdict: evaluation.verdict,
    topFamily: evaluation.topFamily,
    topTargetLabel: evaluation.topTargetLabel,
    topFailures: evaluation.topFailures,
    topTotal: evaluation.topTotal,
    totalProbes: allEvidence.length,
    actualRoute,
    latencyMs: Date.now() - startedAt,
    targetScores: evaluation.targetScores,
    evidence: allEvidence,
    error: evaluation.verdict === "error" ? lastError || "\u6240\u6709\u63A2\u9488\u8BF7\u6C42\u5747\u5931\u8D25" : null,
    createdAt: startedAt
  };
}

// src/server/pelican.ts
import { randomBytes as randomBytes4 } from "crypto";
var BENCHMARK_ID = "pelican-svg-v1";
var RUBRIC_VERSION = "bottlenecks-v2-strict";
var STANDARD_PELICAN_PROMPT = [
  "Generate a self-contained animated SVG (or single-file HTML containing an animated SVG) of a pelican riding a bicycle.",
  "Requirements:",
  "- Show a recognizable pelican (long beak with pouch, head, body, wings, legs/feet) seated on and riding a bicycle (two spoked wheels, frame, saddle, handlebars, pedals/crank).",
  "- Include smooth continuous animation: both wheels rotating accurately around their own centers, pedaling/leg motion, and subtle riding movement.",
  "- Keep the SVG clean and concise (roughly 80\u2013220 lines) without external images, fonts, or libraries.",
  "- Output only the self-contained SVG or HTML code."
].join(`
`);
function extractArtwork(raw) {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!cleaned)
    return null;
  const fenceRegex = /```(?:html|svg|xml)?\s*\n([\s\S]*?)```/gi;
  let match;
  const candidates = [];
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    if (match[1]?.trim())
      candidates.push(match[1].trim());
  }
  candidates.push(cleaned);
  for (const cand of candidates) {
    const htmlMatch = cand.match(/<!doctype\s+html[\s\S]*?<\/html>|<html[\s\S]*?<\/html>/i);
    if (htmlMatch) {
      return { kind: "html", code: htmlMatch[0].trim() };
    }
    const svgMatch = cand.match(/<svg[\s\S]*?<\/svg>/i);
    if (svgMatch) {
      return { kind: "svg", code: svgMatch[0].trim() };
    }
  }
  return null;
}
function evaluateStaticGate(artwork) {
  if (!artwork || !artwork.code.trim()) {
    return {
      score: 0,
      hasValidClosure: false,
      primitiveCount: 0,
      hasAnimation: false,
      notes: ["\u672A\u80FD\u63D0\u53D6\u5B8C\u6574\u95ED\u5408\u7684 SVG \u6216 HTML \u6587\u6863"]
    };
  }
  const code = artwork.code;
  const hasValidClosure = artwork.kind === "svg" ? /<svg\b/i.test(code) && /<\/svg>\s*$/i.test(code) : /<html\b/i.test(code) && /<\/html>\s*$/i.test(code);
  const primitiveMatches = code.match(/<(?:path|circle|ellipse|rect|polygon|polyline|line|canvas)\b/gi) ?? [];
  const primitiveCount = primitiveMatches.length;
  const animMatches = code.match(/@keyframes\b|<animate\b|<animateTransform\b|<animateMotion\b|requestAnimationFrame\b|setInterval\b/gi) ?? [];
  const hasAnimation = animMatches.length > 0 || /animation\s*:/i.test(code);
  const notes = [];
  let score = 0;
  if (hasValidClosure)
    score += 3;
  else
    notes.push("\u6587\u6863\u6807\u7B7E\u672A\u89C4\u8303\u95ED\u5408");
  if (primitiveCount >= 15)
    score += 3;
  else if (primitiveCount >= 8) {
    score += 2;
    notes.push(`\u51E0\u4F55\u56FE\u5143\u8F83\u7B80\u5355\uFF08${primitiveCount} \u4E2A\uFF09`);
  } else if (primitiveCount >= 3) {
    score += 1;
    notes.push(`\u51E0\u4F55\u56FE\u5143\u504F\u5C11\uFF08\u4EC5 ${primitiveCount} \u4E2A\uFF09`);
  } else {
    notes.push("\u51E0\u4E4E\u65E0\u6709\u6548\u77E2\u91CF\u51E0\u4F55\u56FE\u5143");
  }
  if (animMatches.length >= 2)
    score += 4;
  else if (hasAnimation) {
    score += 2;
    notes.push("\u4EC5\u68C0\u6D4B\u5230\u5355\u4E00\u52A8\u753B\u539F\u8BED\uFF0C\u7F3A\u5C11\u591A\u90E8\u4EF6\u8054\u52A8");
  } else {
    notes.push("\u672A\u68C0\u6D4B\u5230 SVG/CSS/JS \u52A8\u753B\u539F\u8BED");
  }
  return { score, hasValidClosure, primitiveCount, hasAnimation, notes };
}
var JUDGE_SYSTEM_PROMPT = `You are a notoriously strict, defect-driven technical evaluator for LLM spatial reasoning and rigid-body kinematics.
Avoid grade inflation! A typical working output from a strong production LLM should land around 58\u201375 total (48\u201365/90 judge points). Reserve 78+/90 (88+ total) ONLY for near-flawless studio-grade geometry and synchronized multi-part kinematics with virtually zero defects. If you list ANY real defect, you MUST deduct meaningful points from the affected dimension.

Evaluate the animated "pelican riding a bicycle" SVG/HTML artifact on 4 cognitive bottleneck dimensions totaling 90 points (ignore generic background/color prettiness):

1. spatial (0-20): Blind Spatial Projection \u2014 Independent 2D anatomy & bicycle geometry (distinct pelican beak + throat pouch + head/eye + sculpted torso + wings + legs; two equal spoked wheels on the same ground plane, closed diamond frame, fork, saddle, handlebars).
   - Crude geometric ovals/triangles or missing bike components (spokes/fork/crank): cap at <= 13/20.
   - Unrecognizable anatomy or abstract blobs: <= 7/20.
2. alignment (0-20): Compositional OOD Alignment \u2014 Cross-concept contact coupling: pelican rear clearly seated on a visible saddle, legs/feet actually meeting and tracking the pedals, wing/body posture aligned with handlebars and forward direction.
   - Saddle occluded/ambiguous or feet not visibly meeting pedals across frames: deduct 5\u20138 pts (cap at <= 13/20).
   - Floating/disconnected pelican or awkward backward posture: <= 7/20.
3. geometry (0-20): Global Coordinate Constraints & Zero-Drift \u2014 Long-range coordinate precision: frame tubes terminate cleanly at wheel hubs and bottom bracket; pedals attached to crank arms; no detached parts, clipping, or floating elements.
   - Any detached tube, misaligned hub, or stray clipping: deduct 4\u20138 pts.
4. kinematics (0-30, HIGHEST WEIGHT): Implicit Rigid-Body Kinematics \u2014 Compare the 4 frames (t=0.0s, 0.4s, 0.8s, 1.2s) and animation pivot math:
   - Both wheels MUST rotate cleanly IN PLACE around their exact hubs (any eccentric orbit/wobble: cap at <= 10/30).
   - Pedals/crank must rotate smoothly AND legs/feet must articulate in phase with the pedals (static legs or disconnected foot motion: cap at <= 18/30).
   - Background/road motion must match wheel rotation speed & direction (visible speed mismatch or static road while wheels spin: deduct 4\u20136 pts).
   - Static image or negligible change across the 4 frames: <= 6/30.

Calibration anchors (out of 90 judge points \u2014 add up to 10 static points for 0..100 total):
- 20\u201335 / 90: Barely recognizable shapes, floating parts, static or wildly orbiting wheels.
- 40\u201354 / 90: Recognizable pelican & bike, but clear alignment gaps, stiff/unsynced legs, or flawed pivots (typical degraded/weak model).
- 56\u201368 / 90: Solid pelican & bike, clean in-place wheel rotation and pedaling, but minor anatomical, contact-boundary, or road-speed flaws (typical strong production model -> 66\u201378 total).
- 72\u201380 / 90: Crisp sculpted anatomy, unambiguous seat/pedal/handlebar contact, well-synchronized multi-part kinematics with negligible flaws (flagship -> 82\u201390 total).
- 82+ / 90: Near-flawless animation with zero structural or kinematic defects (rare).

Output ONLY strict JSON (no markdown fences, no extra prose):
{
  "spatial": <int 0..20>,
  "alignment": <int 0..20>,
  "geometry": <int 0..20>,
  "kinematics": <int 0..30>,
  "summary": "<concise 1-2 sentence Chinese evaluation highlighting the key strengths or exact structural/kinematic failure>",
  "defects": ["<short specific Chinese defect 1>", "<short specific Chinese defect 2>"]
}`;
function buildVisionJudgeMessages(collageDataUrl, artwork, staticGate) {
  const codeExcerpt = artwork.code.slice(0, 4000);
  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: [
            "Below is a 2x2 keyframe collage captured at t=0.0s, 0.4s, 0.8s, and 1.2s from the rendered pelican-riding-bicycle animation.",
            `Static analysis: ${staticGate.primitiveCount} vector primitives, animation primitives detected: ${staticGate.hasAnimation}.`,
            "Compare the 4 frames carefully for: (a) wheel center drift / off-center orbiting, (b) whether motion actually occurs between frames, (c) pelican-to-bike contact points, and (d) frame tube alignment.",
            "Return strict JSON only.",
            "",
            "Truncated source excerpt for verifying pivot/transform coordinates:",
            codeExcerpt
          ].join(`
`)
        },
        {
          type: "image_url",
          image_url: { url: collageDataUrl, detail: "high" }
        }
      ]
    }
  ];
}
function buildCodeJudgeMessages(artwork, staticGate) {
  const trimmedCode = artwork.code.slice(0, 24000);
  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "No rendered image is available; inspect the SVG/HTML coordinate geometry, contact points, and animation pivot math (e.g., transform-origin, rotate(deg cx cy), keyframe coordinates) directly from the source code below.",
        `Static analysis: ${staticGate.primitiveCount} vector primitives, animation primitives detected: ${staticGate.hasAnimation}.`,
        "Return strict JSON only.",
        "",
        trimmedCode
      ].join(`
`)
    }
  ];
}
function clampInt(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n))
    return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function parseJudgeResponse(raw, staticGateScore) {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch)
    throw new Error("\u88C1\u5224\u6A21\u578B\u672A\u8FD4\u56DE\u5408\u6CD5 JSON \u8BC4\u5206");
  const parsed = JSON.parse(jsonMatch[0]);
  const subScores = {
    staticGate: clampInt(staticGateScore, 0, 10),
    spatial: clampInt(parsed.spatial, 0, 20),
    alignment: clampInt(parsed.alignment, 0, 20),
    geometry: clampInt(parsed.geometry, 0, 20),
    kinematics: clampInt(parsed.kinematics, 0, 30)
  };
  const totalScore = subScores.staticGate + subScores.spatial + subScores.alignment + subScores.geometry + subScores.kinematics;
  const summary = typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim().slice(0, 400) : "\u88C1\u5224\u5DF2\u5B8C\u6210\u4E94\u5927\u8BA4\u77E5\u7EF4\u5EA6\u8BC4\u5206\u3002";
  const defects = Array.isArray(parsed.defects) ? parsed.defects.filter((d) => typeof d === "string" && d.trim().length > 0).map((d) => d.trim().slice(0, 140)).slice(0, 8) : [];
  return { totalScore, subScores, summary, defects };
}
async function runPelicanCheck(params) {
  const id = `pel_${Date.now().toString(36)}_${randomBytes4(4).toString("hex")}`;
  const createdAt = Date.now();
  const isStandardPrompt = !params.customPrompt || params.customPrompt.trim() === STANDARD_PELICAN_PROMPT.trim();
  const benchmarkId = isStandardPrompt ? BENCHMARK_ID : "custom-prompt";
  params.onStep?.("\u751F\u6210\u9E48\u9E55\u52A8\u753B");
  let genText = "";
  let actualRoute = null;
  let latencyMs = 0;
  const requestedEffort = params.reasoningEffort && params.reasoningEffort !== "default" ? params.reasoningEffort : undefined;
  let usedNonThinkingFallback = false;
  const invokeGeneration = (effort, maxReasoningChars) => params.gateway.chatCompletion({
    model: params.modelId,
    messages: [{ role: "user", content: params.customPrompt?.trim() || STANDARD_PELICAN_PROMPT }],
    reasoningEffort: effort,
    stream: true,
    timeoutMs: params.timeoutMs,
    maxReasoningChars,
    signal: params.signal,
    onProgress: ({ reasoningChars, contentChars }) => {
      if (contentChars > 0) {
        params.onStep?.(`\u8F93\u51FA\u52A8\u753B\u4E2D (${(contentChars / 1000).toFixed(1)}k\u5B57)`);
      } else if (reasoningChars > 0) {
        params.onStep?.(`\u6DF1\u5EA6\u601D\u8003\u4E2D (${(reasoningChars / 1000).toFixed(1)}k\u5B57)`);
      }
    }
  });
  try {
    let gen;
    try {
      gen = await invokeGeneration(requestedEffort, requestedEffort === "none" ? undefined : 20000);
    } catch (firstErr) {
      const code = firstErr?.code;
      const isRunawayThinking = code === "RUNAWAY_THINKING" || firstErr instanceof Error && /\u5DF2\u6301\u7EED\u601D\u8003 \d+ \u5B57\u3001\u6B63\u6587 0 \u5B57/.test(firstErr.message);
      if (isRunawayThinking && requestedEffort !== "none" && !params.signal?.aborted) {
        usedNonThinkingFallback = true;
        params.onStep?.("\u6DF1\u5EA6\u601D\u8003\u8D85\u9650\uFF0C\u81EA\u52A8\u5207\u6362\u975E\u601D\u8003\u6A21\u5F0F\u91CD\u8BD5");
        gen = await invokeGeneration("none");
      } else {
        throw firstErr;
      }
    }
    genText = gen.text;
    actualRoute = gen.actualRoute;
    latencyMs = usedNonThinkingFallback ? Date.now() - createdAt : gen.latencyMs;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /timed out|timeout/i.test(msg);
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: isTimeout ? "timeout" : "failed",
        totalScore: null,
        subScores: null,
        judgeMode: null,
        judgeModel: params.judgeModel || null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: null,
        defects: [],
        latencyMs: Date.now() - createdAt,
        outputLength: 0,
        actualRoute,
        error: msg.slice(0, 240),
        createdAt
      },
      artworkKind: null,
      artworkCode: null,
      collageDataUrl: null
    };
  }
  const artwork = extractArtwork(genText);
  const staticGate = evaluateStaticGate(artwork);
  if (!artwork) {
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "no_artwork",
        totalScore: 0,
        subScores: { staticGate: 0, spatial: 0, alignment: 0, geometry: 0, kinematics: 0 },
        judgeMode: "static_only",
        judgeModel: null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: "\u6A21\u578B\u8F93\u51FA\u4E2D\u672A\u63D0\u53D6\u5230\u5B8C\u6574\u95ED\u5408\u7684 SVG/HTML \u52A8\u753B\u4EE3\u7801\u3002",
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: "\u672A\u751F\u6210\u5B8C\u6574\u4F5C\u54C1",
        createdAt
      },
      artworkKind: null,
      artworkCode: null,
      collageDataUrl: null
    };
  }
  let collageDataUrl = null;
  const wantVision = params.judgeModePreference === "vision" || params.judgeModePreference === "auto" && params.judgeSupportsVision;
  if (wantVision && params.renderer) {
    params.onStep?.("\u79BB\u5C4F\u6E32\u67D3 4 \u5E27\u622A\u56FE");
    collageDataUrl = await params.renderer.renderCollage(artwork.kind, artwork.code, params.signal);
  }
  if (!params.judgeModel.trim()) {
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "completed",
        totalScore: staticGate.score,
        subScores: {
          staticGate: staticGate.score,
          spatial: 0,
          alignment: 0,
          geometry: 0,
          kinematics: 0
        },
        judgeMode: "static_only",
        judgeModel: null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: "\u672A\u914D\u7F6E\u7B2C\u4E09\u65B9\u88C1\u5224\u6A21\u578B\uFF0C\u5F53\u524D\u4EC5\u5B8C\u6210 D1 \u9759\u6001\u95E8\u63A7\u68C0\u67E5\uFF08\u8BF7\u5728\u8BBE\u7F6E\u4E2D\u9009\u62E9\u89C6\u89C9/\u6587\u672C\u88C1\u5224\u6A21\u578B\u4EE5\u83B7\u53D6 0\u2013100 \u5B8C\u6574\u667A\u5206\uFF09\u3002",
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: null,
        createdAt
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl
    };
  }
  const effectiveJudgeMode = collageDataUrl && params.judgeModePreference !== "code" ? "vision" : "code";
  params.onStep?.(effectiveJudgeMode === "vision" ? "\u89C6\u89C9\u88C1\u5224\u6253\u5206\u4E2D" : "\u4EE3\u7801\u88C1\u5224\u6253\u5206\u4E2D");
  try {
    const judgeMessages = effectiveJudgeMode === "vision" && collageDataUrl ? buildVisionJudgeMessages(collageDataUrl, artwork, staticGate) : buildCodeJudgeMessages(artwork, staticGate);
    const judgeRes = await params.gateway.chatCompletion({
      model: params.judgeModel,
      messages: judgeMessages,
      temperature: 0,
      maxTokens: 900,
      stream: false,
      timeoutMs: Math.min(params.timeoutMs, 120000),
      signal: params.signal
    });
    const parsed = parseJudgeResponse(judgeRes.text, staticGate.score);
    const allDefects = [...staticGate.notes, ...parsed.defects].slice(0, 8);
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "completed",
        totalScore: parsed.totalScore,
        subScores: parsed.subScores,
        judgeMode: effectiveJudgeMode,
        judgeModel: params.judgeModel,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: parsed.summary,
        defects: allDefects,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: null,
        createdAt
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "failed",
        totalScore: null,
        subScores: null,
        judgeMode: effectiveJudgeMode,
        judgeModel: params.judgeModel,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: null,
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: `\u88C1\u5224\u6253\u5206\u5931\u8D25: ${msg.slice(0, 200)}`,
        createdAt
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl
    };
  }
}

// src/server/scheduler.ts
class PulseEngine {
  store;
  gateway;
  renderer;
  configDir;
  queue = [];
  controllers = new Map;
  taskStates = new Map;
  inFlightPromises = new Set;
  runningWorkers = 0;
  batchId = null;
  batchKind = null;
  batchSource = null;
  batchStartedAt = null;
  batchTotal = 0;
  batchCompleted = 0;
  lastError = null;
  catalogCache = null;
  scheduleHeartbeat = null;
  nextPelicanRunAt = null;
  nextAchillesRunAt = null;
  stopped = false;
  constructor(params) {
    this.store = params.store;
    this.gateway = params.gateway;
    this.renderer = params.renderer;
    this.configDir = params.configDir;
    this.reschedule();
  }
  getState() {
    const tasksObj = {};
    const activeList = [];
    for (const [id, st] of this.taskStates.entries()) {
      tasksObj[id] = { ...st };
      activeList.push({ modelId: id, step: st.step });
    }
    const running = this.taskStates.size > 0;
    const runningEntries = [...this.taskStates.values()].filter((t) => t.status === "running");
    const currentStep = runningEntries.length > 1 ? `\u5E76\u53D1\u8FD0\u884C ${runningEntries.length} \u4E2A\u6A21\u578B` : runningEntries[0]?.step ?? activeList[0]?.step ?? null;
    return {
      id: this.batchId,
      kind: this.batchKind,
      source: this.batchSource,
      running,
      startedAt: this.batchStartedAt,
      total: this.batchTotal,
      completed: this.batchCompleted,
      currentModel: runningEntries[0]?.modelId ?? activeList[0]?.modelId ?? null,
      currentStep,
      activeTasks: activeList,
      tasks: tasksObj,
      error: this.lastError
    };
  }
  getNextRuns() {
    return {
      nextPelicanRunAt: this.nextPelicanRunAt,
      nextAchillesRunAt: this.nextAchillesRunAt
    };
  }
  reschedule(now = Date.now()) {
    if (this.scheduleHeartbeat) {
      clearInterval(this.scheduleHeartbeat);
      this.scheduleHeartbeat = null;
    }
    if (this.stopped) {
      this.nextPelicanRunAt = null;
      this.nextAchillesRunAt = null;
      return;
    }
    const settings = this.store.getSettings();
    const prev = this.store.getScheduleState();
    const latest = this.store.getLatestRunTimestamps();
    const catchupGraceMs = 15000;
    const computeNext = (enabled, rawIntervalMinutes, prevNext, prevInterval, lastScheduledAt, latestRunAt) => {
      if (!enabled)
        return { next: null, interval: null };
      const interval = Math.max(60, rawIntervalMinutes);
      const intervalMs = interval * 60000;
      if (prevNext !== null && prevInterval === interval) {
        return { next: prevNext <= now ? now + catchupGraceMs : prevNext, interval };
      }
      const anchor = lastScheduledAt ?? latestRunAt;
      if (anchor !== null) {
        const candidate = anchor + intervalMs;
        return { next: candidate <= now ? now + catchupGraceMs : candidate, interval };
      }
      return { next: now + intervalMs, interval };
    };
    const pel = computeNext(settings.pelicanSchedule.enabled, settings.pelicanSchedule.intervalMinutes, prev.nextPelicanRunAt, prev.pelicanIntervalMinutes, prev.lastPelicanScheduledAt, latest.latestPelicanAt);
    const ach = computeNext(settings.achillesSchedule.enabled, settings.achillesSchedule.intervalMinutes, prev.nextAchillesRunAt, prev.achillesIntervalMinutes, prev.lastAchillesScheduledAt, latest.latestAchillesAt);
    this.nextPelicanRunAt = pel.next;
    this.nextAchillesRunAt = ach.next;
    this.store.saveScheduleState({
      pelicanIntervalMinutes: pel.interval,
      nextPelicanRunAt: pel.next,
      lastPelicanScheduledAt: prev.lastPelicanScheduledAt,
      achillesIntervalMinutes: ach.interval,
      nextAchillesRunAt: ach.next,
      lastAchillesScheduledAt: prev.lastAchillesScheduledAt
    });
    if (this.nextPelicanRunAt !== null || this.nextAchillesRunAt !== null) {
      this.scheduleHeartbeat = setInterval(() => this.tickSchedule(), 15000);
    }
  }
  tickSchedule(now = Date.now()) {
    if (this.stopped)
      return;
    const settings = this.store.getSettings();
    const state = this.store.getScheduleState();
    let dirty = false;
    if (settings.pelicanSchedule.enabled && this.nextPelicanRunAt !== null && now >= this.nextPelicanRunAt) {
      const interval = Math.max(60, settings.pelicanSchedule.intervalMinutes);
      this.nextPelicanRunAt = now + interval * 60000;
      state.pelicanIntervalMinutes = interval;
      state.lastPelicanScheduledAt = now;
      state.nextPelicanRunAt = this.nextPelicanRunAt;
      dirty = true;
      const targets = this.store.listMonitoredModels().filter((m) => m.enabled && !this.taskStates.has(m.modelId)).map((m) => m.modelId);
      if (targets.length) {
        try {
          this.startJob({ kind: "pelican", modelIds: targets, source: "scheduled" });
        } catch {}
      }
    }
    if (settings.achillesSchedule.enabled && this.nextAchillesRunAt !== null && now >= this.nextAchillesRunAt) {
      const interval = Math.max(60, settings.achillesSchedule.intervalMinutes);
      this.nextAchillesRunAt = now + interval * 60000;
      state.achillesIntervalMinutes = interval;
      state.lastAchillesScheduledAt = now;
      state.nextAchillesRunAt = this.nextAchillesRunAt;
      dirty = true;
      const targets = this.store.listMonitoredModels().filter((m) => m.enabled && !this.taskStates.has(m.modelId)).map((m) => m.modelId);
      if (targets.length) {
        try {
          this.startJob({ kind: "achilles", modelIds: targets, source: "scheduled", achillesMode: "fast" });
        } catch {}
      }
    }
    if (dirty) {
      this.store.saveScheduleState(state);
    }
  }
  cancel(modelId) {
    if (modelId) {
      this.queue = this.queue.filter((t) => t.modelId !== modelId);
      const ctrl = this.controllers.get(modelId);
      if (ctrl)
        ctrl.abort();
      if (!this.inFlightPromises.size || !ctrl) {
        this.taskStates.delete(modelId);
        this.controllers.delete(modelId);
      }
      this.maybeResetBatchIfIdle();
      return;
    }
    this.queue = [];
    for (const ctrl of this.controllers.values()) {
      ctrl.abort();
    }
  }
  async stop() {
    this.stopped = true;
    this.reschedule();
    this.cancel();
    if (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }
  startJob(params) {
    const uniqueIds = [...new Set(params.modelIds.map((m) => m.trim()).filter(Boolean))];
    if (!uniqueIds.length) {
      throw Object.assign(new Error("\u8BF7\u81F3\u5C11\u9009\u62E9\u4E00\u4E2A\u5F85\u68C0\u6D4B\u6A21\u578B\u3002"), { status: 400 });
    }
    const idleIds = uniqueIds.filter((id) => !this.taskStates.has(id));
    if (!idleIds.length) {
      throw Object.assign(new Error("\u6240\u9009\u6A21\u578B\u5DF2\u5728\u68C0\u6D4B\u961F\u5217\u4E2D\uFF0C\u8BF7\u7A0D\u5019\u6216\u5148\u53D6\u6D88\u5F53\u524D\u4EFB\u52A1\u3002"), { status: 409 });
    }
    const now = Date.now();
    const addedUnits = params.kind === "full" ? idleIds.length * 2 : idleIds.length;
    if (this.taskStates.size === 0) {
      this.batchId = `job_${now.toString(36)}_${randomBytes5(3).toString("hex")}`;
      this.batchKind = params.kind;
      this.batchSource = params.source;
      this.batchStartedAt = now;
      this.batchTotal = addedUnits;
      this.batchCompleted = 0;
      this.lastError = null;
    } else {
      this.batchTotal += addedUnits;
    }
    for (const modelId of idleIds) {
      const controller = new AbortController;
      this.controllers.set(modelId, controller);
      this.taskStates.set(modelId, {
        modelId,
        kind: params.kind,
        status: "queued",
        step: "\u6392\u961F\u4E2D",
        startedAt: now
      });
      this.queue.push({
        modelId,
        kind: params.kind,
        source: params.source,
        achillesMode: params.achillesMode ?? "fast",
        customPrompt: params.customPrompt,
        controller,
        startedAt: now
      });
    }
    this.pumpQueue();
    return this.getState();
  }
  async getCatalogMap() {
    const now = Date.now();
    if (this.catalogCache && now - this.catalogCache.at < 30000) {
      return this.catalogCache.map;
    }
    try {
      const catalog = await this.gateway.listModels();
      const map = new Map(catalog.map((c) => [c.id, c]));
      this.catalogCache = { at: now, map };
      return map;
    } catch {
      return this.catalogCache?.map ?? new Map;
    }
  }
  updateTaskStep(modelId, step, status = "running") {
    const prev = this.taskStates.get(modelId);
    if (!prev)
      return;
    this.taskStates.set(modelId, { ...prev, status, step });
  }
  maybeResetBatchIfIdle() {
    if (this.taskStates.size === 0 && this.queue.length === 0 && this.runningWorkers === 0) {
      this.batchId = null;
      this.batchKind = null;
      this.batchSource = null;
      this.batchStartedAt = null;
      this.batchTotal = 0;
      this.batchCompleted = 0;
    }
  }
  pumpQueue() {
    if (this.stopped)
      return;
    const settings = this.store.getSettings();
    const limit = Math.min(6, Math.max(1, settings.concurrency || 3));
    while (this.runningWorkers < limit && this.queue.length > 0) {
      const task = this.queue.shift();
      if (task.controller.signal.aborted) {
        this.taskStates.delete(task.modelId);
        this.controllers.delete(task.modelId);
        continue;
      }
      this.runningWorkers++;
      this.updateTaskStep(task.modelId, "\u51C6\u5907\u4E2D", "running");
      const p = this.runSingleModelTask(task).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      }).finally(() => {
        this.runningWorkers--;
        this.taskStates.delete(task.modelId);
        this.controllers.delete(task.modelId);
        this.inFlightPromises.delete(p);
        this.pumpQueue();
        this.maybeResetBatchIfIdle();
      });
      this.inFlightPromises.add(p);
    }
  }
  async runSingleModelTask(task) {
    const { modelId, controller } = task;
    const signal = controller.signal;
    if (signal.aborted)
      return;
    const settings = this.store.getSettings();
    const catalogMap = await this.getCatalogMap();
    const monitoredList = this.store.listMonitoredModels();
    if (!monitoredList.some((m) => m.modelId === modelId) && task.source !== "lab") {
      const cat = catalogMap.get(modelId);
      const provider = cat?.provider ?? modelId.split("/")[0] ?? "unknown";
      this.store.upsertMonitoredModel({
        modelId,
        displayName: cat?.name ?? modelId,
        provider,
        channelClass: cat?.channelClass ?? inferChannelClass(provider, modelId),
        claimedFamily: cat?.claimedFamily ?? inferClaimedFamily(modelId),
        enabled: true
      });
    }
    const monitored = this.store.listMonitoredModels().find((m) => m.modelId === modelId);
    const claimedFamily = monitored?.claimedFamily ?? catalogMap.get(modelId)?.claimedFamily ?? inferClaimedFamily(modelId);
    const judgeCatalog = settings.judgeModel ? catalogMap.get(settings.judgeModel) : undefined;
    const judgeSupportsVision = judgeCatalog?.supportsVision ?? /gpt-4o|gpt-5|gpt-6|claude|gemini|vl/i.test(settings.judgeModel);
    let fatalUpstreamError = null;
    if (task.kind === "pelican" || task.kind === "full") {
      this.updateTaskStep(modelId, "\u751F\u6210\u9E48\u9E55\u52A8\u753B");
      const result = await runPelicanCheck({
        modelId,
        source: task.source,
        gateway: this.gateway,
        judgeModel: settings.judgeModel,
        judgeModePreference: settings.judgeMode,
        judgeSupportsVision,
        reasoningEffort: settings.pelicanReasoningEffort,
        timeoutMs: settings.timeoutMs,
        renderer: this.renderer,
        customPrompt: task.customPrompt,
        signal,
        onStep: (step) => this.updateTaskStep(modelId, step)
      });
      if (signal.aborted)
        return;
      this.store.insertPelicanRun({
        ...result.record,
        artworkKind: result.artworkKind,
        artworkCode: result.artworkCode,
        collageDataUrl: result.collageDataUrl
      });
      this.batchCompleted++;
      if (result.record.status === "failed" && result.record.outputLength === 0 && result.record.error && !result.record.error.startsWith("\u88C1\u5224\u6253\u5206\u5931\u8D25")) {
        fatalUpstreamError = result.record.error;
      }
      if (result.record.totalScore !== null && task.source !== "lab") {
        const row = this.store.getDashboardRows().find((r) => r.modelId === modelId);
        if (row) {
          const dropPctThreshold = Math.max(5, settings.alerts.dropPercentThreshold || 15);
          if (row.customMinScore !== null && result.record.totalScore < row.customMinScore) {
            await dispatchAlert({
              store: this.store,
              configDir: this.configDir,
              modelId,
              kind: "low_score",
              title: `\u26A0\uFE0F ModelPulse \u81EA\u5B9A\u4E49\u9608\u503C\u544A\u8B66 \xB7 ${row.displayName}`,
              body: `\u6A21\u578B ${modelId} \u6700\u65B0\u667A\u5206 ${row.latestScore}/100\uFF0C\u4F4E\u4E8E\u8BE5\u6A21\u578B\u81EA\u5B9A\u4E49\u9608\u503C\uFF08${row.customMinScore}\uFF09\u3002
\u88C1\u5224\u6458\u8981\uFF1A${result.record.summary || "\u65E0"}`,
              event: {
                kind: "low_score",
                modelId,
                score: result.record.totalScore,
                threshold: row.customMinScore,
                source: "custom"
              }
            });
          } else if (row.baselineReady && row.deltaPercentFromBaseline !== null && row.deltaPercentFromBaseline <= -dropPctThreshold) {
            await dispatchAlert({
              store: this.store,
              configDir: this.configDir,
              modelId,
              kind: "score_drop",
              title: `\u26A0\uFE0F ModelPulse \u964D\u667A\u544A\u8B66 \xB7 ${row.displayName}`,
              body: `\u6A21\u578B ${modelId} \u6700\u65B0\u667A\u5206 ${row.latestScore}/100\uFF0C\u8F83\u81EA\u8EAB\u5386\u53F2\u57FA\u7EBF\uFF08${row.baseline7d}\uFF09\u9AA4\u964D ${Math.abs(row.deltaPercentFromBaseline)}%\uFF08\u89E6\u53D1 -${dropPctThreshold}% \u9884\u8B66\u7EBF\uFF09\u3002
\u88C1\u5224\u6458\u8981\uFF1A${result.record.summary || "\u65E0"}`,
              event: {
                kind: "score_drop",
                modelId,
                score: row.latestScore,
                baseline7d: row.baseline7d,
                delta: row.deltaFromBaseline,
                deltaPercent: row.deltaPercentFromBaseline
              }
            });
          } else if (settings.alerts.enableGlobalMinScore && result.record.totalScore < settings.alerts.minScoreThreshold) {
            await dispatchAlert({
              store: this.store,
              configDir: this.configDir,
              modelId,
              kind: "low_score",
              title: `\u26A0\uFE0F ModelPulse \u4F4E\u5206\u544A\u8B66 \xB7 ${row.displayName}`,
              body: `\u6A21\u578B ${modelId} \u6700\u65B0\u667A\u5206 ${result.record.totalScore}/100\uFF0C\u4F4E\u4E8E\u5168\u5C40\u56FA\u5B9A\u4E0B\u9650\uFF08${settings.alerts.minScoreThreshold}\uFF09\u3002
\u88C1\u5224\u6458\u8981\uFF1A${result.record.summary || "\u65E0"}`,
              event: {
                kind: "low_score",
                modelId,
                score: result.record.totalScore,
                threshold: settings.alerts.minScoreThreshold,
                source: "global"
              }
            });
          }
        }
      }
    }
    if (signal.aborted)
      return;
    if (task.kind === "achilles" || task.kind === "full") {
      const mode = task.achillesMode ?? "fast";
      if (fatalUpstreamError) {
        this.store.insertAchillesRun({
          id: `ach_${Date.now().toString(36)}_${randomBytes5(4).toString("hex")}`,
          modelId,
          source: task.source,
          mode,
          claimedFamily,
          verdict: "error",
          topFamily: null,
          topTargetLabel: null,
          topFailures: 0,
          topTotal: 0,
          totalProbes: 0,
          actualRoute: null,
          latencyMs: 0,
          targetScores: [],
          evidence: [],
          error: `\u4E0A\u6E38\u4E0D\u53EF\u7528\u5DF2\u5FEB\u901F\u8DF3\u8FC7\u8840\u7EDF\u63A2\u6D4B\uFF1A${fatalUpstreamError}`,
          createdAt: Date.now()
        });
        this.batchCompleted++;
        return;
      }
      this.updateTaskStep(modelId, "\u8840\u7EDF\u9A8C\u771F\u4E2D");
      const ach = await runAchillesCheck({
        modelId,
        source: task.source,
        mode,
        claimedFamily,
        autoEscalateDeep: settings.achillesSchedule.autoEscalateDeep,
        reasoningEffort: settings.achillesReasoningEffort,
        gateway: this.gateway,
        concurrency: 6,
        signal,
        onProgress: (done, total, phase) => {
          this.updateTaskStep(modelId, `${phase === "deep" ? "\u6DF1\u5EA6" : "\u5FEB\u901F"}\u8840\u7EDF (${done}/${total})`);
        }
      });
      if (signal.aborted)
        return;
      this.store.insertAchillesRun(ach);
      this.batchCompleted++;
      if (ach.verdict === "suspected_spoof" && settings.alerts.alertOnSpoof && task.source !== "lab") {
        const sampleEvidence = ach.evidence.filter((e) => e.failed && e.family === ach.topFamily).slice(0, 3).map((e) => `\xAB${e.probe}\xBB \u2192 ${String(e.reply ?? "").slice(0, 32)}`).join("\uFF1B");
        await dispatchAlert({
          store: this.store,
          configDir: this.configDir,
          modelId,
          kind: "suspected_spoof",
          title: `\uD83D\uDEA8 ModelPulse \u7591\u4F3C\u5957\u58F3\u544A\u8B66 \xB7 ${modelId}`,
          body: `\u5BA3\u79F0\u5BB6\u65CF\uFF1A${ach.claimedFamily || "\u672A\u77E5"}\uFF0C\u5B9E\u6D4B\u547D\u4E2D ${ach.topFamily}\uFF08${ach.topTargetLabel}\uFF09${ach.topFailures}/${ach.topTotal} \u4E2A Achilles Token\u3002
\u8BC1\u636E\uFF1A${sampleEvidence}`,
          event: {
            kind: "suspected_spoof",
            modelId,
            claimedFamily: ach.claimedFamily,
            suspectedFamily: ach.topFamily,
            failures: ach.topFailures,
            total: ach.topTotal
          }
        });
      }
    }
  }
}

// src/server/server.ts
var MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2"
};
function buildUiCsp(port) {
  const own = `http://127.0.0.1:${port} http://localhost:${port}`;
  return [
    "default-src 'none'",
    `script-src 'self' ${own} 'unsafe-inline'`,
    `style-src 'self' ${own} 'unsafe-inline'`,
    `img-src 'self' ${own} data: blob:`,
    `font-src 'self' ${own} data:`,
    `connect-src 'self' ${own}`,
    `frame-src 'self' ${own} data: blob:`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*"
  ].join("; ");
}
async function readJsonBody(req, maxBytes = 512000) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes)
      throw Object.assign(new Error("\u8BF7\u6C42\u4F53\u8D85\u8FC7\u5B89\u5168\u4E0A\u9650"), { status: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw)
    return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("\u8BF7\u6C42 JSON \u683C\u5F0F\u4E0D\u6B63\u786E"), { status: 400 });
  }
}
async function startModelPulseServer(opts) {
  const port = opts?.port ?? 3498;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("ModelPulse \u7AEF\u53E3\u5FC5\u987B\u4E3A 0\u201365535 \u7684\u6574\u6570");
  }
  const configDir = opts?.configDir ?? resolveConfigDir();
  const dbPath = opts?.dbPath ?? join4(configDir, "plugin-data", "model-pulse", "data.db");
  const uiDir = opts?.uiDir ?? resolve(import.meta.dirname, existsSync(resolve(import.meta.dirname, "ui/index.html")) ? "ui" : "../../dist/ui");
  const store = new PulseStore(dbPath);
  const gateway = opts?.gateway ?? createMagpieGateway({ configDir, gatewayKeyName: opts?.gatewayKeyName });
  const renderer = opts?.renderer ?? createChromeRenderer();
  const engine = new PulseEngine({ store, gateway, renderer, configDir });
  const token = randomBytes6(32).toString("hex");
  const tokenBuf = Buffer.from(token);
  let actualPort = port;
  const corsHeaders = (req) => req.headers.origin ? {
    "access-control-allow-origin": req.headers.origin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, x-pulse-token",
    vary: "Origin"
  } : {};
  const baseHeaders = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  };
  function sendJson(req, res, status, data, allowCors = true) {
    res.writeHead(status, {
      ...baseHeaders,
      ...allowCors ? corsHeaders(req) : {},
      "content-type": "application/json; charset=utf-8"
    });
    res.end(JSON.stringify(data));
  }
  function verifyToken(req) {
    const supplied = Buffer.from(String(req.headers["x-pulse-token"] || ""));
    return supplied.length === tokenBuf.length && timingSafeEqual(supplied, tokenBuf);
  }
  const server = http2.createServer(async (req, res) => {
    const ownHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    const hostHeader = String(req.headers.host || "").toLowerCase();
    if (!ownHosts.includes(hostHeader)) {
      return sendJson(req, res, 403, { error: "\u4EC5\u5141\u8BB8\u672C\u673A Magpie \u9875\u9762\u8BBF\u95EE ModelPulse \u670D\u52A1" }, false);
    }
    const ownOrigin = `http://${hostHeader}`;
    if (req.headers.origin && !["null", ownOrigin].includes(req.headers.origin)) {
      return sendJson(req, res, 403, { error: "\u8BF7\u6C42\u6765\u6E90\u4E0D\u88AB\u5141\u8BB8" }, false);
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...baseHeaders, ...corsHeaders(req) });
      return res.end();
    }
    try {
      const url = new URL(req.url || "/", ownOrigin);
      const pathname = url.pathname;
      if (req.method === "POST" && pathname === "/internal/handover") {
        if (!opts?.identity) {
          return sendJson(req, res, 404, { error: "handover disabled" }, false);
        }
        const supplied = Buffer.from(String(req.headers["x-modelpulse-control"] || ""));
        const expected = Buffer.from(opts.identity.controlToken);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return sendJson(req, res, 403, { error: "forbidden" }, false);
        }
        const body = await readJsonBody(req, 8192);
        if (body.receiver !== opts.identity.instanceId || body.parentPid !== opts.identity.parentPid || typeof body.generationAt !== "number" || typeof body.generationNonce !== "string") {
          return sendJson(req, res, 400, { error: "invalid handover payload" }, false);
        }
        const candidateIsNewer = body.generationAt > opts.identity.generationAt || body.generationAt === opts.identity.generationAt && body.generationNonce > opts.identity.generationNonce;
        if (!candidateIsNewer) {
          return sendJson(req, res, 409, { error: "superseded" }, false);
        }
        sendJson(req, res, 200, { ok: true }, false);
        setTimeout(() => {
          opts.onRetire?.();
          close().catch(() => {});
        }, 15);
        return;
      }
      if (pathname.startsWith("/api/")) {
        if (!verifyToken(req)) {
          return sendJson(req, res, 403, { error: "\u9875\u9762\u4F1A\u8BDD\u4EE4\u724C\u5DF2\u5931\u6548\uFF0C\u8BF7\u5237\u65B0\u9875\u9762\u91CD\u65B0\u8FDE\u63A5" });
        }
        if (req.method === "GET" && pathname === "/api/overview") {
          const chromePath = renderer.detect();
          const notifyChannels = await readGatewayNotifyChannels(configDir);
          const nextRuns = engine.getNextRuns();
          return sendJson(req, res, 200, {
            dashboard: store.getDashboardRows(),
            settings: store.getSettings(),
            job: engine.getState(),
            alerts: store.listAlertLogs(30),
            capabilities: {
              chromeAvailable: Boolean(chromePath),
              chromePath,
              gatewayNotifyDetected: notifyChannels.length > 0,
              gatewayNotifyChannelCount: notifyChannels.length,
              storageBytes: store.getStorageBytes(),
              ...nextRuns
            }
          });
        }
        if (req.method === "GET" && pathname === "/api/state") {
          return sendJson(req, res, 200, engine.getState());
        }
        if (req.method === "GET" && pathname === "/api/catalog") {
          const models = await gateway.listModels();
          return sendJson(req, res, 200, { models });
        }
        if (req.method === "POST" && pathname === "/api/monitored") {
          const body = await readJsonBody(req);
          if (!Array.isArray(body.models) || !body.models.length) {
            throw Object.assign(new Error("models \u4E0D\u80FD\u4E3A\u7A7A"), { status: 400 });
          }
          for (const m of body.models) {
            const id = String(m.modelId || "").trim();
            if (!id)
              continue;
            const provider = String(m.provider || id.split("/")[0] || "unknown");
            store.upsertMonitoredModel({
              modelId: id,
              displayName: String(m.displayName || id),
              provider,
              channelClass: m.channelClass || inferChannelClass(provider, id),
              claimedFamily: m.claimedFamily !== undefined ? m.claimedFamily : inferClaimedFamily(id, m.displayName),
              enabled: m.enabled !== false
            });
          }
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }
        if (req.method === "POST" && pathname === "/api/monitored/threshold") {
          const body = await readJsonBody(req);
          const modelId = String(body.modelId || "").trim();
          if (!modelId)
            throw Object.assign(new Error("\u7F3A\u5C11 modelId"), { status: 400 });
          store.setModelCustomMinScore(modelId, body.customMinScore === null || body.customMinScore === undefined ? null : Number(body.customMinScore));
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }
        if (req.method === "DELETE" && pathname === "/api/monitored") {
          const modelId = url.searchParams.get("modelId")?.trim();
          if (!modelId)
            throw Object.assign(new Error("\u7F3A\u5C11 modelId"), { status: 400 });
          store.removeMonitoredModel(modelId);
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }
        if (req.method === "GET" && pathname === "/api/model/history") {
          const modelId = url.searchParams.get("modelId")?.trim();
          if (!modelId)
            throw Object.assign(new Error("\u7F3A\u5C11 modelId"), { status: 400 });
          return sendJson(req, res, 200, {
            pelicanRuns: store.listPelicanRuns(modelId, 120),
            achillesRuns: store.listAchillesRuns(modelId, 40),
            communityBaseline: []
          });
        }
        if (req.method === "GET" && pathname === "/api/previews") {
          const rows = store.getDashboardRows();
          const previews = {};
          for (const row of rows) {
            const targetId = row.latestPelicanId || [...row.sparkline].reverse().find((s) => s.hasArtwork)?.id || null;
            if (!targetId)
              continue;
            const detail = store.getPelicanRunDetail(targetId);
            if (detail?.artworkCode && detail.artworkKind) {
              previews[row.modelId] = {
                runId: detail.id,
                kind: detail.artworkKind,
                code: detail.artworkCode
              };
            }
          }
          return sendJson(req, res, 200, { previews });
        }
        if (req.method === "GET" && pathname === "/api/pelican/detail") {
          const id = url.searchParams.get("id")?.trim();
          if (!id)
            throw Object.assign(new Error("\u7F3A\u5C11 id"), { status: 400 });
          const detail = store.getPelicanRunDetail(id);
          if (!detail)
            throw Object.assign(new Error("\u672A\u627E\u5230\u8BE5\u68C0\u6D4B\u8BB0\u5F55"), { status: 404 });
          return sendJson(req, res, 200, detail);
        }
        if (req.method === "POST" && pathname === "/api/run/pelican") {
          const body = await readJsonBody(req);
          const job = engine.startJob({
            kind: "pelican",
            modelIds: body.modelIds ?? [],
            source: body.source === "lab" ? "lab" : "manual",
            customPrompt: body.customPrompt
          });
          return sendJson(req, res, 202, job);
        }
        if (req.method === "POST" && pathname === "/api/run/achilles") {
          const body = await readJsonBody(req);
          const job = engine.startJob({
            kind: "achilles",
            modelIds: body.modelIds ?? [],
            source: body.source === "lab" ? "lab" : "manual",
            achillesMode: body.mode === "deep" ? "deep" : "fast"
          });
          return sendJson(req, res, 202, job);
        }
        if (req.method === "POST" && pathname === "/api/run/full") {
          const body = await readJsonBody(req);
          const job = engine.startJob({
            kind: "full",
            modelIds: body.modelIds ?? [],
            source: "manual",
            achillesMode: body.achillesMode === "deep" ? "deep" : "fast"
          });
          return sendJson(req, res, 202, job);
        }
        if (req.method === "POST" && pathname === "/api/cancel") {
          const body = await readJsonBody(req).catch(() => ({ modelId: undefined }));
          engine.cancel(body.modelId?.trim() || undefined);
          return sendJson(req, res, 200, engine.getState());
        }
        if (req.method === "POST" && pathname === "/api/settings") {
          const body = await readJsonBody(req);
          const saved = store.saveSettings(body);
          engine.reschedule();
          return sendJson(req, res, 200, { settings: saved, ...engine.getNextRuns() });
        }
        if (req.method === "POST" && pathname === "/api/alerts/test") {
          const settings = store.getSettings();
          const channels = [...settings.alerts.channels.filter(isUsableChannel)];
          if (settings.alerts.reuseGatewayNotify) {
            const reused = await readGatewayNotifyChannels(configDir);
            for (const ch of reused)
              channels.push(ch);
          }
          if (!channels.length) {
            throw Object.assign(new Error("\u5F53\u524D\u6CA1\u6709\u53EF\u7528\u7684\u63A8\u9001\u6E20\u9053\uFF0C\u8BF7\u5148\u6DFB\u52A0 Webhook/IM \u6E20\u9053\u6216\u52FE\u9009\u590D\u7528 Notify \u63D2\u4EF6\u6E20\u9053"), {
              status: 400
            });
          }
          const results = await Promise.all(channels.map((ch) => sendChannelNotification(ch, {
            title: "\u2705 ModelPulse \u6D4B\u8BD5\u63A8\u9001",
            body: "\u544A\u8B66\u901A\u9053\u8FDE\u63A5\u6B63\u5E38\uFF1A\u5F53\u6A21\u578B\u667A\u5206\u9AA4\u964D\u6216\u68C0\u6D4B\u5230\u7591\u4F3C\u5957\u58F3\u65F6\uFF0C\u5C06\u4F1A\u901A\u8FC7\u6B64\u6E20\u9053\u7B2C\u4E00\u65F6\u95F4\u901A\u77E5\u4F60\u3002",
            ok: true,
            event: { kind: "test", source: "model-pulse" }
          })));
          return sendJson(req, res, 200, { results });
        }
        return sendJson(req, res, 404, { error: "\u4E0D\u5B58\u5728\u7684 ModelPulse \u63A5\u53E3" });
      }
      if (req.method !== "GET") {
        return sendJson(req, res, 405, { error: "\u4E0D\u652F\u6301\u7684\u8BF7\u6C42\u65B9\u6CD5" }, false);
      }
      const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = resolve(uiDir, safePath);
      if (!filePath.startsWith(resolve(uiDir))) {
        return sendJson(req, res, 403, { error: "\u8DEF\u5F84\u975E\u6CD5" }, false);
      }
      let content;
      try {
        content = await readFile3(filePath);
      } catch {
        return sendJson(req, res, 404, { error: "\u8D44\u6E90\u4E0D\u5B58\u5728\uFF08\u8BF7\u5148\u8FD0\u884C bun run build \u6784\u5EFA\u524D\u7AEF\uFF09" }, false);
      }
      const ext = extname(filePath).toLowerCase();
      const contentType = MIME[ext] || "application/octet-stream";
      const isHtml = ext === ".html";
      if (isHtml) {
        content = Buffer.from(content.toString("utf8").replaceAll("__PULSE_TOKEN__", token), "utf8");
      }
      res.writeHead(200, {
        ...baseHeaders,
        ...!isHtml ? corsHeaders(req) : {},
        "content-type": contentType,
        ...isHtml ? { "content-security-policy": buildUiCsp(actualPort) } : {}
      });
      res.end(content);
    } catch (err) {
      const status = err?.status || 500;
      const message = err instanceof Error ? err.message : "\u670D\u52A1\u5185\u90E8\u9519\u8BEF";
      if (!res.headersSent) {
        sendJson(req, res, status, { error: message });
      } else {
        res.end();
      }
    }
  });
  await new Promise((resolveBind, rejectBind) => {
    server.once("error", rejectBind);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", rejectBind);
      const addr = server.address();
      actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolveBind();
    });
  });
  let closed = false;
  async function close() {
    if (closed)
      return;
    closed = true;
    await engine.stop();
    await new Promise((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    store.close();
  }
  return { port: actualPort, token, server, store, engine, close };
}
var LIFECYCLE_REGISTRY = Symbol.for("magpie-model-pulse.lifecycle.v1");
var OWNER_FILE = "service-owner.json";
function createIdentity() {
  return {
    instanceId: randomBytes6(16).toString("hex"),
    controlToken: randomBytes6(32).toString("hex"),
    generationAt: Math.floor(performance.timeOrigin),
    generationNonce: randomBytes6(16).toString("hex"),
    pid: process.pid,
    parentPid: process.ppid
  };
}
function publishOwnerFile(dataDir, identity, port) {
  try {
    mkdirSync2(dataDir, { recursive: true, mode: 448 });
    const tmp = join4(dataDir, `${OWNER_FILE}.${process.pid}.${randomBytes6(6).toString("hex")}.tmp`);
    writeFileSync(tmp, `${JSON.stringify({ ...identity, port })}
`, { mode: 384 });
    chmodSync2(tmp, 384);
    renameSync(tmp, join4(dataDir, OWNER_FILE));
  } catch {}
}
async function requestLoopbackHandover(params) {
  let owner = null;
  try {
    const raw = readFileSync(join4(params.dataDir, OWNER_FILE), "utf8");
    owner = JSON.parse(raw);
  } catch {
    return "none";
  }
  if (!owner || owner.port !== params.port || owner.parentPid !== params.identity.parentPid || owner.instanceId === params.identity.instanceId || typeof owner.controlToken !== "string" || owner.controlToken.length !== 64) {
    return "none";
  }
  const newer = params.identity.generationAt > owner.generationAt || params.identity.generationAt === owner.generationAt && params.identity.generationNonce > owner.generationNonce;
  if (!newer)
    return "superseded";
  const payload = JSON.stringify({
    receiver: owner.instanceId,
    instanceId: params.identity.instanceId,
    generationAt: params.identity.generationAt,
    generationNonce: params.identity.generationNonce,
    parentPid: params.identity.parentPid
  });
  return await new Promise((resolveResult) => {
    const req = http2.request({
      host: "127.0.0.1",
      port: params.port,
      path: "/internal/handover",
      method: "POST",
      timeout: 1200,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        "x-modelpulse-control": owner.controlToken
      }
    }, (res) => {
      res.resume();
      if (res.statusCode === 200)
        resolveResult("handed_over");
      else if (res.statusCode === 409)
        resolveResult("superseded");
      else
        resolveResult("none");
    });
    req.on("timeout", () => {
      req.destroy();
      resolveResult("none");
    });
    req.on("error", () => resolveResult("none"));
    req.end(payload);
  });
}
function activatePlugin(params) {
  const port = params.options?.port === undefined ? 3498 : Number(params.options.port);
  const configDir = resolveConfigDir();
  const dataDir = join4(configDir, "plugin-data", "model-pulse");
  const g = globalThis;
  const registry = g[LIFECYCLE_REGISTRY] ||= new Map;
  const prev = registry.get(dataDir);
  if (prev && prev.revision === params.revision && prev.port === port)
    return;
  const predecessor = prev ? prev.stop().catch(() => {}) : Promise.resolve();
  const identity = createIdentity();
  let stopped = false;
  let instance = null;
  let retryTimer = null;
  let starting = null;
  let stopping = null;
  const retire = () => {
    stop().catch(() => {});
  };
  function stop() {
    if (stopping)
      return stopping;
    stopped = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    process.stdin?.removeListener?.("end", retire);
    process.stdin?.removeListener?.("close", retire);
    process.removeListener("SIGTERM", retire);
    stopping = Promise.resolve(starting).catch(() => {}).then(() => instance?.close().catch(() => {})).then(() => {
      instance = null;
    });
    return stopping;
  }
  function scheduleAttempt(attempt) {
    if (stopped)
      return;
    starting = (async () => {
      await predecessor;
      if (stopped)
        return;
      try {
        const srv = await startModelPulseServer({
          port,
          configDir,
          gatewayKeyName: params.options?.gatewayKeyName,
          identity,
          onRetire: retire
        });
        if (stopped) {
          await srv.close().catch(() => {});
          return;
        }
        instance = srv;
        publishOwnerFile(dataDir, identity, srv.port);
        console.error(`[model-pulse] listening on 127.0.0.1:${srv.port}`);
      } catch (err) {
        if (stopped)
          return;
        const code = err?.code;
        if (code === "EADDRINUSE") {
          const handover = await requestLoopbackHandover({ dataDir, port, identity });
          if (handover === "superseded") {
            stop();
            return;
          }
          const delay = handover === "handed_over" ? 120 : Math.min(3000, 300 + attempt * 250);
          retryTimer = setTimeout(() => {
            retryTimer = null;
            scheduleAttempt(attempt + 1);
          }, delay);
          retryTimer.unref?.();
          return;
        }
        console.error(`[model-pulse] startup error: ${err instanceof Error ? err.message : String(err)}`);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          scheduleAttempt(attempt + 1);
        }, 5000);
        retryTimer.unref?.();
      }
    })();
  }
  process.stdin?.once?.("end", retire);
  process.stdin?.once?.("close", retire);
  process.once("SIGTERM", retire);
  if (process.stdin?.readableEnded || process.stdin?.destroyed) {
    retire();
  } else {
    scheduleAttempt(0);
  }
  registry.set(dataDir, { revision: params.revision, port, stop });
}
export {
  activatePlugin,
  buildUiCsp,
  requestLoopbackHandover,
  startModelPulseServer
};
