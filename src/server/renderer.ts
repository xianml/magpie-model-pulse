import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME_CANDIDATES = [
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
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

export function detectChromeBinary(): string | null {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function buildIsolatedDocument(kind: "svg" | "html", code: string): string {
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8">${csp}<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#ffffff;display:grid;place-items:center}svg{max-width:100%;max-height:100%;width:100%;height:100%}</style></head><body>${code}</body></html>`;
  }
  if (/<head[^>]*>/i.test(code)) {
    return code.replace(/<head[^>]*>/i, (m) => `${m}${csp}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${csp}</head><body>${code}</body></html>`;
}

export interface FrameRenderer {
  detect(): string | null;
  renderCollage(kind: "svg" | "html", code: string, signal?: AbortSignal): Promise<string | null>;
}

class CdpClient {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private eventHandlers = new Map<string, Array<(params: Record<string, unknown>, sessionId?: string) => void>>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        if (typeof msg.id === "number") {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            clearTimeout(waiter.timer);
            if (msg.error) waiter.reject(new Error(msg.error.message || "CDP error"));
            else waiter.resolve(msg.result);
          }
        } else if (msg.method) {
          const list = this.eventHandlers.get(msg.method);
          if (list) {
            for (const fn of list) fn(msg.params ?? {}, msg.sessionId);
          }
        }
      } catch {}
    };
  }

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void) {
    const list = this.eventHandlers.get(method) ?? [];
    list.push(handler);
    this.eventHandlers.set(method, list);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 10_000): Promise<T> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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

export function createChromeRenderer(): FrameRenderer {
  return {
    detect: detectChromeBinary,
    async renderCollage(kind, code, signal): Promise<string | null> {
      const chromePath = detectChromeBinary();
      if (!chromePath) return null;

      const profileDir = await mkdtemp(join(tmpdir(), "modelpulse-chrome-"));
      let proc: ReturnType<typeof spawn> | null = null;
      let cdp: CdpClient | null = null;

      try {
        proc = spawn(
          chromePath,
          [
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
            "about:blank",
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        );

        const wsUrl = await new Promise<string>((resolve, reject) => {
          let stderr = "";
          const timer = setTimeout(() => reject(new Error("Chrome launch timed out")), 12_000);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("Render aborted"));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          proc!.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          proc!.once("exit", (exitCode) => {
            clearTimeout(timer);
            reject(new Error(`Chrome exited (${exitCode}): ${stderr.slice(-400)}`));
          });
          proc!.stderr?.on("data", (chunk: Buffer) => {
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
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), 6_000);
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

        // Create an isolated target to render the artwork at 480x320
        const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        });
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId,
          flatten: true,
        });

        await cdp.send("Page.enable", {}, sessionId);
        await cdp.send("Network.enable", {}, sessionId);
        await cdp.send(
          "Network.setBlockedURLs",
          { urls: ["http://*", "https://*", "ws://*", "wss://*"] },
          sessionId,
        );

        await cdp.send(
          "Emulation.setDeviceMetricsOverride",
          { width: 480, height: 320, deviceScaleFactor: 1, mobile: false },
          sessionId,
        );

        const { frameTree } = await cdp.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree", {}, sessionId);
        const docHtml = buildIsolatedDocument(kind, code);
        await cdp.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html: docHtml }, sessionId);

        // Capture 4 animation keyframes: t=0.0s, 0.4s, 0.8s, 1.2s
        const delays = [120, 400, 400, 400];
        const frames: string[] = [];
        for (const ms of delays) {
          if (signal?.aborted) throw new Error("Render aborted");
          await new Promise((r) => setTimeout(r, ms));
          const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, sessionId);
          frames.push(shot.data);
        }

        // Close untrusted artwork target before stitching on a fresh clean canvas target
        await cdp.send("Target.closeTarget", { targetId }).catch(() => {});

        const { targetId: canvasTargetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
        });
        const { sessionId: canvasSessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId: canvasTargetId,
          flatten: true,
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

        const evalRes = await cdp.send<{ result?: { value?: string } }>(
          "Runtime.evaluate",
          { expression: stitchExpr, awaitPromise: true, returnByValue: true },
          canvasSessionId,
          12_000,
        );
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
    },
  };
}
