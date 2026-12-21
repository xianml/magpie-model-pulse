import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AlertLogEntry, NotifyChannelConfig } from "../shared/types.ts";
import type { PulseStore } from "./db.ts";

const TIMEOUT_MS = 10_000;

export interface NotifyMessage {
  title: string;
  body: string;
  ok?: boolean;
  tag?: string;
  event?: Record<string, unknown>;
}

export interface ChannelSendResult {
  type: string;
  ok: boolean;
  status?: number;
  error?: string;
}

const trimSlash = (s: string) => String(s).replace(/\/+$/, "");

async function postJsonOrForm(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  form = false,
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const res = await fetcher(url, {
    method: "POST",
    headers: {
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
      ...headers,
    },
    body: form
      ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v ?? "")])).toString()
      : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let data: Record<string, unknown> | undefined;
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {}
  const code = data?.code ?? data?.errcode ?? data?.StatusCode;
  const okBody = data?.ok !== false && (code == null || code === 0 || code === 200);
  if (res.ok && okBody) return { ok: true, status: res.status };
  const errMsg = String(
    data?.msg ?? data?.errmsg ?? data?.description ?? data?.errorDescription ?? data?.message ?? res.statusText ?? "",
  ).slice(0, 200);
  return { ok: false, status: res.status, error: errMsg || `HTTP ${res.status}` };
}

const REQUIRED_FIELDS: Record<NotifyChannelConfig["type"], Array<keyof NotifyChannelConfig>> = {
  ntfy: ["topic"],
  bark: ["key"],
  gotify: ["server", "token"],
  serverchan: ["key"],
  feishu: ["webhook"],
  dingtalk: ["webhook"],
  wecom: ["webhook"],
  telegram: ["token", "chatId"],
  webhook: ["url"],
};

export function isUsableChannel(c: NotifyChannelConfig | null | undefined): c is NotifyChannelConfig {
  if (!c || typeof c !== "object" || c.off) return false;
  const req = REQUIRED_FIELDS[c.type];
  if (!req) return false;
  return req.every((k) => c[k] != null && String(c[k]).trim() !== "");
}

export async function sendChannelNotification(
  c: NotifyChannelConfig,
  m: NotifyMessage,
  fetcher: typeof fetch = fetch,
): Promise<ChannelSendResult> {
  const channelType = c?.type || "unknown";
  if (!isUsableChannel(c)) {
    return { type: channelType, ok: false, error: "channel not configured" };
  }
  try {
    let res: { ok: boolean; status?: number; error?: string };
    switch (c.type) {
      case "ntfy":
        res = await postJsonOrForm(
          trimSlash(c.server ?? "https://ntfy.sh"),
          {
            topic: c.topic,
            title: m.title,
            message: m.body,
            priority: c.priority ?? (m.ok ? 3 : 4),
            tags: [m.tag ?? (m.ok ? "white_check_mark" : "warning")],
          },
          c.token ? { authorization: `Bearer ${c.token}` } : {},
          false,
          fetcher,
        );
        break;
      case "bark":
        res = await postJsonOrForm(
          `${trimSlash(c.server ?? "https://api.day.app")}/push`,
          {
            device_key: c.key,
            title: m.title,
            body: m.body,
            group: c.group ?? "ModelPulse",
            ...(c.sound ? { sound: c.sound } : {}),
          },
          {},
          false,
          fetcher,
        );
        break;
      case "gotify":
        res = await postJsonOrForm(
          `${trimSlash(c.server!)}/message`,
          {
            title: m.title,
            message: m.body,
            ...(c.priority != null ? { priority: c.priority } : {}),
          },
          { "X-Gotify-Key": String(c.token) },
          false,
          fetcher,
        );
        break;
      case "serverchan": {
        const key = String(c.key ?? "");
        const v3 = key.match(/^sctp(\d+)t/i);
        const url = v3
          ? `https://${v3[1]}.push.ft07.com/send/${key}.send`
          : `https://sctapi.ftqq.com/${key}.send`;
        res = await postJsonOrForm(url, { title: m.title, desp: m.body }, {}, true, fetcher);
        break;
      }
      case "feishu": {
        const body: Record<string, unknown> = {
          msg_type: "text",
          content: { text: `${m.title}\n${m.body}` },
        };
        if (c.secret) {
          const timestamp = String(Math.floor(Date.now() / 1000));
          body.timestamp = timestamp;
          body.sign = createHmac("sha256", `${timestamp}\n${c.secret}`).update("").digest("base64");
        }
        res = await postJsonOrForm(c.webhook!, body, {}, false, fetcher);
        break;
      }
      case "dingtalk": {
        let url = c.webhook!;
        if (c.secret) {
          const timestamp = String(Date.now());
          const sign = createHmac("sha256", c.secret).update(`${timestamp}\n${c.secret}`).digest("base64");
          url += `${url.includes("?") ? "&" : "?"}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
        }
        res = await postJsonOrForm(
          url,
          { msgtype: "text", text: { content: `${m.title}\n${m.body}` } },
          {},
          false,
          fetcher,
        );
        break;
      }
      case "wecom":
        res = await postJsonOrForm(
          c.webhook!,
          { msgtype: "text", text: { content: `${m.title}\n${m.body}` } },
          {},
          false,
          fetcher,
        );
        break;
      case "telegram":
        res = await postJsonOrForm(
          `${trimSlash(c.server ?? "https://api.telegram.org")}/bot${c.token}/sendMessage`,
          {
            chat_id: c.chatId,
            text: `${m.title}\n${m.body}`,
            disable_web_page_preview: true,
          },
          {},
          false,
          fetcher,
        );
        break;
      case "webhook":
        res = await postJsonOrForm(
          c.url!,
          { title: m.title, body: m.body, event: m.event ?? {} },
          c.headers ?? {},
          false,
          fetcher,
        );
        break;
      default:
        res = { ok: false, error: "unsupported channel type" };
    }
    return { type: c.type, ...res };
  } catch (err) {
    return {
      type: c.type,
      ok: false,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    };
  }
}

/**
 * Reads channels configured in @magpie-community/gateway-notify from Magpie's plugins.json
 * so users who already configured Feishu/DingTalk/WeCom/Telegram/ntfy/Webhook do not have to re-enter them.
 */
export async function readGatewayNotifyChannels(configDir: string): Promise<NotifyChannelConfig[]> {
  try {
    const raw = await readFile(join(configDir, "plugins.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      plugins?: Array<{
        spec?: string;
        options?: { channels?: NotifyChannelConfig[] };
      }>;
    };
    const notifyPlugin = (parsed.plugins ?? []).find((p) => {
      const spec = String(p.spec ?? "").toLowerCase();
      return spec.includes("gateway-notify") || /(?:^|\/)notify(?:@|$)/.test(spec);
    });
    const channels = notifyPlugin?.options?.channels;
    if (!Array.isArray(channels)) return [];
    return channels.filter((c) => isUsableChannel(c));
  } catch {
    return [];
  }
}

export async function dispatchAlert(params: {
  store: PulseStore;
  configDir: string;
  modelId: string;
  kind: AlertLogEntry["kind"];
  title: string;
  body: string;
  event?: Record<string, unknown>;
  fetcher?: typeof fetch;
}): Promise<AlertLogEntry | null> {
  const settings = params.store.getSettings();
  if (!settings.alerts.enabled) return null;

  const lastAt = params.store.lastAlertAt(params.modelId, params.kind);
  const cooldownMs = settings.alerts.cooldownMinutes * 60_000;
  if (lastAt !== null && Date.now() - lastAt < cooldownMs) {
    return null;
  }

  const channels: NotifyChannelConfig[] = [...settings.alerts.channels.filter(isUsableChannel)];
  if (settings.alerts.reuseGatewayNotify) {
    const reused = await readGatewayNotifyChannels(params.configDir);
    for (const ch of reused) channels.push(ch);
  }

  const results = await Promise.all(
    channels.map((ch) =>
      sendChannelNotification(
        ch,
        { title: params.title, body: params.body, ok: false, event: params.event },
        params.fetcher,
      ),
    ),
  );

  const entry: AlertLogEntry = {
    id: `alr_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
    modelId: params.modelId,
    kind: params.kind,
    title: params.title,
    body: params.body,
    delivered: results.some((r) => r.ok),
    channelResults: results.map((r) => ({ type: r.type, ok: r.ok, ...(r.error ? { error: r.error } : {}) })),
    createdAt: Date.now(),
  };
  params.store.insertAlertLog(entry);
  return entry;
}
