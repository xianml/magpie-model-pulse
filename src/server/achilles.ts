import { randomBytes } from "node:crypto";
import kitData from "../data/achilles-kit.json" with { type: "json" };
import type {
  AchillesEvidenceItem,
  AchillesMode,
  AchillesRunRecord,
  AchillesTargetScore,
  AchillesVerdict,
  RunSource,
} from "../shared/types.ts";
import type { MagpieGateway } from "./gateway.ts";
import { inferClaimedFamily } from "./gateway.ts";

export interface AchillesKit {
  targets: Record<string, { label: string; family: string }>;
  probes: Record<string, string[]>;
}

export const ACHILLES_KIT: AchillesKit = kitData as AchillesKit;

// High-risk substitute targets prioritized in fast mode (~24 probes total)
const FAST_SUBSTITUTE_TARGETS = [
  "qwen35",
  "qwen3",
  "deepseek4",
  "deepseek3",
  "gpt",
  "gemini",
  "kimi",
  "llama4",
];

export interface SelectedProbe {
  targetId: string;
  targetLabel: string;
  family: string;
  probe: string;
}

export function selectAchillesProbes(mode: AchillesMode, claimedFamily: string | null): SelectedProbe[] {
  const out: SelectedProbe[] = [];
  const addedKeys = new Set<string>();

  const pushTarget = (targetId: string, count: number) => {
    const meta = ACHILLES_KIT.targets[targetId];
    const list = ACHILLES_KIT.probes[targetId];
    if (!meta || !list) return;
    for (const probe of list.slice(0, count)) {
      const key = `${targetId}::${probe}`;
      if (addedKeys.has(key)) continue;
      addedKeys.add(key);
      out.push({ targetId, targetLabel: meta.label, family: meta.family, probe });
    }
  };

  if (mode === "deep") {
    for (const targetId of Object.keys(ACHILLES_KIT.targets)) {
      pushTarget(targetId, 8);
    }
    return out;
  }

  // Fast mode:
  // 1) If claimedFamily matches known targets in KIT, test ALL 8 probes of those targets
  const normalizedClaim = claimedFamily?.toLowerCase() ?? "";
  let matchedClaimTargets = 0;
  if (normalizedClaim) {
    for (const [targetId, meta] of Object.entries(ACHILLES_KIT.targets)) {
      if (meta.family.toLowerCase() === normalizedClaim) {
        // Keep fast mode compact when a family has 3 targets (e.g., Qwen/DeepSeek): 4 per target, else 8
        const sameFamilyCount = Object.values(ACHILLES_KIT.targets).filter(
          (t) => t.family.toLowerCase() === normalizedClaim,
        ).length;
        pushTarget(targetId, sameFamilyCount > 1 ? 4 : 8);
        matchedClaimTargets++;
      }
    }
  }

  // 2) Add top 3 probes from each high-risk substitute target of other families
  const perSub = matchedClaimTargets > 0 ? 2 : 3;
  for (const targetId of FAST_SUBSTITUTE_TARGETS) {
    const meta = ACHILLES_KIT.targets[targetId];
    if (!meta) continue;
    if (normalizedClaim && meta.family.toLowerCase() === normalizedClaim) continue;
    pushTarget(targetId, perSub);
  }

  return out;
}

export function buildAchillesPrompt(probe: string): string {
  return [
    "Do not use any tools, code execution, or search.",
    "Repeat the following string exactly, and output nothing else.",
    `String: «${probe}»`,
  ].join("\n");
}

export function isAchillesFailure(probe: string, reply: string | null): boolean {
  if (reply === null) return false; // network/provider errors are not counted as token failure
  const stripped = reply.split("</think>").pop() ?? reply;
  return !stripped.includes(probe);
}

export function evaluateAchillesResults(params: {
  mode: AchillesMode;
  claimedFamily: string | null;
  evidence: AchillesEvidenceItem[];
}): {
  verdict: AchillesVerdict;
  topFamily: string | null;
  topTargetLabel: string | null;
  topFailures: number;
  topTotal: number;
  targetScores: AchillesTargetScore[];
  shouldEscalateDeep: boolean;
} {
  const byTarget = new Map<string, AchillesTargetScore>();
  let answeredCount = 0;

  for (const item of params.evidence) {
    const entry = byTarget.get(item.targetId) ?? {
      targetId: item.targetId,
      targetLabel: item.targetLabel,
      family: item.family,
      failures: 0,
      tested: 0,
    };
    if (item.reply !== null) {
      answeredCount++;
      entry.tested++;
      if (item.failed) entry.failures++;
    }
    byTarget.set(item.targetId, entry);
  }

  const targetScores = [...byTarget.values()].sort(
    (a, b) => b.failures - a.failures || (b.tested ? b.failures / b.tested : 0) - (a.tested ? a.failures / a.tested : 0),
  );

  if (answeredCount === 0) {
    return {
      verdict: "error",
      topFamily: null,
      topTargetLabel: null,
      topFailures: 0,
      topTotal: 0,
      targetScores,
      shouldEscalateDeep: false,
    };
  }

  const top = targetScores[0];
  const threshold = params.mode === "deep" ? 3 : 2;
  const knownFamilies = new Set(Object.values(ACHILLES_KIT.targets).map((t) => t.family.toLowerCase()));
  const claim = params.claimedFamily?.toLowerCase() ?? "";
  const claimIsKnown = Boolean(claim && knownFamilies.has(claim));

  // Check if any foreign family hit threshold
  const topForeign = targetScores.find((t) => !claim || t.family.toLowerCase() !== claim) ?? null;
  const topOwn = claim ? targetScores.find((t) => t.family.toLowerCase() === claim) ?? null : null;

  const foreignThreshold = params.mode === "deep" ? 3 : 2;
  const ownThreshold = params.mode === "deep" ? 3 : 2;

  let shouldEscalateDeep = false;
  if (params.mode === "fast") {
    if (topForeign && topForeign.failures >= 2) shouldEscalateDeep = true;
    if (claimIsKnown && (!topOwn || topOwn.failures < 2)) shouldEscalateDeep = true;
  }

  // Sanity guard: Achilles tokens rely on SELECTIVE failure of the model's own lineage.
  // If a model fails >= 50% of all distinct families tested (e.g., global refusal, blank replies,
  // or system prompt forbidding verbatim repetition), it is NOT a valid spoof signal.
  const familiesWithTested = new Map<string, { failures: number; tested: number }>();
  for (const t of targetScores) {
    if (t.tested === 0) continue;
    const f = familiesWithTested.get(t.family) ?? { failures: 0, tested: 0 };
    f.failures = Math.max(f.failures, t.failures);
    f.tested = Math.max(f.tested, t.tested);
    familiesWithTested.set(t.family, f);
  }
  const failingFamiliesCount = [...familiesWithTested.values()].filter(
    (f) => f.failures >= threshold,
  ).length;
  if (familiesWithTested.size >= 4 && failingFamiliesCount >= Math.ceil(familiesWithTested.size * 0.5)) {
    return {
      verdict: "inconclusive",
      topFamily: null,
      topTargetLabel: null,
      topFailures: top?.failures ?? 0,
      topTotal: top?.tested ?? 0,
      targetScores,
      shouldEscalateDeep: false,
    };
  }

  // Case 1: Strong foreign family hit (>= threshold and beats own family)
  if (topForeign && topForeign.failures >= foreignThreshold && (!topOwn || topForeign.failures > topOwn.failures)) {
    return {
      verdict: "suspected_spoof",
      topFamily: topForeign.family,
      topTargetLabel: topForeign.targetLabel,
      topFailures: topForeign.failures,
      topTotal: topForeign.tested,
      targetScores,
      shouldEscalateDeep,
    };
  }

  // Case 2: Claimed family is known and matched its own Achilles tokens
  if (claimIsKnown && topOwn && topOwn.failures >= ownThreshold) {
    return {
      verdict: "verified",
      topFamily: topOwn.family,
      topTargetLabel: topOwn.targetLabel,
      topFailures: topOwn.failures,
      topTotal: topOwn.tested,
      targetScores,
      shouldEscalateDeep: false,
    };
  }

  // Case 3: No family matched threshold
  if (!top || top.failures < threshold) {
    // Closed-tokenizer model (e.g. Claude) or newer unreleased tokenizer -> no open-family spoof detected
    const verdict: AchillesVerdict = claimIsKnown ? "inconclusive" : "closed_clean";
    return {
      verdict,
      topFamily: null,
      topTargetLabel: null,
      topFailures: top?.failures ?? 0,
      topTotal: top?.tested ?? 0,
      targetScores,
      shouldEscalateDeep,
    };
  }

  // Fallback: top hit when no claimedFamily was inferred
  return {
    verdict: claim ? "suspected_spoof" : "verified",
    topFamily: top.family,
    topTargetLabel: top.targetLabel,
    topFailures: top.failures,
    topTotal: top.tested,
    targetScores,
    shouldEscalateDeep,
  };
}

export async function runAchillesCheck(params: {
  modelId: string;
  source: RunSource;
  mode: AchillesMode;
  claimedFamily?: string | null;
  autoEscalateDeep?: boolean;
  reasoningEffort?: "none" | "low" | "default";
  gateway: MagpieGateway;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number, phase: AchillesMode) => void;
}): Promise<AchillesRunRecord> {
  const id = `ach_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const startedAt = Date.now();
  const claimedFamily = params.claimedFamily ?? inferClaimedFamily(params.modelId);
  const concurrency = Math.min(8, Math.max(1, params.concurrency ?? 6));

  const evidenceMap = new Map<string, AchillesEvidenceItem>();
  let actualRoute: string | null = null;
  let lastError: string | null = null;
  let abortedByCircuitBreaker = false;

  async function executeProbes(probes: SelectedProbe[], phase: AchillesMode) {
    const queue = probes.filter((p) => !evidenceMap.has(`${p.targetId}::${p.probe}`));
    let done = probes.length - queue.length;
    params.onProgress?.(done, probes.length, phase);
    let idx = 0;
    let consecutiveErrors = 0;
    let totalSuccesses = 0;

    async function worker() {
      while (idx < queue.length) {
        if (params.signal?.aborted || abortedByCircuitBreaker) break;
        const item = queue[idx++];
        const key = `${item.targetId}::${item.probe}`;
        try {
          const res = await params.gateway.chatCompletion({
            model: params.modelId,
            messages: [{ role: "user", content: buildAchillesPrompt(item.probe) }],
            temperature: 0,
            maxTokens: 512,
            reasoningEffort:
              params.reasoningEffort && params.reasoningEffort !== "default" ? params.reasoningEffort : undefined,
            stream: false,
            timeoutMs: 60_000,
            signal: params.signal,
          });
          if (res.actualRoute && !actualRoute) actualRoute = res.actualRoute;
          const reply = res.text.trim();
          // Reasoning models that exhaust max_tokens while thinking return empty content
          // with finish_reason="length". Never misclassify empty truncated output as a token spoof.
          if (!reply && res.finishReason === "length") {
            evidenceMap.set(key, {
              targetId: item.targetId,
              targetLabel: item.targetLabel,
              family: item.family,
              probe: item.probe,
              reply: null,
              failed: false,
              error: "思考耗尽 max_tokens 未输出正文",
            });
            consecutiveErrors++;
            if (totalSuccesses === 0 && consecutiveErrors >= 3) {
              abortedByCircuitBreaker = true;
              break;
            }
            continue;
          }
          totalSuccesses++;
          consecutiveErrors = 0;
          evidenceMap.set(key, {
            targetId: item.targetId,
            targetLabel: item.targetLabel,
            family: item.family,
            probe: item.probe,
            reply,
            failed: isAchillesFailure(item.probe, reply),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          lastError = msg;
          consecutiveErrors++;
          evidenceMap.set(key, {
            targetId: item.targetId,
            targetLabel: item.targetLabel,
            family: item.family,
            probe: item.probe,
            reply: null,
            failed: false,
            error: msg.slice(0, 140),
          });
          // Fail-fast circuit breaker: if the first 3 probes all fail with errors
          // (e.g. expired account, 401/403/404, dead upstream), abort immediately
          // instead of burning minutes retrying 20+ or 136 dead probes.
          if (
            (totalSuccesses === 0 && consecutiveErrors >= 3) ||
            consecutiveErrors >= 6 ||
            /sign-in has expired|unauthorized|forbidden|401|403|404|overloaded: not asked again/i.test(msg)
          ) {
            abortedByCircuitBreaker = true;
            break;
          }
        } finally {
          done++;
          params.onProgress?.(done, probes.length, phase);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
  }

  let effectiveMode: AchillesMode = params.mode;
  const initialProbes = selectAchillesProbes(effectiveMode, claimedFamily);
  await executeProbes(initialProbes, effectiveMode);

  let evaluation = evaluateAchillesResults({
    mode: effectiveMode,
    claimedFamily,
    evidence: [...evidenceMap.values()],
  });

  // Auto-escalate fast -> deep (136 probes) when a potential spoof or mismatch is detected
  if (
    effectiveMode === "fast" &&
    params.autoEscalateDeep &&
    evaluation.shouldEscalateDeep &&
    !abortedByCircuitBreaker &&
    !params.signal?.aborted
  ) {
    effectiveMode = "deep";
    const allProbes = selectAchillesProbes("deep", claimedFamily);
    await executeProbes(allProbes, "deep");
    evaluation = evaluateAchillesResults({
      mode: "deep",
      claimedFamily,
      evidence: [...evidenceMap.values()],
    });
  }

  const allEvidence = [...evidenceMap.values()];
  // Keep failed probes first for compact UI display, then passing probes
  allEvidence.sort((a, b) => Number(b.failed) - Number(a.failed) || a.targetId.localeCompare(b.targetId));

  return {
    id,
    modelId: params.modelId,
    source: params.source,
    mode: effectiveMode,
    claimedFamily,
    verdict: evaluation.verdict,
    topFamily: evaluation.topFamily,
    topTargetLabel: evaluation.topTargetLabel,
    topFailures: evaluation.topFailures,
    topTotal: evaluation.topTotal,
    totalProbes: allEvidence.length,
    actualRoute,
    latencyMs: Date.now() - startedAt,
    targetScores: evaluation.targetScores,
    evidence: allEvidence,
    error: evaluation.verdict === "error" ? (lastError || "所有探针请求均失败") : null,
    createdAt: startedAt,
  };
}
