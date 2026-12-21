import React, { useMemo } from "react";
import type { ActiveJobState, ModelHealthRow } from "../../shared/types.ts";
import { formatRelative, seriesColor, verdictMeta } from "../utils.ts";
import AreaSparkline from "./charts/AreaSparkline.tsx";
import { IconShield, IconStop, IconZap } from "./Icons.tsx";
import ScorePopover from "./ScorePopover.tsx";

interface ModelMatrixProps {
  rows: ModelHealthRow[];
  job: ActiveJobState;
  highlightedModelId: string | null;
  onHoverModel: (modelId: string | null) => void;
  onFocusModel: (modelId: string) => void;
  onRunPelican: (modelId: string) => Promise<void>;
  onRunAchilles: (modelId: string) => Promise<void>;
  onCancelModel: (modelId: string) => Promise<void>;
  onRemoveModel: (modelId: string) => Promise<void>;
}

export default function ModelMatrix(props: ModelMatrixProps) {
  const { rows, job, highlightedModelId, onHoverModel } = props;

  const ordered = useMemo(() => {
    const withMeta = rows.map((row, idx) => ({ row, color: seriesColor(idx) }));
    const urgency = (r: ModelHealthRow) =>
      r.productionStatus === "spoof" || r.productionStatus === "degraded" ? 0 : 1;
    return withMeta.sort((a, b) => {
      const ua = urgency(a.row);
      const ub = urgency(b.row);
      if (ua !== ub) return ua - ub;
      return (b.row.latestScore ?? -1) - (a.row.latestScore ?? -1);
    });
  }, [rows]);

  return (
    <section className="matrix-section">
      <div className="matrix-head">
        <h2>监控模型</h2>
        <span className="muted">{rows.length} 个在监</span>
      </div>

      <div className="matrix-table" onMouseLeave={() => onHoverModel(null)}>
        <div className="matrix-col-headers">
          <span>模型</span>
          <span>智分与趋势</span>
          <span>血统真伪</span>
          <span style={{ textAlign: "right" }}>独立检测</span>
        </div>

        {ordered.map(({ row, color }) => {
          const task = job.tasks?.[row.modelId];
          const isRunning = Boolean(task);
          const isHighlighted = highlightedModelId === row.modelId;
          const isAlert =
            row.productionStatus === "spoof" || row.productionStatus === "degraded";
          const vm = verdictMeta(
            row.latestVerdict,
            row.suspectedFamily || row.claimedFamily,
          );
          const sparkPoints = row.sparkline.filter((p) => p.score !== null);

          return (
            <div
              key={row.modelId}
              className={`matrix-row ${isHighlighted ? "highlighted" : ""} ${isAlert ? "alert" : ""} ${isRunning ? "running" : ""}`}
              onMouseEnter={() => onHoverModel(row.modelId)}
              onClick={() => props.onFocusModel(row.modelId)}
            >
              {/* Col 1: Identity */}
              <div className="matrix-cell-identity">
                <span
                  className="series-dot"
                  style={{
                    background: color,
                    boxShadow: isHighlighted
                      ? `0 0 0 4px color-mix(in srgb, ${color} 26%, transparent)`
                      : "none",
                  }}
                />
                <div className="matrix-name-wrap">
                  <span className="matrix-name">{row.displayName}</span>
                  <span className="matrix-sub">
                    {row.provider}
                    {row.latestPelicanAt ? ` · ${formatRelative(row.latestPelicanAt)}` : " · 待首测"}
                  </span>
                </div>
              </div>

              {/* Col 2: Score (Hoverable for 5-dim ScorePopover) + Adaptive % Delta + Sparkline */}
              <div className="matrix-cell-score" onClick={(e) => e.stopPropagation()}>
                {(() => {
                  const showPctDelta = row.baselineReady && row.deltaPercentFromBaseline !== null;
                  const showCustomBreach =
                    !showPctDelta &&
                    row.customMinScore !== null &&
                    row.latestScore !== null &&
                    row.latestScore < row.customMinScore;
                  const hasDeltaBadge = showPctDelta || showCustomBreach;
                  return (
                    <>
                      <div className={`matrix-score-num ${hasDeltaBadge ? "has-delta" : ""}`}>
                        <ScorePopover
                          score={row.latestScore}
                          subScores={row.latestSubScores}
                          judgeModel={row.latestJudgeModel}
                          judgeMode={row.latestJudgeMode}
                          size="inline"
                          align="left"
                          placement="auto"
                        />
                        {showPctDelta && row.deltaPercentFromBaseline !== null ? (
                          <span
                            className={`matrix-delta ${row.deltaPercentFromBaseline >= 0 ? "up" : "down"}`}
                            title={`较自身基线 ${row.baseline7d} 分（${row.deltaFromBaseline !== null && row.deltaFromBaseline >= 0 ? "+" : ""}${row.deltaFromBaseline ?? 0} 分）`}
                          >
                            {row.deltaPercentFromBaseline >= 0
                              ? `+${row.deltaPercentFromBaseline}%`
                              : `${row.deltaPercentFromBaseline}%`}
                          </span>
                        ) : showCustomBreach ? (
                          <span
                            className="matrix-delta down"
                            title={`低于该模型自定义阈值 ${row.customMinScore} 分`}
                          >
                            &lt;{row.customMinScore}
                          </span>
                        ) : null}
                      </div>
                      <div className="matrix-spark">
                        {sparkPoints.length >= 2 ? (
                          <AreaSparkline points={sparkPoints} color={color} width={64} height={22} />
                        ) : row.latestScore !== null ? (
                          row.customMinScore !== null ? (
                            <span className="spark-first-tag" title={`专属下限 ${row.customMinScore} 分`}>
                              下限 {row.customMinScore}
                            </span>
                          ) : !row.baselineReady ? (
                            <span className="spark-first-tag" title={row.productionReason}>
                              {row.sampleCount7d >= row.baselineMinSamples
                                ? "基线已建"
                                : `基线 ${row.sampleCount7d}/${row.baselineMinSamples}`}
                            </span>
                          ) : (
                            <span className="spark-first-tag">首测基准</span>
                          )
                        ) : (
                          <span className="spark-first-tag">待测</span>
                        )}
                      </div>
                    </>
                  );
                })()}
              </div>

              {/* Col 3: Authenticity Verdict */}
              <div className="matrix-cell-verdict">
                <span className={`inline-status ${vm.tone}`}>
                  <span className={`status-dot sm ${vm.tone}`} />
                  {vm.shortLabel}
                </span>
              </div>

              {/* Col 4: Per-Model Parallel Actions or Live Progress */}
              <div className="matrix-cell-actions" onClick={(e) => e.stopPropagation()}>
                {isRunning && task ? (
                  <div className="matrix-running-strip">
                    <span className="pulse-dot sm" />
                    <span className="matrix-running-step">
                      {task.status === "queued" ? "排队中" : task.step}
                    </span>
                    <button
                      type="button"
                      className="matrix-stop-btn"
                      title="停止该模型检测"
                      onClick={() => void props.onCancelModel(row.modelId)}
                    >
                      <IconStop size={10} />
                      <span>停止</span>
                    </button>
                  </div>
                ) : (
                  <div className="matrix-btn-group">
                    <button
                      type="button"
                      className="tile-action-btn primary"
                      onClick={() => void props.onRunPelican(row.modelId)}
                    >
                      <IconZap size={13} />
                      <span>测智力</span>
                    </button>
                    <button
                      type="button"
                      className="tile-action-btn"
                      onClick={() => void props.onRunAchilles(row.modelId)}
                    >
                      <IconShield size={13} />
                      <span>验血统</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
