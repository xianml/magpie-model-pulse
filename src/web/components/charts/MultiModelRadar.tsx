import React, { useMemo, useState } from "react";
import type { ModelHealthRow, PelicanSubScores } from "../../../shared/types.ts";
import { scoreColor, seriesColor } from "../../utils.ts";

interface MultiModelRadarProps {
  rows: ModelHealthRow[];
  highlightedModelId?: string | null;
  onHoverModel?: (modelId: string | null) => void;
  onFocusModel: (modelId: string) => void;
}

const AXES: Array<{ key: keyof PelicanSubScores; label: string; max: number }> = [
  { key: "kinematics", label: "运动学", max: 30 },
  { key: "spatial", label: "空间感", max: 20 },
  { key: "alignment", label: "对齐度", max: 20 },
  { key: "geometry", label: "坐标精度", max: 20 },
  { key: "staticGate", label: "完整性", max: 10 },
];

export default function MultiModelRadar({
  rows,
  highlightedModelId,
  onHoverModel,
  onFocusModel,
}: MultiModelRadarProps) {
  const [localHoverId, setLocalHoverId] = useState<string | null>(null);
  const activeId = localHoverId ?? highlightedModelId ?? null;

  const scored = useMemo(
    () =>
      rows
        .map((row, idx) => ({ row, color: seriesColor(idx) }))
        .filter((item) => item.row.latestSubScores !== null),
    [rows],
  );

  if (scored.length === 0) {
    return (
      <div className="obs-empty">
        完成任意模型首测后，此处将呈现多模型五维能力叠加轮廓。
      </div>
    );
  }

  const w = 384;
  const h = 266;
  const cx = w / 2;
  const cy = h / 2 + 4;
  const maxR = 96;
  const levels = [0.25, 0.5, 0.75, 1];

  const pointAt = (axisIdx: number, ratio: number) => {
    const angle = -Math.PI / 2 + (axisIdx * 2 * Math.PI) / AXES.length;
    return {
      x: cx + Math.cos(angle) * maxR * ratio,
      y: cy + Math.sin(angle) * maxR * ratio,
    };
  };

  const polyOf = (scores: PelicanSubScores) =>
    AXES.map((a, i) => {
      const r = Math.max(0.06, Math.min(1, scores[a.key] / a.max));
      const p = pointAt(i, r);
      return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    }).join(" ");

  const activeItem =
    (activeId ? scored.find((s) => s.row.modelId === activeId) : null) ?? scored[0];

  const setHover = (id: string | null) => {
    setLocalHoverId(id);
    onHoverModel?.(id);
  };

  return (
    <div className="multi-radar-shell">
      <div className="multi-radar-layout">
        {/* SVG layers use pointer-events: none to guarantee zero overlapping-polygon flicker */}
        <div className="multi-radar-canvas">
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="multi-radar-svg"
            role="img"
            aria-label="多模型五维能力叠加雷达"
          >
            {levels.map((lv) => {
              const pts = AXES.map((_, i) => {
                const p = pointAt(i, lv);
                return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
              }).join(" ");
              return (
                <polygon
                  key={lv}
                  points={pts}
                  fill="none"
                  stroke="var(--grid-line)"
                  strokeWidth={lv === 1 ? "1.2" : "1"}
                />
              );
            })}

            {AXES.map((a, i) => {
              const end = pointAt(i, 1);
              const labelPos = pointAt(i, 1.24);
              const anchor =
                Math.abs(labelPos.x - cx) < 12 ? "middle" : labelPos.x < cx ? "end" : "start";
              return (
                <g key={a.key}>
                  <line x1={cx} y1={cy} x2={end.x} y2={end.y} stroke="var(--grid-line)" strokeWidth="1" />
                  <text
                    x={labelPos.x}
                    y={labelPos.y + 4}
                    textAnchor={anchor}
                    fontSize="12"
                    fontWeight="600"
                    fill="var(--fg-secondary)"
                  >
                    {a.label}
                  </text>
                </g>
              );
            })}

            {scored.map(({ row, color }) => {
              const isDimmed = activeId !== null && activeId !== row.modelId;
              const isFocused = activeId === row.modelId;
              return (
                <g
                  key={row.modelId}
                  style={{ pointerEvents: "none", transition: "opacity 160ms ease" }}
                >
                  <polygon
                    points={polyOf(row.latestSubScores!)}
                    fill={color}
                    fillOpacity={isFocused ? 0.18 : isDimmed ? 0.02 : 0.08}
                    stroke={color}
                    strokeOpacity={isDimmed ? 0.26 : 1}
                    strokeWidth={isFocused ? "2.6" : isDimmed ? "1.35" : "1.8"}
                    strokeLinejoin="round"
                  />
                  {AXES.map((a, i) => {
                    const r = Math.max(0.06, Math.min(1, row.latestSubScores![a.key] / a.max));
                    const p = pointAt(i, r);
                    return (
                      <circle
                        key={a.key}
                        cx={p.x}
                        cy={p.y}
                        r={isFocused ? 4 : 2.5}
                        fill={color}
                        fillOpacity={isDimmed ? 0.22 : 1}
                        stroke="var(--surface)"
                        strokeWidth={isDimmed ? "0.8" : "1.4"}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
        </div>

        <div className="multi-radar-right">
          {/* Aligned 5-dimension column header above the mini-bars */}
          <div className="radar-dim-headers">
            {AXES.map((a) => (
              <span key={a.key}>{a.label}</span>
            ))}
          </div>

          <div className="multi-radar-legend" onMouseLeave={() => setHover(null)}>
            {scored.map(({ row, color }) => {
              const isSelected = activeItem.row.modelId === row.modelId && activeId !== null;
              const sub = row.latestSubScores!;
              return (
                <button
                  key={row.modelId}
                  type="button"
                  className={`radar-legend-row ${isSelected ? "active" : ""}`}
                  onMouseEnter={() => setHover(row.modelId)}
                  onClick={() => onFocusModel(row.modelId)}
                >
                  <div className="radar-legend-head">
                    <span className="series-dot" style={{ background: color }} />
                    <span className="radar-legend-name">{row.displayName}</span>
                    <strong className="radar-legend-score" style={{ color: scoreColor(row.latestScore) }}>
                      {row.latestScore}
                    </strong>
                  </div>
                  <div className="radar-mini-bars">
                    {AXES.map((a) => {
                      const val = sub[a.key];
                      const pct = Math.round((val / a.max) * 100);
                      return (
                        <div key={a.key} className="radar-mini-cell">
                          <div className="radar-mini-pill">
                            <span className="radar-mini-fill" style={{ width: `${pct}%`, background: color }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Distinct elevated detail readout card (never mistaken for a 5th list item) */}
          <div
            className="radar-fixed-readout"
            style={{ "--readout-color": activeItem.color } as React.CSSProperties}
          >
            <div className="radar-readout-head">
              <span className="radar-readout-model">
                <span className="series-dot" style={{ background: activeItem.color }} />
                {activeItem.row.displayName}
                <span className="muted" style={{ fontWeight: 450, fontSize: 12 }}>· 五维细项</span>
              </span>
              <span className="muted" style={{ fontSize: 12 }}>
                总分 <strong style={{ color: scoreColor(activeItem.row.latestScore) }}>{activeItem.row.latestScore}</strong> / 100
              </span>
            </div>
            <div className="radar-readout-grid">
              {AXES.map((a) => {
                const val = activeItem.row.latestSubScores![a.key];
                const pct = Math.round((val / a.max) * 100);
                return (
                  <div key={a.key} className="radar-readout-cell">
                    <span className="radar-readout-dim">{a.label}</span>
                    <div>
                      <strong style={{ color: pct < 55 ? "var(--danger)" : "var(--fg)" }}>
                        {val}
                      </strong>
                      <span>/{a.max}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
