export type ChannelClass = "official_api" | "official_sub" | "third_party_relay" | "local" | "unknown";

export interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  supportsVision: boolean;
  reasoning: boolean;
  contextLength: number | null;
  channelClass: ChannelClass;
  claimedFamily: string | null;
}

export interface MonitoredModel {
  modelId: string;
  displayName: string;
  provider: string;
  channelClass: ChannelClass;
  claimedFamily: string | null;
  customMinScore: number | null;
  enabled: boolean;
  createdAt: number;
}

export interface PelicanSubScores {
  staticGate: number; // 0..10 (D1)
  spatial: number; // 0..20 (D2: Blind Spatial Projection)
  alignment: number; // 0..20 (D3: Compositional OOD Alignment)
  geometry: number; // 0..20 (D4: Global Coordinate Constraints / Zero-Drift)
  kinematics: number; // 0..30 (D5: Rigid-Body Kinematics / Pivot & Sync)
}

export type JudgeMode = "vision" | "code" | "static_only";
export type RunSource = "manual" | "scheduled" | "lab";

export interface PelicanRunRecord {
  id: string;
  modelId: string;
  source: RunSource;
  status: "completed" | "failed" | "timeout" | "no_artwork";
  totalScore: number | null;
  subScores: PelicanSubScores | null;
  judgeMode: JudgeMode | null;
  judgeModel: string | null;
  rubricVersion: string;
  benchmarkId: string;
  summary: string | null;
  defects: string[];
  latencyMs: number;
  outputLength: number;
  actualRoute: string | null;
  error: string | null;
  hasArtwork: boolean;
  hasCollage: boolean;
  createdAt: number;
}

export interface PelicanRunDetail extends PelicanRunRecord {
  artworkKind: "svg" | "html" | null;
  artworkCode: string | null;
  collageDataUrl: string | null;
}

export type AchillesMode = "fast" | "deep";
export type AchillesVerdict = "verified" | "closed_clean" | "suspected_spoof" | "inconclusive" | "error";

export interface AchillesEvidenceItem {
  targetId: string;
  targetLabel: string;
  family: string;
  probe: string;
  reply: string | null;
  failed: boolean;
  error?: string;
}

export interface AchillesTargetScore {
  targetId: string;
  targetLabel: string;
  family: string;
  failures: number;
  tested: number;
}

export interface AchillesRunRecord {
  id: string;
  modelId: string;
  source: RunSource;
  mode: AchillesMode;
  claimedFamily: string | null;
  verdict: AchillesVerdict;
  topFamily: string | null;
  topTargetLabel: string | null;
  topFailures: number;
  topTotal: number;
  totalProbes: number;
  actualRoute: string | null;
  latencyMs: number;
  targetScores: AchillesTargetScore[];
  evidence: AchillesEvidenceItem[];
  error: string | null;
  createdAt: number;
}

export type ProductionStatus = "healthy" | "degraded" | "spoof" | "warning" | "untested";

export interface SparkPoint {
  id: string;
  score: number | null;
  subScores?: PelicanSubScores | null;
  createdAt: number;
  judgeModel: string | null;
  judgeMode: JudgeMode | null;
  status: PelicanRunRecord["status"];
  hasArtwork: boolean;
  summary?: string | null;
}

export interface ModelHealthRow {
  modelId: string;
  displayName: string;
  provider: string;
  channelClass: ChannelClass;
  claimedFamily: string | null;
  enabled: boolean;
  latestScore: number | null;
  latestSubScores: PelicanSubScores | null;
  baselineSubScores: PelicanSubScores | null;
  latestSummary: string | null;
  latestDefects: string[];
  latestLatencyMs: number | null;
  baseline7d: number | null;
  baselineP25: number | null;
  baselineP75: number | null;
  deltaFromBaseline: number | null;
  deltaPercentFromBaseline: number | null;
  sampleCount7d: number;
  baselinePriorCount: number;
  baselineMinSamples: number;
  baselineReady: boolean;
  customMinScore: number | null;
  effectiveWarningThreshold: number | null;
  warningThresholdSource: "adaptive" | "custom" | "global" | null;
  latestJudgeMode: JudgeMode | null;
  latestJudgeModel: string | null;
  latestPelicanAt: number | null;
  latestPelicanId: string | null;
  latestVerdict: AchillesVerdict | null;
  suspectedFamily: string | null;
  latestAchillesAt: number | null;
  latestAchillesId: string | null;
  latestAchillesMode: AchillesMode | null;
  latestAchillesTargets: AchillesTargetScore[];
  productionStatus: ProductionStatus;
  productionReason: string;
  sparkline: SparkPoint[];
}

export interface NotifyChannelConfig {
  type: "ntfy" | "bark" | "gotify" | "serverchan" | "feishu" | "dingtalk" | "wecom" | "telegram" | "webhook";
  off?: boolean;
  label?: string;
  topic?: string;
  server?: string;
  token?: string;
  key?: string;
  group?: string;
  sound?: string;
  priority?: number;
  webhook?: string;
  secret?: string;
  chatId?: string | number;
  url?: string;
  headers?: Record<string, string>;
}

export type ReasoningEffortOption = "default" | "none" | "low" | "medium" | "high";

export interface PulseSettings {
  judgeModel: string;
  judgeMode: "auto" | "vision" | "code";
  pelicanReasoningEffort: ReasoningEffortOption;
  achillesReasoningEffort: "none" | "low" | "default";
  concurrency: number;
  timeoutMs: number;
  pelicanSchedule: {
    enabled: boolean;
    intervalMinutes: number;
  };
  achillesSchedule: {
    enabled: boolean;
    intervalMinutes: number;
    autoEscalateDeep: boolean;
  };
  alerts: {
    enabled: boolean;
    dropPercentThreshold: number; // e.g. 15 => alert when score drops >= 15% below model's own rolling baseline
    baselineMinSamples: number; // minimum prior scored runs before adaptive drop alert activates (default 3)
    enableGlobalMinScore: boolean; // opt-in fixed global score floor (default false)
    minScoreThreshold: number; // used only when enableGlobalMinScore is true
    dropDeltaThreshold?: number; // legacy field kept optional for backward-compatible settings migration
    alertOnSpoof: boolean;
    cooldownMinutes: number;
    reuseGatewayNotify: boolean;
    channels: NotifyChannelConfig[];
  };
  maxArtworkStorageMb: number;
  communityIndex: {
    mode: "offline" | "readonly" | "contribute";
    endpointUrl: string;
  };
}

export interface AlertLogEntry {
  id: string;
  modelId: string;
  kind: "score_drop" | "low_score" | "suspected_spoof";
  title: string;
  body: string;
  delivered: boolean;
  channelResults: { type: string; ok: boolean; error?: string }[];
  createdAt: number;
}

export interface ModelTaskState {
  modelId: string;
  kind: "pelican" | "achilles" | "full";
  status: "queued" | "running";
  step: string;
  startedAt: number;
}

export interface LatestArtworkPreview {
  runId: string;
  kind: "svg" | "html";
  code: string;
}

export interface ActiveJobState {
  id: string | null;
  kind: "pelican" | "achilles" | "full" | null;
  source: RunSource | null;
  running: boolean;
  startedAt: number | null;
  total: number;
  completed: number;
  currentModel: string | null;
  currentStep: string | null;
  activeTasks?: Array<{ modelId: string; step: string }>;
  tasks: Record<string, ModelTaskState>;
  error: string | null;
}

export interface SystemCapabilities {
  chromeAvailable: boolean;
  chromePath: string | null;
  gatewayNotifyDetected: boolean;
  gatewayNotifyChannelCount: number;
  storageBytes: number;
  nextPelicanRunAt: number | null;
  nextAchillesRunAt: number | null;
}

export interface CommunityBaselinePoint {
  bucketStart: number;
  p25: number;
  p50: number;
  p75: number;
  sampleCount: number;
}
