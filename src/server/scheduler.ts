import { randomBytes } from "node:crypto";
import type {
  AchillesMode,
  ActiveJobState,
  CatalogModel,
  ModelTaskState,
  RunSource,
} from "../shared/types.ts";
import { runAchillesCheck } from "./achilles.ts";
import type { PulseStore } from "./db.ts";
import { inferChannelClass, inferClaimedFamily, type MagpieGateway } from "./gateway.ts";
import { dispatchAlert } from "./notify.ts";
import { runPelicanCheck } from "./pelican.ts";
import type { FrameRenderer } from "./renderer.ts";

interface QueuedModelTask {
  modelId: string;
  kind: "pelican" | "achilles" | "full";
  source: RunSource;
  achillesMode: AchillesMode;
  customPrompt?: string;
  controller: AbortController;
  startedAt: number;
}

export class PulseEngine {
  private store: PulseStore;
  private gateway: MagpieGateway;
  private renderer: FrameRenderer;
  private configDir: string;

  private queue: QueuedModelTask[] = [];
  private controllers = new Map<string, AbortController>();
  private taskStates = new Map<string, ModelTaskState>();
  private inFlightPromises = new Set<Promise<void>>();
  private runningWorkers = 0;

  private batchId: string | null = null;
  private batchKind: "pelican" | "achilles" | "full" | null = null;
  private batchSource: RunSource | null = null;
  private batchStartedAt: number | null = null;
  private batchTotal = 0;
  private batchCompleted = 0;
  private lastError: string | null = null;

  private catalogCache: { at: number; map: Map<string, CatalogModel> } | null = null;

  private scheduleHeartbeat: ReturnType<typeof setInterval> | null = null;
  private nextPelicanRunAt: number | null = null;
  private nextAchillesRunAt: number | null = null;
  private stopped = false;

  constructor(params: {
    store: PulseStore;
    gateway: MagpieGateway;
    renderer: FrameRenderer;
    configDir: string;
  }) {
    this.store = params.store;
    this.gateway = params.gateway;
    this.renderer = params.renderer;
    this.configDir = params.configDir;
    this.reschedule();
  }

  getState(): ActiveJobState {
    const tasksObj: Record<string, ModelTaskState> = {};
    const activeList: Array<{ modelId: string; step: string }> = [];
    for (const [id, st] of this.taskStates.entries()) {
      tasksObj[id] = { ...st };
      activeList.push({ modelId: id, step: st.step });
    }
    const running = this.taskStates.size > 0;
    const runningEntries = [...this.taskStates.values()].filter((t) => t.status === "running");
    const currentStep =
      runningEntries.length > 1
        ? `并发运行 ${runningEntries.length} 个模型`
        : runningEntries[0]?.step ?? activeList[0]?.step ?? null;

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
      error: this.lastError,
    };
  }

  getNextRuns(): { nextPelicanRunAt: number | null; nextAchillesRunAt: number | null } {
    return {
      nextPelicanRunAt: this.nextPelicanRunAt,
      nextAchillesRunAt: this.nextAchillesRunAt,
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
    const catchupGraceMs = 15_000;

    const computeNext = (
      enabled: boolean,
      rawIntervalMinutes: number,
      prevNext: number | null,
      prevInterval: number | null,
      lastScheduledAt: number | null,
      latestRunAt: number | null,
    ): { next: number | null; interval: number | null } => {
      if (!enabled) return { next: null, interval: null };
      const interval = Math.max(60, rawIntervalMinutes);
      const intervalMs = interval * 60_000;
      if (prevNext !== null && prevInterval === interval) {
        // Preserve persisted schedule across plugin reloads, unrelated settings saves, and Mac sleep.
        return { next: prevNext <= now ? now + catchupGraceMs : prevNext, interval };
      }
      const anchor = lastScheduledAt ?? latestRunAt;
      if (anchor !== null) {
        const candidate = anchor + intervalMs;
        return { next: candidate <= now ? now + catchupGraceMs : candidate, interval };
      }
      return { next: now + intervalMs, interval };
    };

    const pel = computeNext(
      settings.pelicanSchedule.enabled,
      settings.pelicanSchedule.intervalMinutes,
      prev.nextPelicanRunAt,
      prev.pelicanIntervalMinutes,
      prev.lastPelicanScheduledAt,
      latest.latestPelicanAt,
    );
    const ach = computeNext(
      settings.achillesSchedule.enabled,
      settings.achillesSchedule.intervalMinutes,
      prev.nextAchillesRunAt,
      prev.achillesIntervalMinutes,
      prev.lastAchillesScheduledAt,
      latest.latestAchillesAt,
    );

    this.nextPelicanRunAt = pel.next;
    this.nextAchillesRunAt = ach.next;
    this.store.saveScheduleState({
      pelicanIntervalMinutes: pel.interval,
      nextPelicanRunAt: pel.next,
      lastPelicanScheduledAt: prev.lastPelicanScheduledAt,
      achillesIntervalMinutes: ach.interval,
      nextAchillesRunAt: ach.next,
      lastAchillesScheduledAt: prev.lastAchillesScheduledAt,
    });

    if (this.nextPelicanRunAt !== null || this.nextAchillesRunAt !== null) {
      // Wall-clock heartbeat (15s) survives macOS sleep/wake where single long setTimeout drifts.
      this.scheduleHeartbeat = setInterval(() => this.tickSchedule(), 15_000);
    }
  }

  tickSchedule(now = Date.now()) {
    if (this.stopped) return;
    const settings = this.store.getSettings();
    const state = this.store.getScheduleState();
    let dirty = false;

    if (settings.pelicanSchedule.enabled && this.nextPelicanRunAt !== null && now >= this.nextPelicanRunAt) {
      const interval = Math.max(60, settings.pelicanSchedule.intervalMinutes);
      this.nextPelicanRunAt = now + interval * 60_000;
      state.pelicanIntervalMinutes = interval;
      state.lastPelicanScheduledAt = now;
      state.nextPelicanRunAt = this.nextPelicanRunAt;
      dirty = true;

      const targets = this.store
        .listMonitoredModels()
        .filter((m) => m.enabled && !this.taskStates.has(m.modelId))
        .map((m) => m.modelId);
      if (targets.length) {
        try {
          this.startJob({ kind: "pelican", modelIds: targets, source: "scheduled" });
        } catch {}
      }
    }

    if (settings.achillesSchedule.enabled && this.nextAchillesRunAt !== null && now >= this.nextAchillesRunAt) {
      const interval = Math.max(60, settings.achillesSchedule.intervalMinutes);
      this.nextAchillesRunAt = now + interval * 60_000;
      state.achillesIntervalMinutes = interval;
      state.lastAchillesScheduledAt = now;
      state.nextAchillesRunAt = this.nextAchillesRunAt;
      dirty = true;

      const targets = this.store
        .listMonitoredModels()
        .filter((m) => m.enabled && !this.taskStates.has(m.modelId))
        .map((m) => m.modelId);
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

  cancel(modelId?: string) {
    if (modelId) {
      this.queue = this.queue.filter((t) => t.modelId !== modelId);
      const ctrl = this.controllers.get(modelId);
      if (ctrl) ctrl.abort();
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

  startJob(params: {
    kind: "pelican" | "achilles" | "full";
    modelIds: string[];
    source: RunSource;
    achillesMode?: AchillesMode;
    customPrompt?: string;
  }): ActiveJobState {
    const uniqueIds = [...new Set(params.modelIds.map((m) => m.trim()).filter(Boolean))];
    if (!uniqueIds.length) {
      throw Object.assign(new Error("请至少选择一个待检测模型。"), { status: 400 });
    }

    // Filter out models that already have an active/queued task; allow all idle models to run in parallel!
    const idleIds = uniqueIds.filter((id) => !this.taskStates.has(id));
    if (!idleIds.length) {
      throw Object.assign(new Error("所选模型已在检测队列中，请稍候或先取消当前任务。"), { status: 409 });
    }

    const now = Date.now();
    const addedUnits = params.kind === "full" ? idleIds.length * 2 : idleIds.length;
    if (this.taskStates.size === 0) {
      this.batchId = `job_${now.toString(36)}_${randomBytes(3).toString("hex")}`;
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
      const controller = new AbortController();
      this.controllers.set(modelId, controller);
      this.taskStates.set(modelId, {
        modelId,
        kind: params.kind,
        status: "queued",
        step: "排队中",
        startedAt: now,
      });
      this.queue.push({
        modelId,
        kind: params.kind,
        source: params.source,
        achillesMode: params.achillesMode ?? "fast",
        customPrompt: params.customPrompt,
        controller,
        startedAt: now,
      });
    }

    this.pumpQueue();
    return this.getState();
  }

  private async getCatalogMap(): Promise<Map<string, CatalogModel>> {
    const now = Date.now();
    if (this.catalogCache && now - this.catalogCache.at < 30_000) {
      return this.catalogCache.map;
    }
    try {
      const catalog = await this.gateway.listModels();
      const map = new Map(catalog.map((c) => [c.id, c]));
      this.catalogCache = { at: now, map };
      return map;
    } catch {
      return this.catalogCache?.map ?? new Map();
    }
  }

  private updateTaskStep(modelId: string, step: string, status: "queued" | "running" = "running") {
    const prev = this.taskStates.get(modelId);
    if (!prev) return;
    this.taskStates.set(modelId, { ...prev, status, step });
  }

  private maybeResetBatchIfIdle() {
    if (this.taskStates.size === 0 && this.queue.length === 0 && this.runningWorkers === 0) {
      this.batchId = null;
      this.batchKind = null;
      this.batchSource = null;
      this.batchStartedAt = null;
      this.batchTotal = 0;
      this.batchCompleted = 0;
    }
  }

  private pumpQueue() {
    if (this.stopped) return;
    const settings = this.store.getSettings();
    const limit = Math.min(6, Math.max(1, settings.concurrency || 3));

    while (this.runningWorkers < limit && this.queue.length > 0) {
      const task = this.queue.shift()!;
      if (task.controller.signal.aborted) {
        this.taskStates.delete(task.modelId);
        this.controllers.delete(task.modelId);
        continue;
      }
      this.runningWorkers++;
      this.updateTaskStep(task.modelId, "准备中", "running");
      const p = this.runSingleModelTask(task)
        .catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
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

  private async runSingleModelTask(task: QueuedModelTask) {
    const { modelId, controller } = task;
    const signal = controller.signal;
    if (signal.aborted) return;

    const settings = this.store.getSettings();
    const catalogMap = await this.getCatalogMap();

    // Ensure non-lab model exists in monitored_models so dashboard shows results immediately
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
        enabled: true,
      });
    }

    const monitored = this.store.listMonitoredModels().find((m) => m.modelId === modelId);
    const claimedFamily =
      monitored?.claimedFamily ?? catalogMap.get(modelId)?.claimedFamily ?? inferClaimedFamily(modelId);
    const judgeCatalog = settings.judgeModel ? catalogMap.get(settings.judgeModel) : undefined;
    const judgeSupportsVision =
      judgeCatalog?.supportsVision ?? /gpt-4o|gpt-5|gpt-6|claude|gemini|vl/i.test(settings.judgeModel);

    let fatalUpstreamError: string | null = null;

    if (task.kind === "pelican" || task.kind === "full") {
      this.updateTaskStep(modelId, "生成鹈鹕动画");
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
        onStep: (step) => this.updateTaskStep(modelId, step),
      });

      if (signal.aborted) return;

      this.store.insertPelicanRun({
        ...result.record,
        artworkKind: result.artworkKind,
        artworkCode: result.artworkCode,
        collageDataUrl: result.collageDataUrl,
      });
      this.batchCompleted++;

      if (
        result.record.status === "failed" &&
        result.record.outputLength === 0 &&
        result.record.error &&
        !result.record.error.startsWith("裁判打分失败")
      ) {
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
              title: `⚠️ ModelPulse 自定义阈值告警 · ${row.displayName}`,
              body: `模型 ${modelId} 最新智分 ${row.latestScore}/100，低于该模型自定义阈值（${row.customMinScore}）。\n裁判摘要：${result.record.summary || "无"}`,
              event: {
                kind: "low_score",
                modelId,
                score: result.record.totalScore,
                threshold: row.customMinScore,
                source: "custom",
              },
            });
          } else if (
            row.baselineReady &&
            row.deltaPercentFromBaseline !== null &&
            row.deltaPercentFromBaseline <= -dropPctThreshold
          ) {
            await dispatchAlert({
              store: this.store,
              configDir: this.configDir,
              modelId,
              kind: "score_drop",
              title: `⚠️ ModelPulse 降智告警 · ${row.displayName}`,
              body: `模型 ${modelId} 最新智分 ${row.latestScore}/100，较自身历史基线（${row.baseline7d}）骤降 ${Math.abs(row.deltaPercentFromBaseline)}%（触发 -${dropPctThreshold}% 预警线）。\n裁判摘要：${result.record.summary || "无"}`,
              event: {
                kind: "score_drop",
                modelId,
                score: row.latestScore,
                baseline7d: row.baseline7d,
                delta: row.deltaFromBaseline,
                deltaPercent: row.deltaPercentFromBaseline,
              },
            });
          } else if (
            settings.alerts.enableGlobalMinScore &&
            result.record.totalScore < settings.alerts.minScoreThreshold
          ) {
            await dispatchAlert({
              store: this.store,
              configDir: this.configDir,
              modelId,
              kind: "low_score",
              title: `⚠️ ModelPulse 低分告警 · ${row.displayName}`,
              body: `模型 ${modelId} 最新智分 ${result.record.totalScore}/100，低于全局固定下限（${settings.alerts.minScoreThreshold}）。\n裁判摘要：${result.record.summary || "无"}`,
              event: {
                kind: "low_score",
                modelId,
                score: result.record.totalScore,
                threshold: settings.alerts.minScoreThreshold,
                source: "global",
              },
            });
          }
        }
      }
    }

    if (signal.aborted) return;

    if (task.kind === "achilles" || task.kind === "full") {
      const mode: AchillesMode = task.achillesMode ?? "fast";
      if (fatalUpstreamError) {
        this.store.insertAchillesRun({
          id: `ach_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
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
          error: `上游不可用已快速跳过血统探测：${fatalUpstreamError}`,
          createdAt: Date.now(),
        });
        this.batchCompleted++;
        return;
      }

      this.updateTaskStep(modelId, "血统验真中");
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
          this.updateTaskStep(modelId, `${phase === "deep" ? "深度" : "快速"}血统 (${done}/${total})`);
        },
      });
      if (signal.aborted) return;
      this.store.insertAchillesRun(ach);
      this.batchCompleted++;

      if (ach.verdict === "suspected_spoof" && settings.alerts.alertOnSpoof && task.source !== "lab") {
        const sampleEvidence = ach.evidence
          .filter((e) => e.failed && e.family === ach.topFamily)
          .slice(0, 3)
          .map((e) => `«${e.probe}» → ${String(e.reply ?? "").slice(0, 32)}`)
          .join("；");
        await dispatchAlert({
          store: this.store,
          configDir: this.configDir,
          modelId,
          kind: "suspected_spoof",
          title: `🚨 ModelPulse 疑似套壳告警 · ${modelId}`,
          body: `宣称家族：${ach.claimedFamily || "未知"}，实测命中 ${ach.topFamily}（${ach.topTargetLabel}）${ach.topFailures}/${ach.topTotal} 个 Achilles Token。\n证据：${sampleEvidence}`,
          event: {
            kind: "suspected_spoof",
            modelId,
            claimedFamily: ach.claimedFamily,
            suspectedFamily: ach.topFamily,
            failures: ach.topFailures,
            total: ach.topTotal,
          },
        });
      }
    }
  }
}
