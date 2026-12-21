import type { AchillesVerdict, ChannelClass, ProductionStatus } from "../shared/types.ts";

const SERIES_PALETTE = [
  "#2563EB", // Cobalt
  "#10B981", // Emerald
  "#8B5CF6", // Violet
  "#F59E0B", // Amber
  "#E11D48", // Rose
  "#0891B2", // Cyan
  "#4F46E5", // Indigo
  "#0D9488", // Teal
];

export function seriesColor(index: number): string {
  return SERIES_PALETTE[Math.abs(index) % SERIES_PALETTE.length];
}

export function buildPreviewSrcDoc(kind: "svg" | "html", code: string): string {
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
  const centerStyle = `<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;display:flex;align-items:center;justify-content:center}body>svg{width:100%!important;height:100%!important;max-width:100%!important;max-height:100%!important;display:block;border-radius:7px}</style>`;
  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8">${csp}${centerStyle}</head><body>${code}</body></html>`;
  }
  const htmlInject = `${csp}<style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;display:flex;align-items:center;justify-content:center;overflow:hidden}svg,canvas{max-width:100%!important;max-height:100%!important;border-radius:7px}</style>`;
  if (/<head[^>]*>/i.test(code)) {
    return code.replace(/<head[^>]*>/i, (m) => `${m}${htmlInject}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${htmlInject}</head><body>${code}</body></html>`;
}

export function formatTime(ts: number | null | undefined): string {
  if (!ts) return "-";
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function formatRelative(ts: number | null | undefined): string {
  if (!ts) return "未检测";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function formatChannelClass(c: ChannelClass): string {
  switch (c) {
    case "official_api":
      return "官方 API";
    case "official_sub":
      return "官方订阅";
    case "third_party_relay":
      return "第三方渠道";
    case "local":
      return "本地模型";
    default:
      return "路由组";
  }
}

export function statusMeta(status: ProductionStatus): { label: string; tone: string } {
  switch (status) {
    case "healthy":
      return { label: "生产健康", tone: "ok" };
    case "degraded":
      return { label: "降智预警", tone: "danger" };
    case "spoof":
      return { label: "疑似套壳", tone: "danger" };
    case "warning":
      return { label: "波动观察", tone: "warn" };
    default:
      return { label: "待体检", tone: "muted" };
  }
}

export function verdictMeta(verdict: AchillesVerdict | null, family?: string | null): { label: string; shortLabel: string; tone: string } {
  switch (verdict) {
    case "verified":
      return { label: `血统吻合 (${family || "已确认"})`, shortLabel: `吻合 ${family || ""}`.trim(), tone: "ok" };
    case "closed_clean":
      return { label: "闭源 · 未见套壳", shortLabel: "未见套壳", tone: "ok" };
    case "suspected_spoof":
      return { label: `疑似套壳 (${family || "异常"})`, shortLabel: `疑似 ${family || "套壳"}`, tone: "danger" };
    case "inconclusive":
      return { label: "结果待复核", shortLabel: "待复核", tone: "warn" };
    case "error":
      return { label: "探测失败", shortLabel: "失败", tone: "muted" };
    default:
      return { label: "尚未验真", shortLabel: "未验真", tone: "muted" };
  }
}

export function scoreColor(score: number | null): string {
  if (score === null) return "var(--muted)";
  if (score >= 80) return "var(--ok)";
  if (score >= 60) return "var(--warn)";
  return "var(--danger)";
}
