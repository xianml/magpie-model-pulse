import React, { useEffect, useMemo, useRef, useState } from "react";
import type { LatestArtworkPreview, ModelHealthRow } from "../../../shared/types.ts";
import { buildPreviewSrcDoc, formatRelative, scoreColor, seriesColor, verdictMeta } from "../../utils.ts";
import MultiModelRadar from "./MultiModelRadar.tsx";
import PulseCurveChart, { type TimeWindow } from "./PulseCurveChart.tsx";

interface IntelligenceObservatoryProps {
  rows: ModelHealthRow[];
  previews: Record<string, LatestArtworkPreview>;
  globalMinScore: number | null;
  dropPercentThreshold: number;
  timeWindow: TimeWindow;
  highlightedModelId: string | null;
  onHoverModel: (modelId: string | null) => void;
  onTimeWindowChange: (w: TimeWindow) => void;
  onFocusModel: (modelId: string) => void;
  onSelectRun: (runId: string) => void;
}

export default function IntelligenceObservatory(props: IntelligenceObservatoryProps) {
  const {
    rows,
    previews,
    globalMinScore,
    dropPercentThreshold,
    timeWindow,
    highlightedModelId,
    onHoverModel,
    onTimeWindowChange,
    onFocusModel,
    onSelectRun,
  } = props;

  const [lens, setLens] = useState<"pulse" | "radar">("pulse");
  const [hoveredBeaconId, setHoveredBeaconId] = useState<string | null>(null);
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
      setHoveredBeaconId(null);
      onHoverModel(null);
    }, delayMs);
  };

  useEffect(() => () => cancelClose(), []);

  const multiPointSeriesCount = useMemo(() => {
    const cutoff =
      timeWindow === "24h"
        ? Date.now() - 24 * 3_600_000
        : timeWindow === "7d"
          ? Date.now() - 7 * 86_400_000
          : timeWindow === "30d"
            ? Date.now() - 30 * 86_400_000
            : 0;
    return rows.filter((r) => r.sparkline.filter((p) => p.score !== null && p.createdAt >= cutoff).length >= 2).length;
  }, [rows, timeWindow]);

  const spectrumPins = useMemo(() => {
    const scored = rows
      .map((row, idx) => ({ row, color: seriesColor(idx) }))
      .filter((item) => item.row.latestScore !== null)
      .sort((a, b) => (a.row.latestScore as number) - (b.row.latestScore as number));

    const placed: Array<{
      row: ModelHealthRow;
      color: string;
      score: number;
      side: "top" | "bottom";
      tier: number;
    }> = [];
    const lastBySlot: Record<string, number> = {};

    for (const item of scored) {
      const score = item.row.latestScore as number;
      const candidates: Array<{ side: "top" | "bottom"; tier: number }> = [
        { side: "top", tier: 0 },
        { side: "bottom", tier: 0 },
        { side: "top", tier: 1 },
        { side: "bottom", tier: 1 },
      ];
      let chosen = candidates[0];
      for (const c of candidates) {
        const key = `${c.side}-${c.tier}`;
        if (lastBySlot[key] === undefined || score - lastBySlot[key] >= 26) {
          chosen = c;
          break;
        }
      }
      lastBySlot[`${chosen.side}-${chosen.tier}`] = score;
      placed.push({ row: item.row, color: item.color, score, ...chosen });
    }
    return placed;
  }, [rows]);

  const hoveredPin = hoveredBeaconId
    ? spectrumPins.find((p) => p.row.modelId === hoveredBeaconId) ?? null
    : null;
  const activeHighlight = hoveredBeaconId ?? highlightedModelId;

  return (
    <section className={`observatory-panel ${hoveredPin ? "has-hover-card" : ""}`}>
      <div className="observatory-head">
        <div className="obs-underline-tabs" role="tablist" aria-label="可视化视角">
          <button
            type="button"
            className={lens === "pulse" ? "active" : ""}
            onClick={() => setLens("pulse")}
          >
            智力脉搏
          </button>
          <button
            type="button"
            className={lens === "radar" ? "active" : ""}
            onClick={() => setLens("radar")}
          >
            五维轮廓
          </button>
        </div>

        <div className="obs-head-right">
          {lens === "pulse" && multiPointSeriesCount >= 2 ? (
            <div className="time-tabs" role="tablist" aria-label="时间范围">
              {(["24h", "7d", "30d", "all"] as TimeWindow[]).map((w) => (
                <button
                  key={w}
                  type="button"
                  className={timeWindow === w ? "active" : ""}
                  onClick={() => onTimeWindowChange(w)}
                >
                  {w === "all" ? "全部" : w.toUpperCase()}
                </button>
              ))}
            </div>
          ) : lens === "pulse" && spectrumPins.length > 0 ? (
            <span className="obs-hint">悬停节点预览鹈鹕实画</span>
          ) : null}
        </div>
      </div>

      {lens === "radar" ? (
        <MultiModelRadar
          rows={rows}
          highlightedModelId={highlightedModelId}
          onHoverModel={onHoverModel}
          onFocusModel={onFocusModel}
        />
      ) : multiPointSeriesCount >= 2 ? (
        <PulseCurveChart
          mode="compare"
          timeWindow={timeWindow}
          rows={rows}
          focusedRow={null}
          focusedRuns={[]}
          globalMinScore={globalMinScore}
          dropPercentThreshold={dropPercentThreshold}
          diffMode={false}
          diffIds={[]}
          highlightedModelId={highlightedModelId}
          onHoverModel={onHoverModel}
          onSelectRun={onSelectRun}
          onFocusModel={onFocusModel}
        />
      ) : spectrumPins.length === 0 ? (
        <div className="obs-empty">
          点击下方任意模型的「测智力」，模型将按 0–100 智分实时落位于此标尺。
        </div>
      ) : (
        <div
          className="spectrum-stage"
          onMouseLeave={() => scheduleClose(60)}
        >
          <div className="spectrum-canvas">
            <div className={`spectrum-track ${globalMinScore === null ? "neutral" : ""}`}>
              {globalMinScore !== null && (
                <>
                  <div className="spectrum-danger-zone" style={{ width: `${globalMinScore}%` }} />
                  <div className="spectrum-redline" style={{ left: `${globalMinScore}%` }}>
                    <span>全局下限 {globalMinScore}</span>
                  </div>
                </>
              )}

              {[0, 25, 50, 75, 100].map((tick) => (
                <span key={tick} className="spectrum-tick" style={{ left: `${tick}%` }}>
                  {tick}
                </span>
              ))}

              {spectrumPins.map(({ row, color, score, side, tier }) => {
                const isDirectHover = hoveredBeaconId === row.modelId;
                const isActive = activeHighlight === row.modelId;
                const isDimmed = activeHighlight !== null && !isActive;
                const alignRight = score > 84;
                const alignLeft = score < 16;
                return (
                  <div
                    key={row.modelId}
                    className={`spectrum-pin ${side} tier-${tier} ${isActive ? "active" : ""} ${isDimmed ? "dimmed" : ""} ${isDirectHover ? "card-open" : ""}`}
                    style={
                      {
                        left: `${Math.max(2, Math.min(98, score))}%`,
                        "--pin-color": color,
                      } as React.CSSProperties
                    }
                    onMouseEnter={() => {
                      cancelClose();
                      setHoveredBeaconId(row.modelId);
                      onHoverModel(row.modelId);
                    }}
                    onMouseLeave={() => scheduleClose(160)}
                    onClick={() => {
                      cancelClose();
                      setHoveredBeaconId(null);
                      onFocusModel(row.modelId);
                    }}
                  >
                    <span className="spectrum-stem" style={{ background: color }} />
                    <span
                      className="spectrum-orb"
                      style={{
                        background: color,
                        boxShadow: isActive
                          ? `0 0 0 6px color-mix(in srgb, ${color} 28%, transparent)`
                          : `0 0 0 3px color-mix(in srgb, ${color} 16%, transparent)`,
                      }}
                    />
                    <div
                      className={`spectrum-tag ${alignRight ? "align-right" : alignLeft ? "align-left" : ""}`}
                    >
                      <span className="spectrum-name">{row.displayName}</span>
                      <strong className="spectrum-num" style={{ color: scoreColor(score) }}>
                        {score}
                      </strong>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Unified On-Demand Live Pelican Hover Preview Card — auto-placed on the emptier side */}
            {hoveredPin &&
              (() => {
                const leftNeighbors = spectrumPins.filter(
                  (p) => p.row.modelId !== hoveredPin.row.modelId && p.score < hoveredPin.score,
                ).length;
                const rightNeighbors = spectrumPins.filter(
                  (p) => p.row.modelId !== hoveredPin.row.modelId && p.score > hoveredPin.score,
                ).length;
                const placeLeft =
                  hoveredPin.score >= 34 &&
                  (hoveredPin.score > 58 || leftNeighbors < rightNeighbors);
                const clampedPct = Math.max(4, Math.min(96, hoveredPin.score));
                const cardStyle: React.CSSProperties = placeLeft
                  ? { right: `calc(${100 - clampedPct}% + 26px)`, left: "auto" }
                  : { left: `calc(${clampedPct}% + 26px)`, right: "auto" };

                const vm = verdictMeta(
                  hoveredPin.row.latestVerdict,
                  hoveredPin.row.suspectedFamily || hoveredPin.row.claimedFamily,
                );
                const preview = previews[hoveredPin.row.modelId];
                const handleOpenCard = () => {
                  cancelClose();
                  setHoveredBeaconId(null);
                  onHoverModel(null);
                  if (preview?.runId) {
                    onSelectRun(preview.runId);
                  } else {
                    onFocusModel(hoveredPin.row.modelId);
                  }
                };
                return (
                  <div
                    key={hoveredPin.row.modelId}
                    className="spectrum-hover-card"
                    style={cardStyle}
                    role="button"
                    tabIndex={0}
                    onMouseEnter={cancelClose}
                    onMouseLeave={() => scheduleClose(80)}
                    onClick={handleOpenCard}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleOpenCard();
                      }
                    }}
                  >
                    <div className="hover-compact-head">
                      <span className="series-dot" style={{ background: hoveredPin.color }} />
                      <strong className="tooltip-model">{hoveredPin.row.displayName}</strong>
                      <span className="hover-compact-score" style={{ color: scoreColor(hoveredPin.score) }}>
                        {hoveredPin.score}
                      </span>
                    </div>
                    {preview ? (
                      <iframe
                        key={preview.runId}
                        className="mini-preview-frame"
                        sandbox="allow-scripts"
                        title="Pelican Hover Preview"
                        srcDoc={buildPreviewSrcDoc(preview.kind, preview.code)}
                      />
                    ) : (
                      <div className="tooltip-empty">暂无动画预览</div>
                    )}
                    <div className="tooltip-foot">
                      <span className={`inline-status ${vm.tone}`} style={{ fontSize: 11.5 }}>
                        <span className={`status-dot sm ${vm.tone}`} />
                        {vm.shortLabel}
                      </span>
                      <span className="tooltip-cta">点击查看 4 帧取证</span>
                    </div>
                  </div>
                );
              })()}
          </div>
        </div>
      )}
    </section>
  );
}
