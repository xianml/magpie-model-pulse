import React from "react";
import type { SparkPoint } from "../../../shared/types.ts";

interface AreaSparklineProps {
  points: SparkPoint[];
  color: string;
  width?: number;
  height?: number;
}

function buildMonotonePath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const cx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C${cx},${p0.y.toFixed(1)} ${cx},${p1.y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  return d;
}

export default function AreaSparkline({ points, color, width = 92, height = 30 }: AreaSparklineProps) {
  const scored = points.filter((p) => p.score !== null).slice(-14);
  const gradId = `sp-${color.replace(/[^a-z0-9]/gi, "")}-${scored.length}`;
  const padX = 4;
  const padY = 4;

  if (scored.length === 0) {
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line
          x1={padX}
          x2={width - padX}
          y1={height / 2}
          y2={height / 2}
          stroke="var(--border-strong)"
          strokeWidth="1.2"
          strokeDasharray="2 3"
        />
      </svg>
    );
  }

  if (scored.length === 1) {
    const score = scored[0].score!;
    const y = padY + (1 - score / 100) * (height - padY * 2);
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line
          x1={padX}
          x2={width - padX}
          y1={y}
          y2={y}
          stroke={color}
          strokeOpacity="0.32"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
        <circle cx={width - 10} cy={y} r="3.4" fill={color} />
        <circle cx={width - 10} cy={y} r="6.5" fill={color} fillOpacity="0.16" />
      </svg>
    );
  }

  const coords = scored.map((p, idx) => ({
    x: padX + (idx / (scored.length - 1)) * (width - padX * 2),
    y: padY + (1 - p.score! / 100) * (height - padY * 2),
  }));
  const lineD = buildMonotonePath(coords);
  const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${height} L${coords[0].x.toFixed(1)},${height} Z`;
  const last = coords[coords.length - 1];

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.26" />
          <stop offset="100%" stopColor={color} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={areaD} fill={`url(#${gradId})`} />
      <path d={lineD} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={last.x} cy={last.y} r="2.8" fill={color} />
    </svg>
  );
}
