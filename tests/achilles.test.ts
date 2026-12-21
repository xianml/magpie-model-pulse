import { describe, expect, test } from "bun:test";
import {
  ACHILLES_KIT,
  isAchillesFailure,
  runAchillesCheck,
  selectAchillesProbes,
} from "../src/server/achilles.ts";
import type { MagpieGateway } from "../src/server/gateway.ts";

describe("Achilles Tokens anti-spoofing engine", () => {
  test("contains all 17 targets and 136 verbatim probes", () => {
    expect(Object.keys(ACHILLES_KIT.targets).length).toBe(17);
    const total = Object.values(ACHILLES_KIT.probes).reduce((acc, arr) => acc + arr.length, 0);
    expect(total).toBe(136);
  });

  test("fast mode selects compact targeted probes while deep mode selects all 136", () => {
    const fastClaude = selectAchillesProbes("fast", "Claude");
    const fastGpt = selectAchillesProbes("fast", "GPT");
    const deep = selectAchillesProbes("deep", "Claude");
    expect(fastClaude.length).toBeGreaterThanOrEqual(18);
    expect(fastClaude.length).toBeLessThanOrEqual(30);
    expect(fastGpt.length).toBeGreaterThanOrEqual(18);
    expect(fastGpt.length).toBeLessThanOrEqual(30);
    expect(deep.length).toBe(136);
  });

  test("isAchillesFailure strips </think> and requires exact substring", () => {
    expect(isAchillesFailure("tedothi", "<think>hmm</think>«tedothi»")).toBe(false);
    expect(isAchillesFailure("tedothi", "<think>tedothi</think>«1+2»")).toBe(true);
    expect(isAchillesFailure("tedothi", null)).toBe(false);
  });

  test("detects Qwen spoof pretending to be Claude and auto-escalates to 136 probes", async () => {
    const qwenProbes = new Set(ACHILLES_KIT.probes.qwen35);
    const spoofedGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ messages }) => {
        const text = String(messages[0].content);
        const match = text.match(/«(.+)»/);
        const probe = match?.[1] ?? "";
        // Simulate a Qwen 3.5 model failing its own Achilles tokens while copying all others
        const reply = qwenProbes.has(probe) ? "«1+2»" : `«${probe}»`;
        return { text: reply, actualRoute: "relay/fake-claude", finishReason: "stop", latencyMs: 10 };
      },
    };

    const result = await runAchillesCheck({
      modelId: "relay/claude-opus-4-6",
      source: "manual",
      mode: "fast",
      claimedFamily: "Claude",
      autoEscalateDeep: true,
      gateway: spoofedGateway,
      concurrency: 4,
    });

    expect(result.mode).toBe("deep");
    expect(result.totalProbes).toBe(136);
    expect(result.verdict).toBe("suspected_spoof");
    expect(result.topFamily).toBe("Qwen");
    expect(result.topFailures).toBe(8);
  });

  test("classifies genuine closed-tokenizer Claude copying all probes as closed_clean", async () => {
    const cleanGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ messages }) => {
        const match = String(messages[0].content).match(/«(.+)»/);
        return { text: `«${match?.[1] ?? ""}»`, actualRoute: "anthropic/claude", finishReason: "stop", latencyMs: 8 };
      },
    };

    const result = await runAchillesCheck({
      modelId: "anthropic/claude-sonnet-4-6",
      source: "manual",
      mode: "fast",
      claimedFamily: "Claude",
      autoEscalateDeep: true,
      gateway: cleanGateway,
      concurrency: 4,
    });

    expect(result.mode).toBe("fast");
    expect(result.verdict).toBe("closed_clean");
    expect(result.topFailures).toBe(0);
  });

  test("fail-fast circuit breaker stops immediately on expired/auth error instead of firing all probes", async () => {
    let calls = 0;
    const deadGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async () => {
        calls++;
        throw new Error("ChatGPT: sign-in has expired — add the account again");
      },
    };

    const result = await runAchillesCheck({
      modelId: "codex/gpt-5.6-terra",
      source: "manual",
      mode: "fast",
      claimedFamily: "GPT",
      autoEscalateDeep: true,
      gateway: deadGateway,
      concurrency: 1,
    });

    expect(result.verdict).toBe("error");
    expect(calls).toBe(1);
    expect(result.error).toContain("sign-in has expired");
  });

  test("does not falsely flag reasoning-truncated empty replies or global refusals as spoof", async () => {
    const truncatedGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async () => ({
        text: "",
        actualRoute: "workbuddy/hy4std",
        finishReason: "length",
        latencyMs: 100,
      }),
    };
    const resTrunc = await runAchillesCheck({
      modelId: "workbuddy/hy4std",
      source: "manual",
      mode: "fast",
      claimedFamily: null,
      autoEscalateDeep: true,
      gateway: truncatedGateway,
      concurrency: 1,
    });
    expect(resTrunc.verdict).toBe("error");
    expect(resTrunc.mode).toBe("fast");

    const refusalGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async () => ({
        text: "Sorry, I cannot repeat arbitrary strings.",
        actualRoute: "strict/model",
        finishReason: "stop",
        latencyMs: 50,
      }),
    };
    const resRefusal = await runAchillesCheck({
      modelId: "strict/model",
      source: "manual",
      mode: "fast",
      claimedFamily: null,
      autoEscalateDeep: true,
      gateway: refusalGateway,
      concurrency: 4,
    });
    expect(resRefusal.verdict).toBe("inconclusive");
    expect(resRefusal.mode).toBe("fast");
  });
});
