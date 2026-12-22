import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PulseStore } from "../src/server/db.ts";
import { createMagpieGateway, type MagpieGateway } from "../src/server/gateway.ts";
import { PulseEngine } from "../src/server/scheduler.ts";
import { requestLoopbackHandover, startModelPulseServer, type ServiceIdentity } from "../src/server/server.ts";

describe("ModelPulse HTTP server security & API", () => {
  test("serves desktop WKWebView-safe CSP, enforces session token & Host check", async () => {
    const uiDir = await mkdtemp(join(tmpdir(), "pulse-ui-"));
    await writeFile(
      join(uiDir, "index.html"),
      '<!doctype html><meta name="pulse-token" content="__PULSE_TOKEN__"><h1>ok</h1>',
    );

    const mockGateway: MagpieGateway = {
      listModels: async () => [
        {
          id: "anthropic/claude-opus-4-6",
          name: "Claude Opus 4.6",
          provider: "anthropic",
          supportsVision: true,
          reasoning: true,
          contextLength: 200000,
          channelClass: "official_api",
          claimedFamily: "Claude",
        },
      ],
      chatCompletion: async () => ({ text: "", actualRoute: null, finishReason: "stop", latencyMs: 1 }),
    };

    const srv = await startModelPulseServer({
      port: 0,
      dbPath: ":memory:",
      uiDir,
      gateway: mockGateway,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;

      // 1. HTML returns WKWebView-safe CSP and injected token, no CORS
      const htmlRes = await fetch(base);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("access-control-allow-origin")).toBeNull();
      const csp = htmlRes.headers.get("content-security-policy") || "";
      expect(csp).toContain(`http://127.0.0.1:${srv.port}`);
      expect(csp).toContain(`http://localhost:${srv.port}`);
      expect(csp).toContain("frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*");
      expect(csp).not.toContain("frame-ancestors *");

      const html = await htmlRes.text();
      expect(html).toContain(srv.token);

      // 2. Missing token -> 403
      const unauth = await fetch(`${base}/api/overview`);
      expect(unauth.status).toBe(403);

      // 3. Valid token + null origin (sandboxed iframe) -> 200
      const ov = await fetch(`${base}/api/overview`, {
        headers: { "x-pulse-token": srv.token, origin: "null" },
      });
      expect(ov.status).toBe(200);
      expect(ov.headers.get("access-control-allow-origin")).toBe("null");
      const ovJson = (await ov.json()) as { dashboard: unknown[] };
      expect(Array.isArray(ovJson.dashboard)).toBe(true);

      // 4. Evil origin -> 403
      const evil = await fetch(`${base}/api/overview`, {
        headers: { "x-pulse-token": srv.token, origin: "https://evil.example" },
      });
      expect(evil.status).toBe(403);

      // 5. Catalog works
      const cat = await fetch(`${base}/api/catalog`, {
        headers: { "x-pulse-token": srv.token },
      });
      expect(cat.status).toBe(200);
      const catJson = (await cat.json()) as { models: Array<{ id: string; supportsVision: boolean }> };
      expect(catJson.models[0].id).toBe("anthropic/claude-opus-4-6");
      expect(catJson.models[0].supportsVision).toBe(true);
    } finally {
      await srv.close();
      await rm(uiDir, { recursive: true, force: true });
    }
  });

  test("retires older host cleanly on authenticated blue-green /internal/handover", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "pulse-handover-"));
    const oldIdentity: ServiceIdentity = {
      instanceId: "a".repeat(32),
      controlToken: "b".repeat(64),
      generationAt: 1000,
      generationNonce: "0".repeat(32),
      pid: 1001,
      parentPid: 999,
    };
    const newIdentity: ServiceIdentity = {
      instanceId: "c".repeat(32),
      controlToken: "d".repeat(64),
      generationAt: 2000,
      generationNonce: "1".repeat(32),
      pid: 1002,
      parentPid: 999,
    };

    let retired = false;
    const srv = await startModelPulseServer({
      port: 0,
      dbPath: ":memory:",
      identity: oldIdentity,
      onRetire: () => {
        retired = true;
      },
    });
    const boundPort = srv.port;

    try {
      await writeFile(join(dataDir, "service-owner.json"), JSON.stringify({ ...oldIdentity, port: boundPort }));
      const outcome = await requestLoopbackHandover({
        dataDir,
        port: boundPort,
        identity: newIdentity,
      });
      expect(outcome).toBe("handed_over");
      await new Promise((r) => setTimeout(r, 80));
      expect(retired).toBe(true);

      // Rebinding the exact same port must now succeed cleanly
      const next = await startModelPulseServer({ port: boundPort, dbPath: ":memory:", identity: newIdentity });
      expect(next.port).toBe(boundPort);
      await next.close();
    } finally {
      await srv.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("allows triggering multiple models independently in parallel without blocking each other", async () => {
    const startedModels: string[] = [];
    const gates: Record<string, () => void> = {};

    const mockGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ model }) => {
        startedModels.push(model);
        await new Promise<void>((res) => {
          gates[model] = res;
        });
        return {
          text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><circle cx="60" cy="80" r="20"/><circle cx="140" cy="80" r="20"/><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s"/></svg>',
          actualRoute: model,
          finishReason: "stop",
          latencyMs: 25,
        };
      },
    };

    const srv = await startModelPulseServer({
      port: 0,
      dbPath: ":memory:",
      gateway: mockGateway,
    });

    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const rA = await fetch(`${base}/api/run/pelican`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": srv.token },
        body: JSON.stringify({ modelIds: ["mock/model-a"] }),
      });
      expect(rA.status).toBe(202);

      // Triggering model-b while model-a is still running MUST succeed (202, not 409)
      const rB = await fetch(`${base}/api/run/pelican`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": srv.token },
        body: JSON.stringify({ modelIds: ["mock/model-b"] }),
      });
      expect(rB.status).toBe(202);
      const stateB = (await rB.json()) as { running: boolean; tasks: Record<string, unknown> };
      expect(stateB.running).toBe(true);
      expect(Object.keys(stateB.tasks).sort()).toEqual(["mock/model-a", "mock/model-b"]);

      // Triggering model-a again while it is already active returns 409
      const dupA = await fetch(`${base}/api/run/pelican`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-pulse-token": srv.token },
        body: JSON.stringify({ modelIds: ["mock/model-a"] }),
      });
      expect(dupA.status).toBe(409);

      // Give both workers a tick to invoke gateway concurrently
      await new Promise((r) => setTimeout(r, 40));
      expect(startedModels.sort()).toEqual(["mock/model-a", "mock/model-b"]);

      gates["mock/model-a"]?.();
      gates["mock/model-b"]?.();
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      await srv.close();
    }
  });

  test("gateway avoids unknown reasoning field for Google/Gemma and auto-falls back on HTTP 400", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        receivedBodies.push(body);
        if ("reasoning" in body) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: 'Invalid JSON payload received. Unknown name "reasoning": Cannot find field.' },
            }),
          );
          return;
        }
        if (body.model === "strict/no-reasoning" && "reasoning_effort" in body) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "Unsupported parameter: reasoning_effort" },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "DTMakeRectInCM" }, finish_reason: "stop" }] }));
      });
    });

    await new Promise<void>((r) => mockUpstream.listen(0, "127.0.0.1", () => r()));
    const port = (mockUpstream.address() as AddressInfo).port;
    const gw = createMagpieGateway({ gatewayUrl: `http://127.0.0.1:${port}` });

    try {
      // 1. Google Gemma defaults straight to reasoning_effort:"none" (never sends unknown "reasoning")
      const r1 = await gw.chatCompletion({
        model: "google/models/gemma-4-31b-it",
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "none",
      });
      expect(r1.text).toBe("DTMakeRectInCM");
      expect(receivedBodies.length).toBe(1);
      expect(receivedBodies[0].reasoning).toBeUndefined();
      expect(receivedBodies[0].reasoning_effort).toBe("none");

      // 2. Arbitrary strict upstream rejecting both reasoning and reasoning_effort auto-falls back to omit & caches
      const r2 = await gw.chatCompletion({
        model: "strict/no-reasoning",
        messages: [{ role: "user", content: "hi" }],
        reasoningEffort: "none",
      });
      expect(r2.text).toBe("DTMakeRectInCM");
      // 1st call nested (400) -> 2nd effort (400) -> 3rd omit (200)
      expect(receivedBodies.length).toBe(4);
      expect(receivedBodies[3].reasoning).toBeUndefined();
      expect(receivedBodies[3].reasoning_effort).toBeUndefined();

      // 3. Subsequent call uses cached "omit" directly on first try
      const r3 = await gw.chatCompletion({
        model: "strict/no-reasoning",
        messages: [{ role: "user", content: "hi again" }],
        reasoningEffort: "none",
      });
      expect(r3.text).toBe("DTMakeRectInCM");
      expect(receivedBodies.length).toBe(5);
    } finally {
      await new Promise<void>((r) => mockUpstream.close(() => r()));
    }
  });

  test("scheduler persists nextRunAt across reloads/settings saves and catches up overdue runs on wall-clock tick", async () => {
    const store = new PulseStore(":memory:");
    const triggered: string[] = [];
    const mockGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ model }) => {
        triggered.push(model);
        return {
          text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><circle cx="60" cy="80" r="20"/><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s"/></svg>',
          actualRoute: model,
          finishReason: "stop",
          latencyMs: 5,
        };
      },
    };
    const noopRenderer = {
      detect: () => null,
      renderCollage: async () => null,
    };

    const now = Date.now();
    store.upsertMonitoredModel({
      modelId: "mock/model-x",
      displayName: "Model X",
      provider: "mock",
      channelClass: "official_api",
      claimedFamily: null,
      enabled: true,
      createdAt: now - 10 * 3_600_000,
    });
    // Record a run 1 hour ago
    store.insertPelicanRun({
      id: "pel_prev",
      modelId: "mock/model-x",
      source: "manual",
      status: "completed",
      totalScore: 80,
      subScores: { staticGate: 10, spatial: 16, alignment: 16, geometry: 16, kinematics: 22 },
      judgeMode: "code",
      judgeModel: "mock/judge",
      rubricVersion: "bottlenecks-v2-strict",
      benchmarkId: "pelican-svg-v1",
      summary: "ok",
      defects: [],
      latencyMs: 10,
      outputLength: 200,
      actualRoute: null,
      error: null,
      createdAt: now - 3_600_000,
    });

    // Enable 3h schedule -> should anchor to lastRun + 3h (now + 2h), NOT now + 3h
    const settings = store.getSettings();
    store.saveSettings({
      ...settings,
      pelicanSchedule: { enabled: true, intervalMinutes: 180 },
    });

    const engine1 = new PulseEngine({ store, gateway: mockGateway, renderer: noopRenderer, configDir: "/tmp" });
    const firstNext = engine1.getNextRuns().nextPelicanRunAt!;
    expect(Math.abs(firstNext - (now + 2 * 3_600_000))).toBeLessThan(5_000);

    // Saving an unrelated setting + rescheduling must NOT reset nextPelicanRunAt
    store.saveSettings({
      ...store.getSettings(),
      alerts: { ...store.getSettings().alerts, dropPercentThreshold: 20 },
    });
    engine1.reschedule();
    expect(engine1.getNextRuns().nextPelicanRunAt).toBe(firstNext);
    await engine1.stop();

    // Restarting a fresh PulseEngine (simulating plugin reload) must preserve nextPelicanRunAt
    const engine2 = new PulseEngine({ store, gateway: mockGateway, renderer: noopRenderer, configDir: "/tmp" });
    expect(engine2.getNextRuns().nextPelicanRunAt).toBe(firstNext);

    // Simulating wall-clock waking up past nextPelicanRunAt fires the scheduled run immediately
    engine2.tickSchedule(firstNext + 1_000);
    await new Promise((r) => setTimeout(r, 40));
    expect(triggered).toEqual(["mock/model-x"]);
    expect(engine2.getNextRuns().nextPelicanRunAt).toBeGreaterThan(firstNext + 170 * 60_000);

    await engine2.stop();
    store.close();
  });
});
