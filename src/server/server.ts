import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { AchillesMode, NotifyChannelConfig, PulseSettings } from "../shared/types.ts";
import { PulseStore } from "./db.ts";
import {
  createMagpieGateway,
  inferChannelClass,
  inferClaimedFamily,
  resolveConfigDir,
  type MagpieGateway,
} from "./gateway.ts";
import { isUsableChannel, readGatewayNotifyChannels, sendChannelNotification } from "./notify.ts";
import { createChromeRenderer, type FrameRenderer } from "./renderer.ts";
import { PulseEngine } from "./scheduler.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export function buildUiCsp(port: number): string {
  // Desktop Magpie (macOS/Linux wails://localhost, Windows http://wails.localhost)
  // loads the plugin page inside <iframe sandbox="allow-scripts"> directly from 127.0.0.1:<port>.
  // Listing the bound loopback origins alongside 'self' ensures WebKit opaque sandbox origins
  // can load assets and call ./api/*, while frame-ancestors allows Magpie hosts without '*'.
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
    "frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*",
  ].join("; ");
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage, maxBytes = 512_000): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error("请求体超过安全上限"), { status: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw Object.assign(new Error("请求 JSON 格式不正确"), { status: 400 });
  }
}

export interface ServiceIdentity {
  instanceId: string;
  controlToken: string;
  generationAt: number;
  generationNonce: string;
  pid: number;
  parentPid: number;
}

export interface StartedServer {
  port: number;
  token: string;
  server: http.Server;
  store: PulseStore;
  engine: PulseEngine;
  close(): Promise<void>;
}

export async function startModelPulseServer(opts?: {
  port?: number;
  configDir?: string;
  dbPath?: string;
  uiDir?: string;
  gateway?: MagpieGateway;
  gatewayKeyName?: string;
  renderer?: FrameRenderer;
  identity?: ServiceIdentity;
  onRetire?: () => void;
}): Promise<StartedServer> {
  const port = opts?.port ?? 3498;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("ModelPulse 端口必须为 0–65535 的整数");
  }

  const configDir = opts?.configDir ?? resolveConfigDir();
  const dbPath = opts?.dbPath ?? join(configDir, "plugin-data", "model-pulse", "data.db");
  const uiDir =
    opts?.uiDir ??
    resolve(import.meta.dirname, existsSync(resolve(import.meta.dirname, "ui/index.html")) ? "ui" : "../../dist/ui");

  const store = new PulseStore(dbPath);
  const gateway = opts?.gateway ?? createMagpieGateway({ configDir, gatewayKeyName: opts?.gatewayKeyName });
  const renderer = opts?.renderer ?? createChromeRenderer();
  const engine = new PulseEngine({ store, gateway, renderer, configDir });

  const token = randomBytes(32).toString("hex");
  const tokenBuf = Buffer.from(token);
  let actualPort = port;

  const corsHeaders = (req: http.IncomingMessage): Record<string, string> =>
    req.headers.origin
      ? {
          "access-control-allow-origin": req.headers.origin,
          "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, x-pulse-token",
          vary: "Origin",
        }
      : {};

  const baseHeaders: Record<string, string> = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };

  function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, data: unknown, allowCors = true) {
    res.writeHead(status, {
      ...baseHeaders,
      ...(allowCors ? corsHeaders(req) : {}),
      "content-type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify(data));
  }

  function verifyToken(req: http.IncomingMessage): boolean {
    const supplied = Buffer.from(String(req.headers["x-pulse-token"] || ""));
    return supplied.length === tokenBuf.length && timingSafeEqual(supplied, tokenBuf);
  }

  const server = http.createServer(async (req, res) => {
    const ownHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    const hostHeader = String(req.headers.host || "").toLowerCase();
    if (!ownHosts.includes(hostHeader)) {
      return sendJson(req, res, 403, { error: "仅允许本机 Magpie 页面访问 ModelPulse 服务" }, false);
    }
    const ownOrigin = `http://${hostHeader}`;
    if (req.headers.origin && !["null", ownOrigin].includes(req.headers.origin)) {
      return sendJson(req, res, 403, { error: "请求来源不被允许" }, false);
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...baseHeaders, ...corsHeaders(req) });
      return res.end();
    }

    try {
      const url = new URL(req.url || "/", ownOrigin);
      const pathname = url.pathname;

      // Cooperative blue-green handover for MagPie plugin-host reloads (loopback-only, authenticated by controlToken)
      if (req.method === "POST" && pathname === "/internal/handover") {
        if (!opts?.identity) {
          return sendJson(req, res, 404, { error: "handover disabled" }, false);
        }
        const supplied = Buffer.from(String(req.headers["x-modelpulse-control"] || ""));
        const expected = Buffer.from(opts.identity.controlToken);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return sendJson(req, res, 403, { error: "forbidden" }, false);
        }
        const body = await readJsonBody<{
          receiver?: string;
          instanceId?: string;
          generationAt?: number;
          generationNonce?: string;
          parentPid?: number;
        }>(req, 8192);
        if (
          body.receiver !== opts.identity.instanceId ||
          body.parentPid !== opts.identity.parentPid ||
          typeof body.generationAt !== "number" ||
          typeof body.generationNonce !== "string"
        ) {
          return sendJson(req, res, 400, { error: "invalid handover payload" }, false);
        }
        const candidateIsNewer =
          body.generationAt > opts.identity.generationAt ||
          (body.generationAt === opts.identity.generationAt &&
            body.generationNonce > opts.identity.generationNonce);
        if (!candidateIsNewer) {
          return sendJson(req, res, 409, { error: "superseded" }, false);
        }
        sendJson(req, res, 200, { ok: true }, false);
        setTimeout(() => {
          opts.onRetire?.();
          void close().catch(() => {});
        }, 15);
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!verifyToken(req)) {
          return sendJson(req, res, 403, { error: "页面会话令牌已失效，请刷新页面重新连接" });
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
              ...nextRuns,
            },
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
          const body = await readJsonBody<{
            models?: Array<{
              modelId: string;
              displayName?: string;
              provider?: string;
              channelClass?: string;
              claimedFamily?: string | null;
              enabled?: boolean;
            }>;
          }>(req);
          if (!Array.isArray(body.models) || !body.models.length) {
            throw Object.assign(new Error("models 不能为空"), { status: 400 });
          }
          for (const m of body.models) {
            const id = String(m.modelId || "").trim();
            if (!id) continue;
            const provider = String(m.provider || id.split("/")[0] || "unknown");
            store.upsertMonitoredModel({
              modelId: id,
              displayName: String(m.displayName || id),
              provider,
              channelClass: (m.channelClass as ReturnType<typeof inferChannelClass>) || inferChannelClass(provider, id),
              claimedFamily: m.claimedFamily !== undefined ? m.claimedFamily : inferClaimedFamily(id, m.displayName),
              enabled: m.enabled !== false,
            });
          }
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }

        if (req.method === "POST" && pathname === "/api/monitored/threshold") {
          const body = await readJsonBody<{ modelId?: string; customMinScore?: number | null }>(req);
          const modelId = String(body.modelId || "").trim();
          if (!modelId) throw Object.assign(new Error("缺少 modelId"), { status: 400 });
          store.setModelCustomMinScore(
            modelId,
            body.customMinScore === null || body.customMinScore === undefined ? null : Number(body.customMinScore),
          );
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }

        if (req.method === "DELETE" && pathname === "/api/monitored") {
          const modelId = url.searchParams.get("modelId")?.trim();
          if (!modelId) throw Object.assign(new Error("缺少 modelId"), { status: 400 });
          store.removeMonitoredModel(modelId);
          return sendJson(req, res, 200, { dashboard: store.getDashboardRows() });
        }

        if (req.method === "GET" && pathname === "/api/model/history") {
          const modelId = url.searchParams.get("modelId")?.trim();
          if (!modelId) throw Object.assign(new Error("缺少 modelId"), { status: 400 });
          return sendJson(req, res, 200, {
            pelicanRuns: store.listPelicanRuns(modelId, 120),
            achillesRuns: store.listAchillesRuns(modelId, 40),
            communityBaseline: [], // Phase 2 hook
          });
        }

        if (req.method === "GET" && pathname === "/api/previews") {
          const rows = store.getDashboardRows();
          const previews: Record<string, { runId: string; kind: "svg" | "html"; code: string }> = {};
          for (const row of rows) {
            const targetId =
              row.latestPelicanId ||
              [...row.sparkline].reverse().find((s) => s.hasArtwork)?.id ||
              null;
            if (!targetId) continue;
            const detail = store.getPelicanRunDetail(targetId);
            if (detail?.artworkCode && detail.artworkKind) {
              previews[row.modelId] = {
                runId: detail.id,
                kind: detail.artworkKind,
                code: detail.artworkCode,
              };
            }
          }
          return sendJson(req, res, 200, { previews });
        }

        if (req.method === "GET" && pathname === "/api/pelican/detail") {
          const id = url.searchParams.get("id")?.trim();
          if (!id) throw Object.assign(new Error("缺少 id"), { status: 400 });
          const detail = store.getPelicanRunDetail(id);
          if (!detail) throw Object.assign(new Error("未找到该检测记录"), { status: 404 });
          return sendJson(req, res, 200, detail);
        }

        if (req.method === "POST" && pathname === "/api/run/pelican") {
          const body = await readJsonBody<{ modelIds?: string[]; customPrompt?: string; source?: "manual" | "lab" }>(req);
          const job = engine.startJob({
            kind: "pelican",
            modelIds: body.modelIds ?? [],
            source: body.source === "lab" ? "lab" : "manual",
            customPrompt: body.customPrompt,
          });
          return sendJson(req, res, 202, job);
        }

        if (req.method === "POST" && pathname === "/api/run/achilles") {
          const body = await readJsonBody<{ modelIds?: string[]; mode?: AchillesMode; source?: "manual" | "lab" }>(req);
          const job = engine.startJob({
            kind: "achilles",
            modelIds: body.modelIds ?? [],
            source: body.source === "lab" ? "lab" : "manual",
            achillesMode: body.mode === "deep" ? "deep" : "fast",
          });
          return sendJson(req, res, 202, job);
        }

        if (req.method === "POST" && pathname === "/api/run/full") {
          const body = await readJsonBody<{ modelIds?: string[]; achillesMode?: AchillesMode }>(req);
          const job = engine.startJob({
            kind: "full",
            modelIds: body.modelIds ?? [],
            source: "manual",
            achillesMode: body.achillesMode === "deep" ? "deep" : "fast",
          });
          return sendJson(req, res, 202, job);
        }

        if (req.method === "POST" && pathname === "/api/cancel") {
          const body = await readJsonBody<{ modelId?: string }>(req).catch(() => ({ modelId: undefined }));
          engine.cancel(body.modelId?.trim() || undefined);
          return sendJson(req, res, 200, engine.getState());
        }

        if (req.method === "POST" && pathname === "/api/settings") {
          const body = await readJsonBody<PulseSettings>(req);
          const saved = store.saveSettings(body);
          engine.reschedule();
          return sendJson(req, res, 200, { settings: saved, ...engine.getNextRuns() });
        }

        if (req.method === "POST" && pathname === "/api/alerts/test") {
          const settings = store.getSettings();
          const channels: NotifyChannelConfig[] = [...settings.alerts.channels.filter(isUsableChannel)];
          if (settings.alerts.reuseGatewayNotify) {
            const reused = await readGatewayNotifyChannels(configDir);
            for (const ch of reused) channels.push(ch);
          }
          if (!channels.length) {
            throw Object.assign(new Error("当前没有可用的推送渠道，请先添加 Webhook/IM 渠道或勾选复用 Notify 插件渠道"), {
              status: 400,
            });
          }
          const results = await Promise.all(
            channels.map((ch) =>
              sendChannelNotification(ch, {
                title: "✅ ModelPulse 测试推送",
                body: "告警通道连接正常：当模型智分骤降或检测到疑似套壳时，将会通过此渠道第一时间通知你。",
                ok: true,
                event: { kind: "test", source: "model-pulse" },
              }),
            ),
          );
          return sendJson(req, res, 200, { results });
        }

        return sendJson(req, res, 404, { error: "不存在的 ModelPulse 接口" });
      }

      // Static UI assets served from dist/ui
      if (req.method !== "GET") {
        return sendJson(req, res, 405, { error: "不支持的请求方法" }, false);
      }

      const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = resolve(uiDir, safePath);
      if (!filePath.startsWith(resolve(uiDir))) {
        return sendJson(req, res, 403, { error: "路径非法" }, false);
      }

      let content: Buffer;
      try {
        content = await readFile(filePath);
      } catch {
        return sendJson(req, res, 404, { error: "资源不存在（请先运行 bun run build 构建前端）" }, false);
      }

      const ext = extname(filePath).toLowerCase();
      const contentType = MIME[ext] || "application/octet-stream";
      const isHtml = ext === ".html";
      if (isHtml) {
        content = Buffer.from(content.toString("utf8").replaceAll("__PULSE_TOKEN__", token), "utf8");
      }

      res.writeHead(200, {
        ...baseHeaders,
        ...(!isHtml ? corsHeaders(req) : {}),
        "content-type": contentType,
        ...(isHtml ? { "content-security-policy": buildUiCsp(actualPort) } : {}),
      });
      res.end(content);
    } catch (err) {
      const status = (err as { status?: number })?.status || 500;
      const message = err instanceof Error ? err.message : "服务内部错误";
      if (!res.headersSent) {
        sendJson(req, res, status, { error: message });
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolveBind, rejectBind) => {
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
    if (closed) return;
    closed = true;
    await engine.stop();
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    store.close();
  }

  return { port: actualPort, token, server, store, engine, close };
}

// MagPie plugin host blue-green lifecycle manager.
// MagPie starts a new plugin-host BEFORE sending stdin EOF to the old host, so:
// 1. server() must NOT await port bind (which would deadlock the blue-green swap).
// 2. A newer host sends a cooperative loopback handover request to the older host
//    and retries bind cleanly in the background until the port frees.
const LIFECYCLE_REGISTRY = Symbol.for("magpie-model-pulse.lifecycle.v1");
const OWNER_FILE = "service-owner.json";

interface LifecycleEntry {
  revision: symbol;
  port: number;
  stop: () => Promise<void>;
}

function createIdentity(): ServiceIdentity {
  return {
    instanceId: randomBytes(16).toString("hex"),
    controlToken: randomBytes(32).toString("hex"),
    generationAt: Math.floor(performance.timeOrigin),
    generationNonce: randomBytes(16).toString("hex"),
    pid: process.pid,
    parentPid: process.ppid,
  };
}

function publishOwnerFile(dataDir: string, identity: ServiceIdentity, port: number): void {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = join(dataDir, `${OWNER_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tmp, `${JSON.stringify({ ...identity, port })}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, join(dataDir, OWNER_FILE));
  } catch {
    // Non-fatal; retry loop still handles retirement when stdin EOF arrives.
  }
}

export async function requestLoopbackHandover(params: {
  dataDir: string;
  port: number;
  identity: ServiceIdentity;
}): Promise<"handed_over" | "superseded" | "none"> {
  let owner: (ServiceIdentity & { port?: number }) | null = null;
  try {
    const raw = readFileSync(join(params.dataDir, OWNER_FILE), "utf8");
    owner = JSON.parse(raw) as ServiceIdentity & { port?: number };
  } catch {
    return "none";
  }
  if (
    !owner ||
    owner.port !== params.port ||
    owner.parentPid !== params.identity.parentPid ||
    owner.instanceId === params.identity.instanceId ||
    typeof owner.controlToken !== "string" ||
    owner.controlToken.length !== 64
  ) {
    return "none";
  }
  const newer =
    params.identity.generationAt > owner.generationAt ||
    (params.identity.generationAt === owner.generationAt &&
      params.identity.generationNonce > owner.generationNonce);
  if (!newer) return "superseded";

  const payload = JSON.stringify({
    receiver: owner.instanceId,
    instanceId: params.identity.instanceId,
    generationAt: params.identity.generationAt,
    generationNonce: params.identity.generationNonce,
    parentPid: params.identity.parentPid,
  });

  return await new Promise<"handed_over" | "superseded" | "none">((resolveResult) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: params.port,
        path: "/internal/handover",
        method: "POST",
        timeout: 1200,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "x-modelpulse-control": owner!.controlToken,
        },
      },
      (res) => {
        res.resume();
        if (res.statusCode === 200) resolveResult("handed_over");
        else if (res.statusCode === 409) resolveResult("superseded");
        else resolveResult("none");
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolveResult("none");
    });
    req.on("error", () => resolveResult("none"));
    req.end(payload);
  });
}

export function activatePlugin(params: {
  revision: symbol;
  options?: { port?: number; gatewayKeyName?: string };
}): void {
  const port = params.options?.port === undefined ? 3498 : Number(params.options.port);
  const configDir = resolveConfigDir();
  const dataDir = join(configDir, "plugin-data", "model-pulse");
  const g = globalThis as Record<symbol, Map<string, LifecycleEntry> | undefined>;
  const registry = (g[LIFECYCLE_REGISTRY] ||= new Map());
  const prev = registry.get(dataDir);
  if (prev && prev.revision === params.revision && prev.port === port) return;

  const predecessor = prev ? prev.stop().catch(() => {}) : Promise.resolve();
  const identity = createIdentity();
  let stopped = false;
  let instance: StartedServer | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let starting: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;

  const retire = () => {
    void stop().catch(() => {});
  };

  function stop(): Promise<void> {
    if (stopping) return stopping;
    stopped = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    process.stdin?.removeListener?.("end", retire);
    process.stdin?.removeListener?.("close", retire);
    process.removeListener("SIGTERM", retire);
    stopping = Promise.resolve(starting)
      .catch(() => {})
      .then(() => instance?.close().catch(() => {}))
      .then(() => {
        instance = null;
      });
    return stopping;
  }

  function scheduleAttempt(attempt: number): void {
    if (stopped) return;
    starting = (async () => {
      await predecessor;
      if (stopped) return;
      try {
        const srv = await startModelPulseServer({
          port,
          configDir,
          gatewayKeyName: params.options?.gatewayKeyName,
          identity,
          onRetire: retire,
        });
        if (stopped) {
          await srv.close().catch(() => {});
          return;
        }
        instance = srv;
        publishOwnerFile(dataDir, identity, srv.port);
        console.error(`[model-pulse] listening on 127.0.0.1:${srv.port}`);
      } catch (err) {
        if (stopped) return;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EADDRINUSE") {
          const handover = await requestLoopbackHandover({ dataDir, port, identity });
          if (handover === "superseded") {
            void stop();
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
  // Keep unused imports referenced cleanly
  void dirname;
  void unlinkSync;
}
