import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CatalogModel, ChannelClass } from "../shared/types.ts";

export const PULSE_USER_AGENT = "magpie-model-pulse/0.1.2";

export interface GatewayMessagePart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string; detail?: "low" | "high" | "auto" };
}

export interface GatewayMessage {
  role: "system" | "user" | "assistant";
  content: string | GatewayMessagePart[];
}

export interface ChatCompletionResult {
  text: string;
  actualRoute: string | null;
  finishReason: string | null;
  latencyMs: number;
}

export interface StreamProgress {
  reasoningChars: number;
  contentChars: number;
}

export interface MagpieGateway {
  listModels(): Promise<CatalogModel[]>;
  chatCompletion(params: {
    model: string;
    messages: GatewayMessage[];
    temperature?: number;
    maxTokens?: number;
    reasoningEffort?: "none" | "low" | "medium" | "high";
    stream?: boolean;
    timeoutMs?: number;
    maxReasoningChars?: number;
    signal?: AbortSignal;
    onProgress?: (stats: StreamProgress) => void;
  }): Promise<ChatCompletionResult>;
}

export function resolveConfigDir(env = process.env): string {
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "magpie");
  return join(homedir(), ".config", "magpie");
}

export function inferClaimedFamily(modelId: string, displayName = ""): string | null {
  const s = `${modelId} ${displayName}`.toLowerCase();
  if (/\bclaude\b|anthropic/.test(s)) return "Claude";
  if (/\bgpt\b|\bo1\b|\bo3\b|\bo4\b|chatgpt|codex/.test(s)) return "GPT";
  if (/\bgemini\b|\bgemma\b/.test(s)) return "Gemini";
  if (/\bqwen\b|qwq/.test(s)) return "Qwen";
  if (/\bdeepseek\b/.test(s)) return "DeepSeek";
  if (/\bkimi\b|moonshot/.test(s)) return "Kimi";
  if (/\bllama\b/.test(s)) return "Llama";
  if (/\bmistral\b|\bmixtral\b|\bcodestral\b|\bdevstral\b/.test(s)) return "Mistral";
  if (/\bsmollm\b/.test(s)) return "SmolLM";
  if (/\bhyperclova\b|\bhcx\b/.test(s)) return "HyperCLOVA X";
  if (/\bkanana\b/.test(s)) return "Kanana";
  if (/\bsolar\b/.test(s)) return "Solar";
  if (/\braon\b/.test(s)) return "Raon";
  return null;
}

const OFFICIAL_API_PROVIDERS = new Set([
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
  "vertex",
]);

const OFFICIAL_SUB_PROVIDERS = new Set([
  "claude",
  "codex",
  "copilot",
  "antigravity",
  "grok",
  "code-assist",
  "gemini-cli",
  "kimi-code",
]);

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "lm-studio", "vllm", "llamacpp"]);

export function inferChannelClass(provider: string, modelId: string): ChannelClass {
  const p = provider.toLowerCase();
  if (LOCAL_PROVIDERS.has(p)) return "local";
  if (OFFICIAL_SUB_PROVIDERS.has(p)) return "official_sub";
  if (OFFICIAL_API_PROVIDERS.has(p)) return "official_api";
  if (modelId.startsWith("auto/") || modelId.startsWith("group/")) return "unknown";
  if (p) return "third_party_relay";
  return "unknown";
}

function loopbackRequest(
  urlStr: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxReasoningChars?: number;
    signal?: AbortSignal;
    stream?: boolean;
    onProgress?: (stats: StreamProgress) => void;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; timedOut?: boolean }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    let settled = false;
    let sseBuffer = "";
    let reasoningChars = 0;
    let contentChars = 0;
    let lastProgressAt = 0;
    let sawDone = false;
    const chunks: Buffer[] = [];
    let total = 0;
    let resStatus = 0;
    let resHeaders: http.IncomingHttpHeaders = {};

    const finish = (err?: Error, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else {
        resolve({
          status: resStatus,
          headers: resHeaders,
          body: Buffer.concat(chunks).toString("utf8"),
          timedOut,
        });
      }
    };

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method || "GET",
        headers: options.headers,
        agent: false, // bypass any HTTP_PROXY / HTTPS_PROXY for 127.0.0.1
      },
      (res) => {
        resStatus = res.statusCode ?? 0;
        resHeaders = res.headers;
        const maxBytes = 8 * 1024 * 1024;
        const isSse =
          options.stream &&
          String(res.headers["content-type"] || "")
            .toLowerCase()
            .includes("text/event-stream");

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= maxBytes) chunks.push(chunk);
          if (isSse) {
            sseBuffer += chunk.toString("utf8");
            const lines = sseBuffer.split(/\r?\n/);
            sseBuffer = lines.pop() ?? "";
            for (const line of lines) {
              const t = line.trim();
              if (!t.startsWith("data:")) continue;
              const payload = t.slice(5).trim();
              if (payload === "[DONE]") {
                sawDone = true;
                req.destroy();
                finish();
                return;
              }
              try {
                const evt = JSON.parse(payload) as {
                  choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
                };
                const delta = evt.choices?.[0]?.delta;
                if (typeof delta?.content === "string") contentChars += delta.content.length;
                if (typeof delta?.reasoning_content === "string") reasoningChars += delta.reasoning_content.length;
                else if (typeof delta?.reasoning === "string") reasoningChars += delta.reasoning.length;
              } catch {}
            }
            if (
              options.maxReasoningChars &&
              contentChars === 0 &&
              reasoningChars >= options.maxReasoningChars
            ) {
              req.destroy();
              const err = Object.assign(
                new Error(`模型持续思考超过 ${reasoningChars} 字仍未输出正文`),
                { code: "RUNAWAY_THINKING", reasoningChars, contentChars },
              );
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
          if (sawDone) finish();
          else finish(err);
        });
      },
    );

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
      // If we already streamed substantial content before timeout, allow caller to inspect/salvage
      if (options.stream && contentChars > 200) {
        finish(undefined, true);
      } else {
        const extra =
          reasoningChars > 0
            ? `（已持续思考 ${reasoningChars} 字、正文 ${contentChars} 字仍未完成，可在设置中调大超时上限）`
            : "";
        const err = Object.assign(
          new Error(`Request timed out after ${options.timeoutMs ?? 120_000}ms${extra}`),
          reasoningChars > 0 && contentChars === 0
            ? { code: "RUNAWAY_THINKING", reasoningChars, contentChars }
            : {},
        );
        finish(err);
      }
    }, options.timeoutMs ?? 120_000);

    req.on("error", (err) => {
      if (sawDone) finish();
      else finish(err);
    });

    if (options.body) req.write(options.body);
    req.end();
  });
}

function parseSseOrJsonCompletion(raw: string): { text: string; finishReason: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", finishReason: null };

  // Non-streaming JSON response
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as {
      choices?: Array<{
        message?: { content?: string | Array<{ type?: string; text?: string }> };
        finish_reason?: string;
      }>;
      error?: { message?: string };
    };
    if (parsed.error?.message) throw new Error(parsed.error.message);
    const choice = parsed.choices?.[0];
    const content = choice?.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((p) => (p.type === "text" ? p.text ?? "" : "")).join("")
          : "";
    return { text, finishReason: choice?.finish_reason ?? null };
  }

  // SSE stream response
  let text = "";
  let finishReason: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith("data:")) continue;
    const payload = trimmedLine.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const evt = JSON.parse(payload) as {
        choices?: Array<{
          delta?: { content?: string };
          message?: { content?: string };
          finish_reason?: string | null;
        }>;
        error?: { message?: string };
      };
      if (evt.error?.message) throw new Error(evt.error.message);
      const choice = evt.choices?.[0];
      if (typeof choice?.delta?.content === "string") text += choice.delta.content;
      else if (typeof choice?.message?.content === "string" && !text) text += choice.message.content;
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    } catch (err) {
      if (err instanceof Error && !err.message.includes("JSON")) throw err;
    }
  }
  return { text, finishReason };
}

type ReasoningParamStyle = "nested" | "effort" | "omit";

function defaultReasoningStyle(model: string, effort: "none" | "low" | "medium" | "high"): ReasoningParamStyle {
  if (effort !== "none") return "effort";
  // Google Gemini / Gemma REST upstreams strictly reject unknown top-level "reasoning" field
  // (HTTP 400: Unknown name "reasoning": Cannot find field), while accepting reasoning_effort.
  if (/^(google|gemini|vertex|gemini-cli|code-assist)\//i.test(model) || /\bgemma\b|\bgemini\b/i.test(model)) {
    return "effort";
  }
  return "nested";
}

function isUnsupportedReasoningParamError(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const lower = body.toLowerCase();
  return (
    lower.includes("reasoning") &&
    (lower.includes("unknown name") ||
      lower.includes("cannot find field") ||
      lower.includes("unrecognized") ||
      lower.includes("unsupported") ||
      lower.includes("invalid_argument") ||
      lower.includes("invalid argument") ||
      lower.includes("extra inputs") ||
      lower.includes("additional properties") ||
      lower.includes("unexpected field"))
  );
}

export function createMagpieGateway(opts?: {
  configDir?: string;
  gatewayUrl?: string;
  gatewayKeyName?: string;
  env?: NodeJS.ProcessEnv;
}): MagpieGateway {
  const env = opts?.env ?? process.env;
  const configDir = opts?.configDir ?? resolveConfigDir(env);
  const gatewayKeyName = opts?.gatewayKeyName ?? env.MAGPIE_GATEWAY_KEY_NAME ?? "";
  const reasoningStyleCache = new Map<string, ReasoningParamStyle>();

  async function resolveGatewayBase(): Promise<string> {
    if (opts?.gatewayUrl) return opts.gatewayUrl.replace(/\/+$/, "");
    if (env.MAGPIE_ADDR) {
      const addr = env.MAGPIE_ADDR.trim();
      return /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, "") : `http://${addr.replace(/\/+$/, "")}`;
    }
    try {
      const raw = await readFile(join(configDir, "gateway.json"), "utf8");
      const parsed = JSON.parse(raw) as { listen?: string; port?: number };
      if (parsed.port && Number.isInteger(parsed.port)) return `http://127.0.0.1:${parsed.port}`;
      if (parsed.listen) {
        const normalized = parsed.listen.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^:/, "127.0.0.1:");
        return `http://${normalized}`;
      }
    } catch {}
    return "http://127.0.0.1:3425";
  }

  async function resolveGatewayKey(): Promise<string> {
    const direct = env.MAGPIE_API_KEY || env.MAGPIE_GATEWAY_KEY || env.MAGPIE_KEY;
    if (direct) return direct.trim();
    try {
      const raw = await readFile(join(configDir, "caller-keys.json"), "utf8");
      const entries = JSON.parse(raw) as Array<{ name?: string; secret?: string; key?: string; disabled?: boolean }>;
      if (!Array.isArray(entries)) return "";
      const active = entries.filter((e) => !e.disabled && (e.secret || e.key));
      if (gatewayKeyName.trim()) {
        const matches = active.filter((e) => e.name === gatewayKeyName.trim());
        if (matches.length !== 1) {
          throw new Error(`指定的 Magpie 调用密钥名「${gatewayKeyName}」不存在、未启用或不唯一`);
        }
        return String(matches[0].secret || matches[0].key || "").trim();
      }
      if (active.length > 0) return String(active[0].secret || active[0].key || "").trim();
    } catch (err) {
      if (gatewayKeyName.trim()) throw err;
    }
    return "";
  }

  return {
    async listModels(): Promise<CatalogModel[]> {
      const base = await resolveGatewayBase();
      const key = await resolveGatewayKey();
      const headers: Record<string, string> = {
        accept: "application/json",
        "user-agent": PULSE_USER_AGENT,
      };
      if (key) headers.authorization = `Bearer ${key}`;

      const res = await loopbackRequest(`${base}/v1/models`, { headers, timeoutMs: 15_000 });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`无法读取 Magpie 模型目录（HTTP ${res.status}）`);
      }
      const json = JSON.parse(res.body) as {
        data?: Array<{
          id?: string;
          display_name?: string;
          owned_by?: string;
          modalities?: { input?: string[] };
          reasoning?: boolean;
          context_length?: number;
          context_window?: number;
        }>;
      };
      const seen = new Set<string>();
      const out: CatalogModel[] = [];
      for (const item of json.data ?? []) {
        const id = String(item.id ?? "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const provider = String(item.owned_by ?? id.split("/")[0] ?? "unknown").trim();
        const name = String(item.display_name ?? id).trim();
        const inputs = item.modalities?.input ?? [];
        const supportsVision =
          inputs.includes("image") ||
          /gpt-4o|gpt-5|claude-(3|4|5|sonnet|opus|haiku|fable)|gemini|qwen.*vl|kimi-k2\.5|kimi-k3/i.test(id);
        out.push({
          id,
          name,
          provider,
          supportsVision,
          reasoning: Boolean(item.reasoning),
          contextLength: item.context_length ?? item.context_window ?? null,
          channelClass: inferChannelClass(provider, id),
          claimedFamily: inferClaimedFamily(id, name),
        });
      }
      return out.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    },

    async chatCompletion(params): Promise<ChatCompletionResult> {
      const started = Date.now();
      const base = await resolveGatewayBase();
      const key = await resolveGatewayKey();
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: params.stream ? "text/event-stream, application/json" : "application/json",
        "user-agent": PULSE_USER_AGENT,
        "x-magpie-session": `pulse-${randomBytes(8).toString("hex")}`,
      };
      if (key) headers.authorization = `Bearer ${key}`;

      let style: ReasoningParamStyle | null = params.reasoningEffort
        ? (reasoningStyleCache.get(params.model) ?? defaultReasoningStyle(params.model, params.reasoningEffort))
        : null;

      let res!: { status: number; headers: http.IncomingHttpHeaders; body: string; timedOut?: boolean };
      for (let attempt = 0; attempt < 3; attempt++) {
        const payload: Record<string, unknown> = {
          model: params.model,
          messages: params.messages,
          stream: Boolean(params.stream),
        };
        if (typeof params.temperature === "number") payload.temperature = params.temperature;
        if (typeof params.maxTokens === "number") payload.max_tokens = params.maxTokens;
        if (params.reasoningEffort && style === "nested") {
          // Use the nested reasoning object spelling so gateways like MagPie/WorkBuddy
          // do not clamp top-level reasoning_effort:"none" back up to "low".
          payload.reasoning = { effort: params.reasoningEffort };
        } else if (params.reasoningEffort && style === "effort") {
          payload.reasoning_effort = params.reasoningEffort;
        }

        res = await loopbackRequest(`${base}/v1/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          timeoutMs: params.timeoutMs ?? 180_000,
          maxReasoningChars: params.maxReasoningChars,
          signal: params.signal,
          stream: Boolean(params.stream),
          onProgress: params.onProgress,
        });

        if (params.reasoningEffort && style && style !== "omit" && isUnsupportedReasoningParamError(res.status, res.body)) {
          const nextStyle: ReasoningParamStyle = style === "nested" ? "effort" : "omit";
          reasoningStyleCache.set(params.model, nextStyle);
          style = nextStyle;
          continue;
        }
        break;
      }

      const routeParts = [
        res.headers["x-magpie-provider"],
        res.headers["x-magpie-model"],
        res.headers["x-magpie-account"],
      ]
        .filter(Boolean)
        .map(String);
      const actualRoute = routeParts.length ? routeParts.join(" / ") : null;

      if (res.status < 200 || res.status >= 300) {
        let msg = `上游返回 HTTP ${res.status}`;
        try {
          const errJson = JSON.parse(res.body) as { error?: { message?: string } | string };
          if (typeof errJson.error === "string") msg = `${msg}: ${errJson.error.slice(0, 160)}`;
          else if (errJson.error?.message) msg = `${msg}: ${errJson.error.message.slice(0, 160)}`;
        } catch {}
        throw new Error(msg);
      }

      const parsed = parseSseOrJsonCompletion(res.body);
      return {
        text: parsed.text,
        actualRoute,
        finishReason: parsed.finishReason,
        latencyMs: Date.now() - started,
      };
    },
  };
}
