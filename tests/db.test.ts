import { describe, expect, test } from "bun:test";
import { PulseStore } from "../src/server/db.ts";

describe("PulseStore SQLite persistence and triage", () => {
  test("computes 7d rolling median baseline, delta, and flags degradation or spoof", () => {
    const store = new PulseStore(":memory:");
    const now = Date.now();

    store.upsertMonitoredModel({
      modelId: "relay/claude-opus-4-6",
      displayName: "Claude Opus 4.6 (Relay)",
      provider: "relay",
      channelClass: "third_party_relay",
      claimedFamily: "Claude",
      enabled: true,
      createdAt: now - 5 * 86_400_000,
    });

    // Three historical healthy runs around 85
    for (let i = 3; i >= 1; i--) {
      store.insertPelicanRun({
        id: `pel_${i}`,
        modelId: "relay/claude-opus-4-6",
        source: "scheduled",
        status: "completed",
        totalScore: 84 + i,
        subScores: { staticGate: 10, spatial: 18, alignment: 17, geometry: 16, kinematics: 23 + i },
        judgeMode: "vision",
        judgeModel: "google/gemini-3-pro",
        rubricVersion: "bottlenecks-v1",
        benchmarkId: "pelican-svg-v1",
        summary: "表现稳定",
        defects: [],
        latencyMs: 5000,
        outputLength: 2000,
        actualRoute: "relay",
        error: null,
        artworkKind: "svg",
        artworkCode: "<svg></svg>",
        collageDataUrl: null,
        createdAt: now - i * 3_600_000,
      });
    }

    // Sudden drop to 62 (-24 from median 86)
    store.insertPelicanRun({
      id: "pel_drop",
      modelId: "relay/claude-opus-4-6",
      source: "scheduled",
      status: "completed",
      totalScore: 62,
      subScores: { staticGate: 10, spatial: 14, alignment: 12, geometry: 12, kinematics: 14 },
      judgeMode: "vision",
      judgeModel: "google/gemini-3-pro",
      rubricVersion: "bottlenecks-v1",
      benchmarkId: "pelican-svg-v1",
      summary: "车轮偏心甩飞",
      defects: ["后轮旋转中心错误"],
      latencyMs: 4200,
      outputLength: 1600,
      actualRoute: "relay",
      error: null,
      artworkKind: "svg",
      artworkCode: "<svg><circle/></svg>",
      collageDataUrl: "data:image/png;base64,AAA",
      createdAt: now,
    });

    let rows = store.getDashboardRows(now + 1000);
    expect(rows.length).toBe(1);
    expect(rows[0].latestScore).toBe(62);
    expect(rows[0].baseline7d).toBe(86);
    expect(rows[0].baselineReady).toBe(true);
    expect(rows[0].deltaFromBaseline).toBe(-24);
    expect(rows[0].deltaPercentFromBaseline).toBe(-28);
    expect(rows[0].effectiveWarningThreshold).toBe(73);
    expect(rows[0].warningThresholdSource).toBe("adaptive");
    expect(rows[0].productionStatus).toBe("degraded");

    const detail = store.getPelicanRunDetail("pel_drop");
    expect(detail?.artworkCode).toBe("<svg><circle/></svg>");
    expect(detail?.collageDataUrl).toBe("data:image/png;base64,AAA");

    // Spoof verdict takes top priority
    store.insertAchillesRun({
      id: "ach_1",
      modelId: "relay/claude-opus-4-6",
      source: "manual",
      mode: "deep",
      claimedFamily: "Claude",
      verdict: "suspected_spoof",
      topFamily: "Qwen",
      topTargetLabel: "Qwen 3.5 / 3.6",
      topFailures: 7,
      topTotal: 8,
      totalProbes: 136,
      actualRoute: "relay",
      latencyMs: 8000,
      targetScores: [{ targetId: "qwen35", targetLabel: "Qwen 3.5 / 3.6", family: "Qwen", failures: 7, tested: 8 }],
      evidence: [],
      error: null,
      createdAt: now + 500,
    });

    rows = store.getDashboardRows(now + 1000);
    expect(rows[0].productionStatus).toBe("spoof");
    expect(rows[0].suspectedFamily).toBe("Qwen");
    store.close();
  });

  test("protects cold-start models from false fixed-score alerts and honors per-model & optional global thresholds", () => {
    const store = new PulseStore(":memory:");
    const now = Date.now();

    store.upsertMonitoredModel({
      modelId: "codex/gpt-5.6-luna",
      displayName: "GPT-5.6 Luna",
      provider: "codex",
      channelClass: "official_sub",
      claimedFamily: "GPT",
      enabled: true,
      createdAt: now - 3_600_000,
    });

    // First score is 44 (below legacy 55), should NOT trigger degraded during cold-start warmup
    store.insertPelicanRun({
      id: "pel_cold_1",
      modelId: "codex/gpt-5.6-luna",
      source: "manual",
      status: "completed",
      totalScore: 44,
      subScores: { staticGate: 10, spatial: 10, alignment: 8, geometry: 8, kinematics: 8 },
      judgeMode: "vision",
      judgeModel: "google/gemini-3-pro",
      rubricVersion: "bottlenecks-v2-strict",
      benchmarkId: "pelican-svg-v1",
      summary: "首测记录",
      defects: [],
      latencyMs: 4000,
      outputLength: 1400,
      actualRoute: "codex",
      error: null,
      createdAt: now,
    });

    let rows = store.getDashboardRows(now + 1000);
    expect(rows[0].baselineReady).toBe(false);
    expect(rows[0].effectiveWarningThreshold).toBeNull();
    expect(rows[0].productionStatus).toBe("healthy");

    // Setting a per-model custom floor immediately activates alerting for this model
    store.setModelCustomMinScore("codex/gpt-5.6-luna", 50);
    rows = store.getDashboardRows(now + 1000);
    expect(rows[0].customMinScore).toBe(50);
    expect(rows[0].effectiveWarningThreshold).toBe(50);
    expect(rows[0].warningThresholdSource).toBe("custom");
    expect(rows[0].productionStatus).toBe("degraded");

    // Clearing custom floor returns to warmup healthy
    store.setModelCustomMinScore("codex/gpt-5.6-luna", null);
    rows = store.getDashboardRows(now + 1000);
    expect(rows[0].customMinScore).toBeNull();
    expect(rows[0].productionStatus).toBe("healthy");

    // Enabling optional global floor flags the 44-point model
    const current = store.getSettings();
    store.saveSettings({
      ...current,
      alerts: {
        ...current.alerts,
        enableGlobalMinScore: true,
        minScoreThreshold: 55,
      },
    });
    rows = store.getDashboardRows(now + 1000);
    expect(rows[0].effectiveWarningThreshold).toBe(55);
    expect(rows[0].warningThresholdSource).toBe("global");
    expect(rows[0].productionStatus).toBe("degraded");

    store.close();
  });
});
