import type {
  AchillesMode,
  AchillesRunRecord,
  ActiveJobState,
  AlertLogEntry,
  CatalogModel,
  CommunityBaselinePoint,
  LatestArtworkPreview,
  ModelHealthRow,
  PelicanRunDetail,
  PelicanRunRecord,
  PulseSettings,
  SystemCapabilities,
} from "../shared/types.ts";

function getToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pulse-token"]');
  return meta?.content?.trim() || "";
}

async function request<T>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> {
  const token = getToken();
  const res = await fetch(`./api/${path}`, {
    method: opts?.method || "GET",
    headers: {
      "x-pulse-token": token,
      ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

export interface OverviewResponse {
  dashboard: ModelHealthRow[];
  settings: PulseSettings;
  job: ActiveJobState;
  alerts: AlertLogEntry[];
  capabilities: SystemCapabilities;
}

export const api = {
  overview: () => request<OverviewResponse>("overview"),
  state: () => request<ActiveJobState>("state"),
  catalog: () => request<{ models: CatalogModel[] }>("catalog"),
  addMonitored: (models: Array<Partial<CatalogModel> & { modelId: string; displayName?: string }>) =>
    request<{ dashboard: ModelHealthRow[] }>("monitored", { method: "POST", body: { models } }),
  removeMonitored: (modelId: string) =>
    request<{ dashboard: ModelHealthRow[] }>(`monitored?modelId=${encodeURIComponent(modelId)}`, {
      method: "DELETE",
    }),
  setModelThreshold: (modelId: string, customMinScore: number | null) =>
    request<{ dashboard: ModelHealthRow[] }>("monitored/threshold", {
      method: "POST",
      body: { modelId, customMinScore },
    }),
  modelHistory: (modelId: string) =>
    request<{
      pelicanRuns: PelicanRunRecord[];
      achillesRuns: AchillesRunRecord[];
      communityBaseline: CommunityBaselinePoint[];
    }>(`model/history?modelId=${encodeURIComponent(modelId)}`),
  pelicanDetail: (id: string) => request<PelicanRunDetail>(`pelican/detail?id=${encodeURIComponent(id)}`),
  previews: () => request<{ previews: Record<string, LatestArtworkPreview> }>("previews"),
  runPelican: (modelIds: string[], opts?: { customPrompt?: string; source?: "manual" | "lab" }) =>
    request<ActiveJobState>("run/pelican", {
      method: "POST",
      body: { modelIds, customPrompt: opts?.customPrompt, source: opts?.source },
    }),
  runAchilles: (modelIds: string[], mode: AchillesMode = "fast", source: "manual" | "lab" = "manual") =>
    request<ActiveJobState>("run/achilles", {
      method: "POST",
      body: { modelIds, mode, source },
    }),
  runFull: (modelIds: string[], achillesMode: AchillesMode = "fast") =>
    request<ActiveJobState>("run/full", {
      method: "POST",
      body: { modelIds, achillesMode },
    }),
  cancel: (modelId?: string) =>
    request<ActiveJobState>("cancel", { method: "POST", body: modelId ? { modelId } : {} }),
  saveSettings: (settings: PulseSettings) =>
    request<{ settings: PulseSettings; nextPelicanRunAt: number | null; nextAchillesRunAt: number | null }>("settings", {
      method: "POST",
      body: settings,
    }),
  testAlerts: () =>
    request<{ results: Array<{ type: string; ok: boolean; error?: string }> }>("alerts/test", {
      method: "POST",
      body: {},
    }),
};
