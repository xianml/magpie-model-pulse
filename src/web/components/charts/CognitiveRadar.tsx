import React, { useState } from "react";
import type { PelicanSubScores } from "../../../shared/types.ts";

interface CognitiveRadarProps {
  current: PelicanSubScores | null;
  baseline?: PelicanSubScores | null;
  accentColor?: string;
}

const AXES: Array<{
  key: keyof PelicanSubScores;
  label: string;
  shortLabel: string;
  max: number;
  hint: string;
}> = [
  { key: "kinematics", label: "刚体运动学", shortLabel: "运动学", max: 30, hint: "车轮原位自转 pivot 与四帧相位联动" },
  { key: "spatial", label: "盲投影空间", shortLabel: "空间感", max: 20, hint: "鹈鹕与自行车的二维几何成型" },
  { key: "alignment", label: "跨概念对齐", shortLabel: "对齐度", max: 20, hint: "臀坐车座、脚踏板、翼车把接触耦合" },
  { key: "geometry", label: "全局坐标约束", shortLabel: "坐标精度", max: 20, hint: "车架管件接圆心，无脱节穿模漂移" },
  { key: "staticGate", label: "静态门控", shortLabel: "完整性", max: 10, hint: "闭合合法 SVG/HTML、图元与动画原语" },
];

export default function CognitiveRadar({
  current,
  baseline,
  accentColor = "var(--accent)",
}: CognitiveRadarProps) {
  const [hoveredAxis, setHoveredAxis] = useState<number | null>(null);

  const width = 340;
  const height = 236;
  const cx = width / 2;
  const cy = height / 2 + 6;
  const radius = 76;

  const angleOf = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / AXES.length;
  const pointAt = (i: number, ratio: number) => {
    const a = angleOf(i);
    return {
      x: cx + Math.cos(a) * radius * ratio,
      y: cy + Math.sin(a) * radius * ratio,
    };
  };

  const ringPath = (ratio: number) =>
    AXES.map((_, i) => {
      const p = pointAt(i, ratio);
      return `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    }).join(" ") + " Z";

  const polygonPath = (scores: PelicanSubScores) =>
    AXES.map((axis, i) => {
      const ratio = Math.max(0.06, Math.min(1, scores[axis.key] / axis.max));
      const p = pointAt(i, ratio);
      return `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    }).join(" ") + " Z";

  return (
    <div className="radar-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="radar-svg"
        role="img"
        aria-label="五大认知瓶颈雷达图"
      >
        {/* Concentric pentagon rings */}
        {[0.25, 0.5, 0.75, 1].map((r) => (
          <path
            key={r}
            d={ringPath(r)}
            fill="none"
            stroke="var(--border)"
            strokeWidth={r === 1 ? "1.1" : "0.85"}
            strokeDasharray={r === 1 ? undefined : "2 3"}
          />
        ))}

        {/* Axis spokes */}
        {AXES.map((axis, i) => {
          const outer = pointAt(i, 1);
          return (
            <line
              key={axis.key}
              x1={cx}
              y1={cy}
              x2={outer.x}
              y2={outer.y}
              stroke="var(--border)"
              strokeWidth="0.9"
            />
          );
        })}

        {/* Baseline 7d dashed pentagon if available */}
        {baseline && (
          <path
            d={polygonPath(baseline)}
            fill="var(--muted)"
            fillOpacity="0.06"
            stroke="var(--muted)"
            strokeWidth="1.4"
            strokeDasharray="4 3"
          />
        )}

        {/* Current run filled pentagon */}
        {current && (
          <>
            <path
              d={polygonPath(current)}
              fill={accentColor}
              fillOpacity="0.16"
              stroke={accentColor}
              strokeWidth="2.1"
              strokeLinejoin="round"
            />
            {AXES.map((axis, i) => {
              const ratio = Math.max(0.06, Math.min(1, current[axis.key] / axis.max));
              const p = pointAt(i, ratio);
              const isHover = hoveredAxis === i;
              return (
                <g
                  key={axis.key}
                  style={{ cursor: "pointer" }}
                  onMouseEnter={() => setHoveredAxis(i)}
                  onMouseLeave={() => setHoveredAxis(null)}
                >
                  <circle cx={p.x} cy={p.y} r="12" fill="transparent" />
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={isHover ? 5.2 : 3.6}
                    fill={accentColor}
                    stroke="var(--surface)"
                    strokeWidth="1.8"
                  />
                </g>
              );
            })}
          </>
        )}

        {/* Axis labels */}
        {AXES.map((axis, i) => {
          const labelPos = pointAt(i, 1.24);
          const anchor =
            Math.abs(labelPos.x - cx) < 10 ? "middle" : labelPos.x > cx ? "start" : "end";
          const val = current ? current[axis.key] : null;
          const isHover = hoveredAxis === i;
          return (
            <g
              key={`lbl-${axis.key}`}
              style={{ cursor: "pointer" }}
              onMouseEnter={() => setHoveredAxis(i)}
              onMouseLeave={() => setHoveredAxis(null)}
            >
              <text
                x={labelPos.x}
                y={labelPos.y - (val !== null ? 3 : -3)}
                textAnchor={anchor}
                fontSize="12.5"
                fontWeight={isHover ? "650" : "550"}
                fill={isHover ? "var(--fg)" : "var(--muted)"}
              >
                {axis.shortLabel}
              </text>
              {val !== null && (
                <text
                  x={labelPos.x}
                  y={labelPos.y + 12}
                  textAnchor={anchor}
                  fontSize="12"
                  fontWeight="650"
                  fill="var(--fg)"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {val}/{axis.max}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {hoveredAxis !== null ? (
        <div className="radar-caption">
          <strong>{AXES[hoveredAxis].label}</strong>
          <span>{AXES[hoveredAxis].hint}</span>
        </div>
      ) : (
        <div className="radar-caption">
          <span>{baseline ? "实线为最新实测，虚线为 7 日中位基线" : "悬停顶点查看各认知瓶颈说明"}</span>
        </div>
      )}
    </div>
  );
}
