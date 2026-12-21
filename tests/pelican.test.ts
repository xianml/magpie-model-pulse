import { describe, expect, test } from "bun:test";
import {
  evaluateStaticGate,
  extractArtwork,
  parseJudgeResponse,
  runPelicanCheck,
} from "../src/server/pelican.ts";
import type { MagpieGateway } from "../src/server/gateway.ts";
import type { FrameRenderer } from "../src/server/renderer.ts";

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 280">
  <rect width="400" height="280" fill="#eef6ff"/>
  <circle cx="120" cy="210" r="35" fill="none" stroke="#333" stroke-width="4"/>
  <circle cx="280" cy="210" r="35" fill="none" stroke="#333" stroke-width="4"/>
  <line x1="120" y1="210" x2="200" y2="210" stroke="#e11d48" stroke-width="4"/>
  <line x1="200" y1="210" x2="280" y2="210" stroke="#e11d48" stroke-width="4"/>
  <line x1="200" y1="210" x2="180" y2="145" stroke="#e11d48" stroke-width="4"/>
  <ellipse cx="185" cy="120" rx="32" ry="20" fill="#fff"/>
  <path d="M210 110 L260 115 L230 130 Z" fill="#f59e0b"/>
  <g><line x1="120" y1="175" x2="120" y2="245" stroke="#333"/><animateTransform attributeName="transform" type="rotate" from="0 120 210" to="360 120 210" dur="1.5s" repeatCount="indefinite"/></g>
</svg>`;

describe("Pelican scoring engine", () => {
  test("extractArtwork extracts fenced SVG and strips thinking blocks", () => {
    const raw = `<think>plan coordinates...</think>\n\`\`\`svg\n${SAMPLE_SVG}\n\`\`\``;
    const art = extractArtwork(raw);
    expect(art?.kind).toBe("svg");
    expect(art?.code.startsWith("<svg")).toBe(true);
    expect(art?.code.endsWith("</svg>")).toBe(true);
  });

  test("evaluateStaticGate awards strict v2 score based on closure, primitive richness, and multi-part animation", () => {
    const art = extractArtwork(SAMPLE_SVG);
    const gate = evaluateStaticGate(art);
    // SAMPLE_SVG has valid closure (+3), 9 primitives (+2), and 1 animateTransform (+2) => 7/10
    expect(gate.score).toBe(7);
    expect(gate.hasValidClosure).toBe(true);
    expect(gate.hasAnimation).toBe(true);
    expect(gate.primitiveCount).toBeGreaterThanOrEqual(8);
  });

  test("parseJudgeResponse clamps 5-bottleneck dimensions and sums to 100 max", () => {
    const raw = `<think>checking wheels</think>
    {"spatial": 18, "alignment": 17, "geometry": 16, "kinematics": 28, "summary": "车轮绕圆心自转精准", "defects": ["轻微脚踏偏移"]}`;
    const res = parseJudgeResponse(raw, 10);
    expect(res.totalScore).toBe(89);
    expect(res.subScores).toEqual({
      staticGate: 10,
      spatial: 18,
      alignment: 17,
      geometry: 16,
      kinematics: 28,
    });
    expect(res.defects).toEqual(["轻微脚踏偏移"]);
  });

  test("runPelicanCheck uses vision mode when renderer returns collage and falls back to code mode otherwise", async () => {
    let sawImagePart = false;
    const mockGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ messages }) => {
        if (messages.length === 1) {
          return { text: SAMPLE_SVG, actualRoute: "mock/model", finishReason: "stop", latencyMs: 120 };
        }
        const userContent = messages[1].content;
        sawImagePart = Array.isArray(userContent) && userContent.some((p) => p.type === "image_url");
        return {
          text: JSON.stringify({
            spatial: 17,
            alignment: 16,
            geometry: 15,
            kinematics: 25,
            summary: "整体结构稳定，轮子原位自转。",
            defects: [],
          }),
          actualRoute: "mock/judge",
          finishReason: "stop",
          latencyMs: 80,
        };
      },
    };

    const visionRenderer: FrameRenderer = {
      detect: () => "/fake/chrome",
      renderCollage: async () => "data:image/png;base64,iVBORw0KGgo=",
    };

    const resVision = await runPelicanCheck({
      modelId: "mock/a",
      source: "manual",
      gateway: mockGateway,
      judgeModel: "mock/vlm",
      judgeModePreference: "auto",
      judgeSupportsVision: true,
      timeoutMs: 30_000,
      renderer: visionRenderer,
    });
    expect(resVision.record.status).toBe("completed");
    expect(resVision.record.judgeMode).toBe("vision");
    expect(resVision.record.totalScore).toBe(80);
    expect(sawImagePart).toBe(true);

    const noChromeRenderer: FrameRenderer = {
      detect: () => null,
      renderCollage: async () => null,
    };
    const resCode = await runPelicanCheck({
      modelId: "mock/a",
      source: "manual",
      gateway: mockGateway,
      judgeModel: "mock/vlm",
      judgeModePreference: "auto",
      judgeSupportsVision: true,
      timeoutMs: 30_000,
      renderer: noChromeRenderer,
    });
    expect(resCode.record.judgeMode).toBe("code");
    expect(sawImagePart).toBe(false);
  });

  test("runPelicanCheck automatically retries with reasoningEffort=none when model hits runaway thinking", async () => {
    const seenEfforts: Array<string | undefined> = [];
    const mockGateway: MagpieGateway = {
      listModels: async () => [],
      chatCompletion: async ({ messages, reasoningEffort }) => {
        if (messages.length === 1) {
          seenEfforts.push(reasoningEffort);
          if (seenEfforts.length === 1) {
            throw Object.assign(new Error("模型持续思考超过 20000 字仍未输出正文"), { code: "RUNAWAY_THINKING" });
          }
          return { text: SAMPLE_SVG, actualRoute: "mock/mimo", finishReason: "stop", latencyMs: 280 };
        }
        return {
          text: JSON.stringify({
            spatial: 16,
            alignment: 15,
            geometry: 15,
            kinematics: 24,
            summary: "非思考重试后生成结构稳定。",
            defects: [],
          }),
          actualRoute: "mock/judge",
          finishReason: "stop",
          latencyMs: 90,
        };
      },
    };

    const res = await runPelicanCheck({
      modelId: "workbuddy/mimo-v2.6-pro",
      source: "manual",
      gateway: mockGateway,
      judgeModel: "mock/judge",
      judgeModePreference: "code",
      judgeSupportsVision: false,
      reasoningEffort: "default",
      timeoutMs: 30_000,
    });

    expect(seenEfforts).toEqual([undefined, "none"]);
    expect(res.record.status).toBe("completed");
    expect(res.record.totalScore).toBe(77);
  });
});
