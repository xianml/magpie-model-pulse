import { randomBytes } from "node:crypto";
import type {
  JudgeMode,
  PelicanRunRecord,
  PelicanSubScores,
  RunSource,
} from "../shared/types.ts";
import type { GatewayMessage, MagpieGateway } from "./gateway.ts";
import type { FrameRenderer } from "./renderer.ts";

export const BENCHMARK_ID = "pelican-svg-v1";
export const RUBRIC_VERSION = "bottlenecks-v2-strict";

export const STANDARD_PELICAN_PROMPT = [
  "Generate a self-contained animated SVG (or single-file HTML containing an animated SVG) of a pelican riding a bicycle.",
  "Requirements:",
  "- Show a recognizable pelican (long beak with pouch, head, body, wings, legs/feet) seated on and riding a bicycle (two spoked wheels, frame, saddle, handlebars, pedals/crank).",
  "- Include smooth continuous animation: both wheels rotating accurately around their own centers, pedaling/leg motion, and subtle riding movement.",
  "- Keep the SVG clean and concise (roughly 80–220 lines) without external images, fonts, or libraries.",
  "- Output only the self-contained SVG or HTML code.",
].join("\n");

export interface ExtractedArtwork {
  kind: "svg" | "html";
  code: string;
}

export interface StaticGateResult {
  score: number; // 0..10
  hasValidClosure: boolean;
  primitiveCount: number;
  hasAnimation: boolean;
  notes: string[];
}

export function extractArtwork(raw: string): ExtractedArtwork | null {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!cleaned) return null;

  // Try fenced blocks first (prefer html or svg blocks)
  const fenceRegex = /```(?:html|svg|xml)?\s*\n([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  const candidates: string[] = [];
  while ((match = fenceRegex.exec(cleaned)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.push(cleaned);

  for (const cand of candidates) {
    const htmlMatch = cand.match(/<!doctype\s+html[\s\S]*?<\/html>|<html[\s\S]*?<\/html>/i);
    if (htmlMatch) {
      return { kind: "html", code: htmlMatch[0].trim() };
    }
    const svgMatch = cand.match(/<svg[\s\S]*?<\/svg>/i);
    if (svgMatch) {
      return { kind: "svg", code: svgMatch[0].trim() };
    }
  }
  return null;
}

export function evaluateStaticGate(artwork: ExtractedArtwork | null): StaticGateResult {
  if (!artwork || !artwork.code.trim()) {
    return {
      score: 0,
      hasValidClosure: false,
      primitiveCount: 0,
      hasAnimation: false,
      notes: ["未能提取完整闭合的 SVG 或 HTML 文档"],
    };
  }
  const code = artwork.code;
  const hasValidClosure =
    artwork.kind === "svg"
      ? /<svg\b/i.test(code) && /<\/svg>\s*$/i.test(code)
      : /<html\b/i.test(code) && /<\/html>\s*$/i.test(code);

  const primitiveMatches = code.match(/<(?:path|circle|ellipse|rect|polygon|polyline|line|canvas)\b/gi) ?? [];
  const primitiveCount = primitiveMatches.length;

  const animMatches =
    code.match(/@keyframes\b|<animate\b|<animateTransform\b|<animateMotion\b|requestAnimationFrame\b|setInterval\b/gi) ??
    [];
  const hasAnimation = animMatches.length > 0 || /animation\s*:/i.test(code);

  const notes: string[] = [];
  let score = 0;
  if (hasValidClosure) score += 3;
  else notes.push("文档标签未规范闭合");

  if (primitiveCount >= 15) score += 3;
  else if (primitiveCount >= 8) {
    score += 2;
    notes.push(`几何图元较简单（${primitiveCount} 个）`);
  } else if (primitiveCount >= 3) {
    score += 1;
    notes.push(`几何图元偏少（仅 ${primitiveCount} 个）`);
  } else {
    notes.push("几乎无有效矢量几何图元");
  }

  if (animMatches.length >= 2) score += 4;
  else if (hasAnimation) {
    score += 2;
    notes.push("仅检测到单一动画原语，缺少多部件联动");
  } else {
    notes.push("未检测到 SVG/CSS/JS 动画原语");
  }

  return { score, hasValidClosure, primitiveCount, hasAnimation, notes };
}

const JUDGE_SYSTEM_PROMPT = `You are a notoriously strict, defect-driven technical evaluator for LLM spatial reasoning and rigid-body kinematics.
Avoid grade inflation! A typical working output from a strong production LLM should land around 58–75 total (48–65/90 judge points). Reserve 78+/90 (88+ total) ONLY for near-flawless studio-grade geometry and synchronized multi-part kinematics with virtually zero defects. If you list ANY real defect, you MUST deduct meaningful points from the affected dimension.

Evaluate the animated "pelican riding a bicycle" SVG/HTML artifact on 4 cognitive bottleneck dimensions totaling 90 points (ignore generic background/color prettiness):

1. spatial (0-20): Blind Spatial Projection — Independent 2D anatomy & bicycle geometry (distinct pelican beak + throat pouch + head/eye + sculpted torso + wings + legs; two equal spoked wheels on the same ground plane, closed diamond frame, fork, saddle, handlebars).
   - Crude geometric ovals/triangles or missing bike components (spokes/fork/crank): cap at <= 13/20.
   - Unrecognizable anatomy or abstract blobs: <= 7/20.
2. alignment (0-20): Compositional OOD Alignment — Cross-concept contact coupling: pelican rear clearly seated on a visible saddle, legs/feet actually meeting and tracking the pedals, wing/body posture aligned with handlebars and forward direction.
   - Saddle occluded/ambiguous or feet not visibly meeting pedals across frames: deduct 5–8 pts (cap at <= 13/20).
   - Floating/disconnected pelican or awkward backward posture: <= 7/20.
3. geometry (0-20): Global Coordinate Constraints & Zero-Drift — Long-range coordinate precision: frame tubes terminate cleanly at wheel hubs and bottom bracket; pedals attached to crank arms; no detached parts, clipping, or floating elements.
   - Any detached tube, misaligned hub, or stray clipping: deduct 4–8 pts.
4. kinematics (0-30, HIGHEST WEIGHT): Implicit Rigid-Body Kinematics — Compare the 4 frames (t=0.0s, 0.4s, 0.8s, 1.2s) and animation pivot math:
   - Both wheels MUST rotate cleanly IN PLACE around their exact hubs (any eccentric orbit/wobble: cap at <= 10/30).
   - Pedals/crank must rotate smoothly AND legs/feet must articulate in phase with the pedals (static legs or disconnected foot motion: cap at <= 18/30).
   - Background/road motion must match wheel rotation speed & direction (visible speed mismatch or static road while wheels spin: deduct 4–6 pts).
   - Static image or negligible change across the 4 frames: <= 6/30.

Calibration anchors (out of 90 judge points — add up to 10 static points for 0..100 total):
- 20–35 / 90: Barely recognizable shapes, floating parts, static or wildly orbiting wheels.
- 40–54 / 90: Recognizable pelican & bike, but clear alignment gaps, stiff/unsynced legs, or flawed pivots (typical degraded/weak model).
- 56–68 / 90: Solid pelican & bike, clean in-place wheel rotation and pedaling, but minor anatomical, contact-boundary, or road-speed flaws (typical strong production model -> 66–78 total).
- 72–80 / 90: Crisp sculpted anatomy, unambiguous seat/pedal/handlebar contact, well-synchronized multi-part kinematics with negligible flaws (flagship -> 82–90 total).
- 82+ / 90: Near-flawless animation with zero structural or kinematic defects (rare).

Output ONLY strict JSON (no markdown fences, no extra prose):
{
  "spatial": <int 0..20>,
  "alignment": <int 0..20>,
  "geometry": <int 0..20>,
  "kinematics": <int 0..30>,
  "summary": "<concise 1-2 sentence Chinese evaluation highlighting the key strengths or exact structural/kinematic failure>",
  "defects": ["<short specific Chinese defect 1>", "<short specific Chinese defect 2>"]
}`;

export function buildVisionJudgeMessages(
  collageDataUrl: string,
  artwork: ExtractedArtwork,
  staticGate: StaticGateResult,
): GatewayMessage[] {
  const codeExcerpt = artwork.code.slice(0, 4000);
  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: [
            "Below is a 2x2 keyframe collage captured at t=0.0s, 0.4s, 0.8s, and 1.2s from the rendered pelican-riding-bicycle animation.",
            `Static analysis: ${staticGate.primitiveCount} vector primitives, animation primitives detected: ${staticGate.hasAnimation}.`,
            "Compare the 4 frames carefully for: (a) wheel center drift / off-center orbiting, (b) whether motion actually occurs between frames, (c) pelican-to-bike contact points, and (d) frame tube alignment.",
            "Return strict JSON only.",
            "",
            "Truncated source excerpt for verifying pivot/transform coordinates:",
            codeExcerpt,
          ].join("\n"),
        },
        {
          type: "image_url",
          image_url: { url: collageDataUrl, detail: "high" },
        },
      ],
    },
  ];
}

export function buildCodeJudgeMessages(
  artwork: ExtractedArtwork,
  staticGate: StaticGateResult,
): GatewayMessage[] {
  const trimmedCode = artwork.code.slice(0, 24_000);
  return [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "No rendered image is available; inspect the SVG/HTML coordinate geometry, contact points, and animation pivot math (e.g., transform-origin, rotate(deg cx cy), keyframe coordinates) directly from the source code below.",
        `Static analysis: ${staticGate.primitiveCount} vector primitives, animation primitives detected: ${staticGate.hasAnimation}.`,
        "Return strict JSON only.",
        "",
        trimmedCode,
      ].join("\n"),
    },
  ];
}

function clampInt(val: unknown, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function parseJudgeResponse(
  raw: string,
  staticGateScore: number,
): { totalScore: number; subScores: PelicanSubScores; summary: string; defects: string[] } {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("裁判模型未返回合法 JSON 评分");
  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;

  const subScores: PelicanSubScores = {
    staticGate: clampInt(staticGateScore, 0, 10),
    spatial: clampInt(parsed.spatial, 0, 20),
    alignment: clampInt(parsed.alignment, 0, 20),
    geometry: clampInt(parsed.geometry, 0, 20),
    kinematics: clampInt(parsed.kinematics, 0, 30),
  };
  const totalScore =
    subScores.staticGate +
    subScores.spatial +
    subScores.alignment +
    subScores.geometry +
    subScores.kinematics;

  const summary = typeof parsed.summary === "string" && parsed.summary.trim()
    ? parsed.summary.trim().slice(0, 400)
    : "裁判已完成五大认知维度评分。";
  const defects = Array.isArray(parsed.defects)
    ? parsed.defects
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim().slice(0, 140))
        .slice(0, 8)
    : [];

  return { totalScore, subScores, summary, defects };
}

export interface PelicanExecutionResult {
  record: Omit<PelicanRunRecord, "hasArtwork" | "hasCollage">;
  artworkKind: "svg" | "html" | null;
  artworkCode: string | null;
  collageDataUrl: string | null;
}

export async function runPelicanCheck(params: {
  modelId: string;
  source: RunSource;
  gateway: MagpieGateway;
  judgeModel: string;
  judgeModePreference: "auto" | "vision" | "code";
  judgeSupportsVision: boolean;
  reasoningEffort?: "default" | "none" | "low" | "medium" | "high";
  timeoutMs: number;
  renderer?: FrameRenderer;
  customPrompt?: string;
  signal?: AbortSignal;
  onStep?: (step: string) => void;
}): Promise<PelicanExecutionResult> {
  const id = `pel_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const createdAt = Date.now();
  const isStandardPrompt = !params.customPrompt || params.customPrompt.trim() === STANDARD_PELICAN_PROMPT.trim();
  const benchmarkId = isStandardPrompt ? BENCHMARK_ID : "custom-prompt";

  params.onStep?.("生成鹈鹕动画");
  let genText = "";
  let actualRoute: string | null = null;
  let latencyMs = 0;

  const requestedEffort =
    params.reasoningEffort && params.reasoningEffort !== "default" ? params.reasoningEffort : undefined;
  let usedNonThinkingFallback = false;

  const invokeGeneration = (effort: "none" | "low" | "medium" | "high" | undefined, maxReasoningChars?: number) =>
    params.gateway.chatCompletion({
      model: params.modelId,
      messages: [{ role: "user", content: params.customPrompt?.trim() || STANDARD_PELICAN_PROMPT }],
      reasoningEffort: effort,
      stream: true,
      timeoutMs: params.timeoutMs,
      maxReasoningChars,
      signal: params.signal,
      onProgress: ({ reasoningChars, contentChars }) => {
        if (contentChars > 0) {
          params.onStep?.(`输出动画中 (${(contentChars / 1000).toFixed(1)}k字)`);
        } else if (reasoningChars > 0) {
          params.onStep?.(`深度思考中 (${(reasoningChars / 1000).toFixed(1)}k字)`);
        }
      },
    });

  try {
    let gen;
    try {
      gen = await invokeGeneration(requestedEffort, requestedEffort === "none" ? undefined : 20_000);
    } catch (firstErr) {
      const code = (firstErr as { code?: string })?.code;
      const isRunawayThinking =
        code === "RUNAWAY_THINKING" ||
        (firstErr instanceof Error && /已持续思考 \d+ 字、正文 0 字/.test(firstErr.message));
      if (isRunawayThinking && requestedEffort !== "none" && !params.signal?.aborted) {
        usedNonThinkingFallback = true;
        params.onStep?.("深度思考超限，自动切换非思考模式重试");
        gen = await invokeGeneration("none");
      } else {
        throw firstErr;
      }
    }
    genText = gen.text;
    actualRoute = gen.actualRoute;
    latencyMs = usedNonThinkingFallback ? Date.now() - createdAt : gen.latencyMs;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /timed out|timeout/i.test(msg);
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: isTimeout ? "timeout" : "failed",
        totalScore: null,
        subScores: null,
        judgeMode: null,
        judgeModel: params.judgeModel || null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: null,
        defects: [],
        latencyMs: Date.now() - createdAt,
        outputLength: 0,
        actualRoute,
        error: msg.slice(0, 240),
        createdAt,
      },
      artworkKind: null,
      artworkCode: null,
      collageDataUrl: null,
    };
  }

  const artwork = extractArtwork(genText);
  const staticGate = evaluateStaticGate(artwork);

  if (!artwork) {
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "no_artwork",
        totalScore: 0,
        subScores: { staticGate: 0, spatial: 0, alignment: 0, geometry: 0, kinematics: 0 },
        judgeMode: "static_only",
        judgeModel: null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: "模型输出中未提取到完整闭合的 SVG/HTML 动画代码。",
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: "未生成完整作品",
        createdAt,
      },
      artworkKind: null,
      artworkCode: null,
      collageDataUrl: null,
    };
  }

  // Render 4-frame collage if vision judging is eligible
  let collageDataUrl: string | null = null;
  const wantVision =
    params.judgeModePreference === "vision" ||
    (params.judgeModePreference === "auto" && params.judgeSupportsVision);

  if (wantVision && params.renderer) {
    params.onStep?.("离屏渲染 4 帧截图");
    collageDataUrl = await params.renderer.renderCollage(artwork.kind, artwork.code, params.signal);
  }

  if (!params.judgeModel.trim()) {
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "completed",
        totalScore: staticGate.score,
        subScores: {
          staticGate: staticGate.score,
          spatial: 0,
          alignment: 0,
          geometry: 0,
          kinematics: 0,
        },
        judgeMode: "static_only",
        judgeModel: null,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: "未配置第三方裁判模型，当前仅完成 D1 静态门控检查（请在设置中选择视觉/文本裁判模型以获取 0–100 完整智分）。",
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: null,
        createdAt,
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl,
    };
  }

  const effectiveJudgeMode: JudgeMode = collageDataUrl && params.judgeModePreference !== "code" ? "vision" : "code";
  params.onStep?.(effectiveJudgeMode === "vision" ? "视觉裁判打分中" : "代码裁判打分中");

  try {
    const judgeMessages =
      effectiveJudgeMode === "vision" && collageDataUrl
        ? buildVisionJudgeMessages(collageDataUrl, artwork, staticGate)
        : buildCodeJudgeMessages(artwork, staticGate);

    const judgeRes = await params.gateway.chatCompletion({
      model: params.judgeModel,
      messages: judgeMessages,
      temperature: 0,
      maxTokens: 900,
      stream: false,
      timeoutMs: Math.min(params.timeoutMs, 120_000),
      signal: params.signal,
    });

    const parsed = parseJudgeResponse(judgeRes.text, staticGate.score);
    const allDefects = [...staticGate.notes, ...parsed.defects].slice(0, 8);

    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "completed",
        totalScore: parsed.totalScore,
        subScores: parsed.subScores,
        judgeMode: effectiveJudgeMode,
        judgeModel: params.judgeModel,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: parsed.summary,
        defects: allDefects,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: null,
        createdAt,
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      record: {
        id,
        modelId: params.modelId,
        source: params.source,
        status: "failed",
        totalScore: null,
        subScores: null,
        judgeMode: effectiveJudgeMode,
        judgeModel: params.judgeModel,
        rubricVersion: RUBRIC_VERSION,
        benchmarkId,
        summary: null,
        defects: staticGate.notes,
        latencyMs,
        outputLength: genText.length,
        actualRoute,
        error: `裁判打分失败: ${msg.slice(0, 200)}`,
        createdAt,
      },
      artworkKind: artwork.kind,
      artworkCode: artwork.code,
      collageDataUrl,
    };
  }
}
