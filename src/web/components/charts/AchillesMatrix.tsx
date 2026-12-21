import React from "react";
import type { AchillesRunRecord, AchillesTargetScore } from "../../../shared/types.ts";

interface AchillesMatrixProps {
  targets: AchillesTargetScore[];
  latestRun?: AchillesRunRecord | null;
}

export default function AchillesMatrix({ targets, latestRun }: AchillesMatrixProps) {
  // Collapse multiple sub-targets of the same family (e.g., Qwen 2.5/3 + Qwen 3.5) keeping worst failure rate
  const byFamily = new Map<string, { family: string; failures: number; tested: number; label: string }>();
  for (const t of targets) {
    if (t.tested === 0) continue;
    const prev = byFamily.get(t.family);
    const rate = t.failures / t.tested;
    if (!prev || rate > prev.failures / prev.tested || (rate === prev.failures / prev.tested && t.failures > prev.failures)) {
      byFamily.set(t.family, {
        family: t.family,
        failures: t.failures,
        tested: t.tested,
        label: t.targetLabel,
      });
    }
  }

  const rows = [...byFamily.values()].sort(
    (a, b) => b.failures / b.tested - a.failures / a.tested || a.family.localeCompare(b.family),
  );

  if (rows.length === 0) {
    return (
      <div className="empty-inline">
        尚未执行血统检测，点击右侧「验血统」排查是否套壳。
      </div>
    );
  }

  const failedEvidence = (latestRun?.evidence ?? []).filter((e) => e.failed);

  return (
    <div className="achilles-matrix">
      <div className="achilles-rows">
        {rows.slice(0, 8).map((row) => {
          const isHot = row.failures >= 3 || (row.tested <= 3 && row.failures >= 2);
          const isWarm = !isHot && row.failures > 0;
          const cellCount = Math.min(8, row.tested);
          const failedCells = Math.min(cellCount, row.failures);

          return (
            <div key={row.family} className="achilles-row">
              <span className="achilles-family" title={row.label}>
                {row.family}
              </span>
              <div className="achilles-cells" aria-label={`${row.family}: ${row.failures} of ${row.tested} failed`}>
                {Array.from({ length: cellCount }).map((_, idx) => {
                  const isFailCell = idx < failedCells;
                  return (
                    <span
                      key={idx}
                      className={`achilles-cell ${isFailCell ? (isHot ? "fail-hot" : "fail-warm") : "pass"}`}
                    />
                  );
                })}
              </div>
              <span
                className={`achilles-ratio ${isHot ? "tone-danger" : isWarm ? "tone-warn" : "tone-ok"}`}
              >
                {row.failures}/{row.tested}
              </span>
            </div>
          );
        })}
      </div>

      {failedEvidence.length > 0 && (
        <details className="evidence-disclosure">
          <summary>查看 {failedEvidence.length} 条翻车探针原话对照</summary>
          <div className="code-block" style={{ marginTop: 8 }}>
            {failedEvidence
              .slice(0, 14)
              .map((e) => `[${e.targetLabel}] «${e.probe}»  ->  ${JSON.stringify(e.reply)}`)
              .join("\n")}
          </div>
        </details>
      )}
    </div>
  );
}
