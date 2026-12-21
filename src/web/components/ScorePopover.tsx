import React, { useRef, useState } from "react";
import type { JudgeMode, PelicanSubScores } from "../../shared/types.ts";
import { scoreColor } from "../utils.ts";

interface ScorePopoverProps {
  score: number | null;
  subScores: PelicanSubScores | null;
  judgeModel?: string | null;
  judgeMode?: JudgeMode | null;
  size?: "hero" | "inline";
  align?: "left" | "right";
  placement?: "bottom" | "top" | "auto";
}

const RUBRIC_DIMS: Array<{
  key: keyof PelicanSubScores;
  label: string;
  max: number;
  hint: string;
}> = [
  { key: "kinematics", label: "刚体运动学", max: 30, hint: "轮心原位自转与四帧相位联动" },
  { key: "spatial", label: "盲投影空间", max: 20, hint: "鹈鹕与自行车的二维结构成型" },
  { key: "alignment", label: "跨概念对齐", max: 20, hint: "臀坐车座、脚踏板、翼车把耦合" },
  { key: "geometry", label: "全局坐标约束", max: 20, hint: "管件连圆心，无脱节穿模" },
  { key: "staticGate", label: "代码完整性", max: 10, hint: "规范闭合、几何图元与多部件动画" },
];

function dimBarColor(pct: number): string {
  if (pct >= 80) return "var(--ok)";
  if (pct >= 55) return "var(--warn)";
  return "var(--danger)";
}

export default function ScorePopover({
  score,
  subScores,
  judgeModel,
  judgeMode,
  size = "hero",
  align = "left",
  placement = "auto",
}: ScorePopoverProps) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [resolvedPlacement, setResolvedPlacement] = useState<"bottom" | "top">(
    placement === "top" ? "top" : "bottom",
  );

  const openPopover = () => {
    if (!subScores) return;
    if (placement === "auto" && anchorRef.current) {
      const rect = anchorRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      // Popover height is ~252px; flip upward if below space is tight and above has more room
      setResolvedPlacement(spaceBelow < 252 && spaceAbove > spaceBelow ? "top" : "bottom");
    } else if (placement === "top" || placement === "bottom") {
      setResolvedPlacement(placement);
    }
    setOpen(true);
  };

  return (
    <span
      ref={anchorRef}
      className={`score-anchor ${subScores ? "interactive" : ""}`}
      onMouseEnter={openPopover}
      onMouseLeave={() => setOpen(false)}
      onFocus={openPopover}
      onBlur={() => setOpen(false)}
      tabIndex={subScores ? 0 : undefined}
    >
      <span
        className={size === "hero" ? "hero-score" : "compare-bar-score"}
        style={{ color: scoreColor(score) }}
      >
        {score === null ? "—" : score}
      </span>

      {open && subScores && (
        <div className={`score-popover ${align} ${resolvedPlacement}`} role="tooltip">
          <div className="score-popover-head">
            <span>五维认知评分细则</span>
            <span className="muted">
              {judgeMode === "vision" ? "视觉 4 帧" : judgeMode === "code" ? "代码裁判" : "静态"}
              {judgeModel ? ` · ${judgeModel.split("/").pop()}` : ""}
            </span>
          </div>
          <div className="score-popover-rows">
            {RUBRIC_DIMS.map((d) => {
              const val = subScores[d.key];
              const pct = Math.min(100, Math.round((val / d.max) * 100));
              const fillColor = dimBarColor(pct);
              return (
                <div key={d.key} className="score-popover-row">
                  <div className="sp-label-line">
                    <strong>{d.label}</strong>
                    <span className="sp-val" style={{ color: pct < 55 ? "var(--danger)" : "var(--fg)" }}>
                      {val} / {d.max}
                    </span>
                  </div>
                  <div className="sp-track">
                    <div className="sp-fill" style={{ width: `${pct}%`, background: fillColor }} />
                  </div>
                  <div className="sp-hint">{d.hint}</div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </span>
  );
}
