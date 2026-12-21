import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ModelHealthRow,
  PelicanRunDetail,
  PelicanRunRecord,
} from "../../../shared/types.ts";
import { api } from "../../api.ts";
import { buildPreviewSrcDoc, formatTime, scoreColor, seriesColor } from "../../utils.ts";
import ScorePopover from "../ScorePopover.tsx";

export type ChartViewMode = "focus" | "compare";
export type TimeWindow = "24h" | "7d" | "30d" | "all";

interface PulseCurveChartProps {
  mode: ChartViewMode;
  timeWindow: TimeWindow;
  rows: ModelHealthRow[];
  focusedRow: ModelHealthRow | null;
  focusedRuns: PelicanRunRecord[];
  globalMinScore: number | null;
  dropPercentThreshold?: number;
  diffMode: boolean;
  diffIds: string[];
  highlightedModelId?: string | null;
  onHoverModel?: (modelId: string | null) => void;
  onSelectRun: (runId: string) => void;
  onFocusModel: (modelId: string) => void;
}

function buildSpline(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const dx = (p1.x - p0.x) * 0.42;
    d += ` C${(p0.x + dx).toFixed(1)},${p0.y.toFixed(1)} ${(p1.x - dx).toFixed(1)},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  return d;
}

function windowCutoff(win: TimeWindow): number {
  const now = Date.now();
  if (win === "24h") return now - 24 * 3_600_000;
  if (win === "7d") return now - 7 * 86_400_000;
  if (win === "30d") return now - 30 * 86_400_000;
  return 0;
}

export default function PulseCurveChart(props: PulseCurveChartProps) {
  const { mode, timeWindow, rows, focusedRow, focusedRuns, globalMinScore, diffMode, diffIds } = props;

  const detailCache = useRef<Map<string, PelicanRunDetail>>(new Map());
  const [hovered, setHovered] = useState<{
    id: string;
    modelName: string;
    score: number | null;
    createdAt: number;
    judgeModel: string | null;
    hasArtwork: boolean;
    xPct: number;
    xSvg: number;
    ySvg: number;
    color: string;
  } | null>(null);
  const [hoveredDetail, setHoveredDetail] = useState<PelicanRunDetail | null>(null);
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(new Set());
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = (delayMs = 150) => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(null);
      props.onHoverModel?.(null);
    }, delayMs);
  };

  useEffect(() => () => cancelClose(), []);

  const cutoff = useMemo(() => windowCutoff(timeWindow), [timeWindow]);

  const loadHoverDetail = async (id: string, hasArtwork: boolean) => {
    if (!hasArtwork) {
      setHoveredDetail(null);
      return;
    }
    const cached = detailCache.current.get(id);
    if (cached) {
      setHoveredDetail(cached);
      return;
    }
    try {
      const fresh = await api.pelicanDetail(id);
      detailCache.current.set(id, fresh);
      setHoveredDetail(fresh);
    } catch {
      setHoveredDetail(null);
    }
  };

  const hasFailedInFocus = useMemo(
    () => mode === "focus" && focusedRuns.some((r) => r.createdAt >= cutoff && r.totalScore === null),
    [mode, focusedRuns, cutoff],
  );
  const chartW = 860;
  const chartH = mode === "focus" ? (hasFailedInFocus ? 184 : 174) : 254;
  const padL = 36;
  const padR = mode === "focus" ? 78 : globalMinScore !== null ? 74 : 28;
  const padT = hasFailedInFocus ? 26 : 14;
  const padB = 26;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const innerPadX = mode === "focus" ? 44 : 22;
  const innerPlotW = Math.max(40, plotW - innerPadX * 2);

  const yOf = (score: number) => padT + (1 - Math.max(0, Math.min(100, score)) / 100) * plotH;

  const compareSeries = useMemo(() => {
    return rows.map((row, idx) => {
      const pts = row.sparkline
        .filter((p) => p.score !== null && p.createdAt >= cutoff)
        .map((p) => ({
          id: p.id,
          score: p.score as number,
          createdAt: p.createdAt,
          judgeModel: p.judgeModel,
          hasArtwork: p.hasArtwork,
        }));
      return { row, color: seriesColor(idx), pts };
    });
  }, [rows, cutoff]);

  const multiPointSeriesCount = useMemo(
    () => compareSeries.filter((s) => s.pts.length >= 2).length,
    [compareSeries],
  );

  const focusPoints = useMemo(() => {
    const chrono = [...focusedRuns].reverse().filter((r) => r.createdAt >= cutoff);
    if (chrono.length === 0) return [];
    const scored = chrono.filter((r) => r.totalScore !== null);
    const minT = chrono[0].createdAt;
    const maxT = chrono[chrono.length - 1].createdAt;
    const spanT = maxT - minT;
    const useTimeScale = spanT >= 3_600_000;

    return chrono.map((run, idx) => {
      const x =
        chrono.length === 1
          ? padL + innerPadX + innerPlotW * 0.65
          : useTimeScale
            ? padL + innerPadX + ((run.createdAt - minT) / spanT) * innerPlotW
            : padL + innerPadX + (idx / (chrono.length - 1)) * innerPlotW;
      const isFailed = run.totalScore === null;
      const y = isFailed ? padT + plotH - 2 : yOf(run.totalScore as number);
      const prevScoredIdx = scored.findIndex((s) => s.id === run.id) - 1;
      const prevJudge = prevScoredIdx >= 0 ? scored[prevScoredIdx].judgeModel : run.judgeModel;
      const judgeChanged =
        !isFailed &&
        prevScoredIdx >= 0 &&
        Boolean(run.judgeModel) &&
        Boolean(prevJudge) &&
        run.judgeModel !== prevJudge;
      return { run, x, y, xPct: (x / chartW) * 100, judgeChanged };
    });
  }, [focusedRuns, cutoff]);

  const focusColor = useMemo(() => {
    const idx = rows.findIndex((r) => r.modelId === focusedRow?.modelId);
    return seriesColor(idx >= 0 ? idx : 0);
  }, [rows, focusedRow]);

  // === COMPARE MODE: CLEAN RANKED BARS (UNTIL >=2 MODELS HAVE MULTI-POINT TRAJECTORIES) ===
  if (mode === "compare" && multiPointSeriesCount < 2) {
    const ranked = [...rows]
      .map((row, idx) => ({ row, color: seriesColor(idx) }))
      .sort((a, b) => (b.row.latestScore ?? -1) - (a.row.latestScore ?? -1));

    return (
      <div className="compare-bars-clean">
        {ranked.map(({ row, color }) => {
          const score = row.latestScore;
          return (
            <div
              key={row.modelId}
              className="compare-bar-row"
              onClick={() => props.onFocusModel(row.modelId)}
            >
              <div className="compare-bar-meta">
                <span className="series-dot" style={{ background: color }} />
                <div style={{ minWidth: 0 }}>
                  <div className="compare-bar-name">{row.displayName}</div>
                  <div className="compare-bar-sub">{row.provider}</div>
                </div>
              </div>
              <div className="compare-bar-track">
                {score !== null ? (
                  <div
                    className="compare-bar-fill"
                    style={{ width: `${score}%`, background: color }}
                  />
                ) : (
                  <span className="compare-bar-pending">待检测</span>
                )}
              </div>
              <div className="compare-bar-score-cell" onClick={(e) => e.stopPropagation()}>
                <ScorePopover
                  score={score}
                  subScores={row.latestSubScores}
                  judgeModel={row.latestJudgeModel}
                  judgeMode={row.latestJudgeMode}
                  size="inline"
                  align="right"
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  // === COMPARE MODE: MULTI-MODEL OVERLAY SPLINE ===
  if (mode === "compare") {
    const visibleSeries = compareSeries.filter((s) => !hiddenModels.has(s.row.modelId) && s.pts.length > 0);
    const allTs = visibleSeries.flatMap((s) => s.pts.map((p) => p.createdAt));
    const minT = Math.min(...allTs);
    const maxT = Math.max(...allTs);
    const spanT = Math.max(1, maxT - minT);

    const xTime = (t: number) =>
      maxT === minT
        ? padL + innerPadX + innerPlotW * 0.5
        : padL + innerPadX + ((t - minT) / spanT) * innerPlotW;

    const toggleSeries = (id: string) => {
      setHiddenModels((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    return (
      <div className="chart-stage">
        <div className="series-legend">
          {compareSeries.map(({ row, color }) => {
            const off = hiddenModels.has(row.modelId);
            return (
              <button
                key={row.modelId}
                type="button"
                className={`legend-item ${off ? "off" : ""}`}
                onClick={() => toggleSeries(row.modelId)}
              >
                <span className="series-dot" style={{ background: off ? "var(--muted)" : color }} />
                <span>{row.displayName}</span>
                <strong style={{ fontVariantNumeric: "tabular-nums" }}>{row.latestScore ?? "—"}</strong>
              </button>
            );
          })}
          <span className="legend-hint">悬停节点预览鹈鹕实画</span>
        </div>

        <div
          className="chart-canvas-wrap"
          onMouseLeave={() => scheduleClose(60)}
        >
          <svg viewBox={`0 0 ${chartW} ${chartH}`} className="pulse-svg">
            {[0, 50, 100].map((v) => {
              const y = yOf(v);
              return (
                <g key={v}>
                  <line x1={padL} x2={chartW - padR} y1={y} y2={y} stroke="var(--grid-line)" strokeWidth="1" />
                  <text
                    x={padL - 10}
                    y={y + 4}
                    textAnchor="end"
                    fontSize="11.5"
                    fill="var(--muted)"
                    style={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    {v}
                  </text>
                </g>
              );
            })}

            {/* Optional global fixed floor line (only drawn if user explicitly enables it) */}
            {globalMinScore !== null && (
              <>
                <rect
                  x={padL}
                  y={yOf(globalMinScore)}
                  width={plotW}
                  height={Math.max(0, yOf(0) - yOf(globalMinScore))}
                  fill="var(--danger)"
                  fillOpacity="0.035"
                />
                <line
                  x1={padL}
                  x2={chartW - padR}
                  y1={yOf(globalMinScore)}
                  y2={yOf(globalMinScore)}
                  stroke="var(--danger)"
                  strokeOpacity="0.46"
                  strokeDasharray="3 4"
                />
                <text
                  x={chartW - padR + 8}
                  y={yOf(globalMinScore) + 4}
                  fontSize="11"
                  fill="var(--danger)"
                  opacity="0.82"
                  fontWeight="600"
                >
                  下限 {globalMinScore}
                </text>
              </>
            )}

            {hovered && (
              <line
                x1={hovered.xSvg}
                x2={hovered.xSvg}
                y1={padT}
                y2={chartH - padB}
                stroke="var(--border-strong)"
                strokeDasharray="2 3"
              />
            )}

            {visibleSeries.map(({ row, color, pts }) => {
              const coords = pts.map((p) => ({ ...p, x: xTime(p.createdAt), y: yOf(p.score) }));
              const d = buildSpline(coords);
              const isDimmed =
                Boolean(props.highlightedModelId) && props.highlightedModelId !== row.modelId;
              const isFocused = props.highlightedModelId === row.modelId;
              return (
                <g key={row.modelId} opacity={isDimmed ? 0.18 : 1} style={{ transition: "opacity 160ms ease" }}>
                  {coords.length >= 2 && (
                    <path
                      d={d}
                      fill="none"
                      stroke={color}
                      strokeWidth={isFocused ? "3" : "2.2"}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                  {coords.map((p) => (
                    <g
                      key={p.id}
                      style={{ cursor: "pointer" }}
                      onMouseEnter={() => {
                        cancelClose();
                        props.onHoverModel?.(row.modelId);
                        setHovered({
                          id: p.id,
                          modelName: row.displayName,
                          score: p.score,
                          createdAt: p.createdAt,
                          judgeModel: p.judgeModel,
                          hasArtwork: p.hasArtwork,
                          xPct: (p.x / chartW) * 100,
                          xSvg: p.x,
                          ySvg: p.y,
                          color,
                        });
                        void loadHoverDetail(p.id, p.hasArtwork);
                      }}
                      onMouseLeave={() => scheduleClose(160)}
                      onClick={() => {
                        cancelClose();
                        setHovered(null);
                        props.onSelectRun(p.id);
                      }}
                    >
                      <circle cx={p.x} cy={p.y} r="13" fill="transparent" />
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={hovered?.id === p.id ? 6 : 4}
                        fill={color}
                        stroke="var(--canvas)"
                        strokeWidth="2"
                      />
                    </g>
                  ))}
                </g>
              );
            })}

            {allTs.length > 0 &&
              (() => {
                const multiDay = maxT - minT > 24 * 3_600_000;
                const fmtAxis = (ts: number) => {
                  const d = new Date(ts);
                  if (multiDay) {
                    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                  }
                  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
                };
                const ticks: Array<{ key: string; x: number; label: string; anchor: "start" | "middle" | "end" }> = [
                  { key: "min", x: padL + innerPadX, label: fmtAxis(minT), anchor: "start" },
                ];
                if (maxT > minT + 12 * 3_600_000) {
                  const steps = 4;
                  for (let i = 1; i <= steps; i++) {
                    const t = minT + ((maxT - minT) * i) / (steps + 1);
                    ticks.push({ key: `mid-${i}`, x: xTime(t), label: fmtAxis(t), anchor: "middle" });
                  }
                }
                if (maxT !== minT) {
                  ticks.push({ key: "max", x: chartW - padR - innerPadX, label: fmtAxis(maxT), anchor: "end" });
                }
                return ticks.map((t) => (
                  <text
                    key={t.key}
                    x={t.x}
                    y={chartH - 6}
                    textAnchor={t.anchor}
                    fontSize="11.5"
                    fill="var(--muted)"
                    style={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    {t.label}
                  </text>
                ));
              })()}
          </svg>

          {hovered && (
            <div
              key={hovered.id}
              className="chart-tooltip"
              role="button"
              tabIndex={0}
              style={{
                left: hovered.xPct > 58 ? "auto" : `calc(${hovered.xPct}% + 24px)`,
                right: hovered.xPct > 58 ? `calc(${100 - hovered.xPct}% + 24px)` : "auto",
                top: 8,
              }}
              onMouseEnter={cancelClose}
              onMouseLeave={() => scheduleClose(80)}
              onClick={() => {
                cancelClose();
                const id = hovered.id;
                setHovered(null);
                props.onSelectRun(id);
              }}
            >
              <div className="hover-compact-head">
                <span className="series-dot" style={{ background: hovered.color }} />
                <strong className="tooltip-model">{hovered.modelName}</strong>
                <span className="hover-compact-score" style={{ color: scoreColor(hovered.score) }}>
                  {hovered.score ?? "失败"}
                </span>
              </div>
              {hoveredDetail?.id === hovered.id && hoveredDetail.artworkCode && hoveredDetail.artworkKind ? (
                <iframe
                  key={hoveredDetail.id}
                  className="mini-preview-frame"
                  sandbox="allow-scripts"
                  title="Mini Pelican"
                  srcDoc={buildPreviewSrcDoc(hoveredDetail.artworkKind, hoveredDetail.artworkCode)}
                />
              ) : (
                <div className="tooltip-empty">
                  {hovered.hasArtwork ? "加载动画缩略预览…" : "本次未生成完整动画"}
                </div>
              )}
              <div className="tooltip-foot">
                <span>{formatTime(hovered.createdAt)}</span>
                <span className="tooltip-cta">点击查看 4 帧取证</span>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // === SINGLE MODEL FOCUS CURVE ===
  const scoredFocus = focusPoints.filter((p) => p.run.totalScore !== null);
  const linePath = scoredFocus.length >= 2 ? buildSpline(scoredFocus) : "";
  const areaPath =
    scoredFocus.length >= 2
      ? `${linePath} L${scoredFocus[scoredFocus.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${scoredFocus[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : "";
  const areaGradId = `pulse-area-${focusColor.replace(/[^a-z0-9]/gi, "")}`;

  if (focusPoints.length === 0) {
    return (
      <div className="chart-empty-canvas">
        <div className="chart-empty-title">暂无智力采样记录</div>
        <div className="muted">点击右上角「测智力」，记录该模型的首个智分基线。</div>
      </div>
    );
  }

  return (
    <div className="chart-stage">
      <div className="chart-canvas-wrap" onMouseLeave={() => setHovered(null)}>
        <svg viewBox={`0 0 ${chartW} ${chartH}`} className="pulse-svg">
          <defs>
            <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={focusColor} stopOpacity="0.2" />
              <stop offset="100%" stopColor={focusColor} stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {[0, 50, 100].map((v) => {
            const y = yOf(v);
            return (
              <g key={v}>
                <line x1={padL} x2={chartW - padR} y1={y} y2={y} stroke="var(--grid-line)" strokeWidth="1" />
                <text
                  x={padL - 10}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="11.5"
                  fill="var(--muted)"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {v}
                </text>
              </g>
            );
          })}

          {scoredFocus.length >= 2 &&
            focusedRow &&
            focusedRow.baselineP25 !== null &&
            focusedRow.baselineP75 !== null && (
              <rect
                x={padL}
                width={plotW}
                y={yOf(focusedRow.baselineP75)}
                height={Math.max(4, yOf(focusedRow.baselineP25) - yOf(focusedRow.baselineP75))}
                fill={focusColor}
                fillOpacity="0.07"
              />
            )}

          {(() => {
            const hasBaseline = Boolean(focusedRow && focusedRow.baseline7d !== null && scoredFocus.length >= 2);
            const warnThreshold = focusedRow?.effectiveWarningThreshold ?? null;
            const warnSource = focusedRow?.warningThresholdSource ?? null;
            const warnLabel =
              warnThreshold === null
                ? null
                : warnSource === "custom"
                  ? `自定义 ${warnThreshold}`
                  : warnSource === "adaptive"
                    ? `预警 ${warnThreshold}`
                    : `下限 ${warnThreshold}`;

            const redY = warnThreshold !== null ? yOf(warnThreshold) : null;
            const baseY =
              hasBaseline && focusedRow && focusedRow.baseline7d !== null
                ? yOf(focusedRow.baseline7d)
                : null;
            let redLabelY = redY !== null ? redY + 4 : 0;
            let baseLabelY = baseY !== null ? baseY + 4 : 0;
            if (baseY !== null && redY !== null && Math.abs(baseY - redY) < 22) {
              const midY = (redY + baseY) / 2;
              if (redY <= baseY) {
                redLabelY = midY - 9;
                baseLabelY = midY + 14;
              } else {
                baseLabelY = midY - 9;
                redLabelY = midY + 14;
              }
            }
            const hasFailedRuns = focusPoints.some((p) => p.run.totalScore === null);

            return (
              <>
                {redY !== null && (scoredFocus.length >= 2 || warnSource === "custom") && (
                  <rect
                    x={padL}
                    y={redY}
                    width={plotW}
                    height={Math.max(0, yOf(0) - redY)}
                    fill="var(--danger)"
                    fillOpacity="0.035"
                  />
                )}

                {hasBaseline && baseY !== null && focusedRow && (
                  <g>
                    <line
                      x1={padL}
                      x2={chartW - padR}
                      y1={baseY}
                      y2={baseY}
                      stroke={focusColor}
                      strokeOpacity="0.45"
                      strokeWidth="1.2"
                      strokeDasharray="4 4"
                    />
                    <text
                      x={chartW - padR + 8}
                      y={baseLabelY}
                      fontSize="11"
                      fill={focusColor}
                      fontWeight="600"
                    >
                      基线 {focusedRow.baseline7d}
                    </text>
                  </g>
                )}

                {redY !== null && warnLabel && (
                  <g>
                    <line
                      x1={padL}
                      x2={chartW - padR}
                      y1={redY}
                      y2={redY}
                      stroke="var(--danger)"
                      strokeOpacity="0.48"
                      strokeDasharray="3 4"
                    />
                    <text
                      x={chartW - padR + 8}
                      y={redLabelY}
                      fontSize="11"
                      fill="var(--danger)"
                      opacity="0.86"
                      fontWeight="600"
                    >
                      {warnLabel}
                    </text>
                  </g>
                )}

                {hasFailedRuns && (
                  <g transform={`translate(${chartW - padR - 86}, 9)`}>
                    <circle cx="0" cy="0" r="3.4" fill="var(--canvas)" stroke="var(--danger)" strokeWidth="1.6" />
                    <text x="8" y="3.5" fontSize="11" fill="var(--muted)">
                      失败/超时记录
                    </text>
                  </g>
                )}
              </>
            );
          })()}

          {focusPoints
            .filter((p) => p.judgeChanged)
            .map((p) => (
              <g key={`jc-${p.run.id}`}>
                <line
                  x1={p.x}
                  x2={p.x}
                  y1={padT}
                  y2={chartH - padB}
                  stroke="var(--warn)"
                  strokeWidth="1.1"
                  strokeDasharray="3 3"
                />
                <text x={p.x + 5} y={padT + 11} fontSize="10.5" fill="var(--warn)" fontWeight="600">
                  切换裁判
                </text>
              </g>
            ))}

          {scoredFocus.length === 1 && (
            <g>
              <line
                x1={padL}
                x2={chartW - padR}
                y1={scoredFocus[0].y}
                y2={scoredFocus[0].y}
                stroke={focusColor}
                strokeOpacity="0.24"
                strokeDasharray="4 4"
              />
              <circle cx={scoredFocus[0].x} cy={scoredFocus[0].y} r="13" fill={focusColor} fillOpacity="0.12" />
            </g>
          )}

          {areaPath && <path d={areaPath} fill={`url(#${areaGradId})`} />}
          {linePath && (
            <path
              d={linePath}
              fill="none"
              stroke={focusColor}
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {hovered && (
            <line
              x1={hovered.xSvg}
              x2={hovered.xSvg}
              y1={padT}
              y2={chartH - padB}
              stroke="var(--border-strong)"
              strokeDasharray="2 3"
            />
          )}

          {focusPoints.map((p) => {
            const isFailed = p.run.totalScore === null;
            const diffIdx = diffIds.indexOf(p.run.id);
            const isHover = hovered?.id === p.run.id;
            return (
              <g
                key={p.run.id}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => {
                  cancelClose();
                  setHovered({
                    id: p.run.id,
                    modelName: focusedRow?.displayName || p.run.modelId,
                    score: p.run.totalScore,
                    createdAt: p.run.createdAt,
                    judgeModel: p.run.judgeModel,
                    hasArtwork: p.run.hasArtwork,
                    xPct: p.xPct,
                    xSvg: p.x,
                    ySvg: p.y,
                    color: focusColor,
                  });
                  void loadHoverDetail(p.run.id, p.run.hasArtwork);
                }}
                onMouseLeave={() => scheduleClose(160)}
                onClick={() => {
                  cancelClose();
                  setHovered(null);
                  props.onSelectRun(p.run.id);
                }}
              >
                <circle cx={p.x} cy={p.y} r="15" fill="transparent" />
                {diffIdx !== -1 && (
                  <>
                    <circle cx={p.x} cy={p.y} r="10.5" fill="none" stroke="var(--warn)" strokeWidth="2.2" />
                    <text
                      x={p.x}
                      y={p.y - 14}
                      textAnchor="middle"
                      fontSize="10.5"
                      fontWeight="700"
                      fill="var(--warn)"
                    >
                      {diffIdx === 0 ? "A" : "B"}
                    </text>
                  </>
                )}
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={isHover ? 6.5 : isFailed ? 3.5 : 4.8}
                  fill={isFailed ? "var(--canvas)" : focusColor}
                  stroke={isFailed ? "var(--danger)" : "var(--canvas)"}
                  strokeWidth={isFailed ? "1.6" : "2.2"}
                  opacity={isFailed ? 0.7 : 1}
                />
              </g>
            );
          })}

          {(() => {
            if (focusPoints.length === 0) return null;
            const first = focusPoints[0];
            const last = focusPoints[focusPoints.length - 1];
            const mid = focusPoints[Math.floor((focusPoints.length - 1) / 2)];
            const ticks: Array<{ key: string; x: number; label: string; anchor: "start" | "middle" | "end" }> = [
              {
                key: `first-${first.run.id}`,
                x: first.x,
                label: formatTime(first.run.createdAt),
                anchor: "middle",
              },
            ];
            if (focusPoints.length >= 3 && mid.x - first.x >= 115 && last.x - mid.x >= 115) {
              ticks.push({
                key: `mid-${mid.run.id}`,
                x: mid.x,
                label: formatTime(mid.run.createdAt),
                anchor: "middle",
              });
            }
            if (focusPoints.length >= 2 && last.x - first.x >= 96) {
              ticks.push({
                key: `last-${last.run.id}`,
                x: last.x,
                label: formatTime(last.run.createdAt),
                anchor: "middle",
              });
            }
            return ticks.map((t) => (
              <text
                key={t.key}
                x={t.x}
                y={chartH - 8}
                textAnchor={t.anchor}
                fontSize="11.5"
                fill="var(--muted)"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {t.label}
              </text>
            ));
          })()}
        </svg>

        {hovered && (
          <div
            key={hovered.id}
            className="chart-tooltip"
            role="button"
            tabIndex={0}
            style={{
              left: hovered.xPct > 58 ? "auto" : `calc(${hovered.xPct}% + 20px)`,
              right: hovered.xPct > 58 ? `calc(${100 - hovered.xPct}% + 20px)` : "auto",
              top: 8,
            }}
            onMouseEnter={cancelClose}
            onMouseLeave={() => scheduleClose(80)}
            onClick={() => {
              cancelClose();
              const id = hovered.id;
              setHovered(null);
              props.onSelectRun(id);
            }}
          >
            <div className="hover-compact-head">
              <strong className="tooltip-model">{formatTime(hovered.createdAt)}</strong>
              <span className="hover-compact-score" style={{ color: scoreColor(hovered.score) }}>
                {hovered.score === null ? "失败" : hovered.score}
              </span>
            </div>
            {hoveredDetail?.id === hovered.id && hoveredDetail.artworkCode && hoveredDetail.artworkKind ? (
              <iframe
                key={hoveredDetail.id}
                className="mini-preview-frame"
                sandbox="allow-scripts"
                title="Mini Pelican Preview"
                srcDoc={buildPreviewSrcDoc(hoveredDetail.artworkKind, hoveredDetail.artworkCode)}
              />
            ) : (
              <div className="tooltip-empty">
                {hovered.hasArtwork ? "加载动画缩略预览…" : "本次未生成完整动画"}
              </div>
            )}
            <div className="tooltip-foot">
              <span>{hovered.judgeModel ? hovered.judgeModel.split("/").pop() : "视觉取证"}</span>
              <span className="tooltip-cta">{diffMode ? "选为对比节点" : "点击查看 4 帧取证"}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
