import React, { useState } from "react";
import type { PelicanRunDetail, PelicanSubScores } from "../../shared/types.ts";
import { buildPreviewSrcDoc, formatTime, scoreColor } from "../utils.ts";
import CognitiveRadar from "./charts/CognitiveRadar.tsx";
import { IconClose } from "./Icons.tsx";

interface EvidenceDrawerProps {
  detail: PelicanRunDetail | null;
  baselineSubScores?: PelicanSubScores | null;
  accentColor?: string;
  loading: boolean;
  onClose: () => void;
}

const DIMS: Array<{ key: keyof PelicanSubScores; label: string; max: number; desc: string }> = [
  { key: "kinematics", label: "刚体运动学", max: 30, desc: "轮心原位自转 pivot 与四帧相位联动" },
  { key: "spatial", label: "盲投影空间", max: 20, desc: "鹈鹕与自行车二维几何结构成型" },
  { key: "alignment", label: "跨概念对齐", max: 20, desc: "臀坐车座、脚踏板、翼车把接触耦合" },
  { key: "geometry", label: "全局坐标约束", max: 20, desc: "车架管件接圆心，无脱节穿模" },
  { key: "staticGate", label: "代码完整性", max: 10, desc: "闭合合法文档、图元与多部件动画" },
];

export default function EvidenceDrawer({
  detail,
  baselineSubScores,
  accentColor,
  loading,
  onClose,
}: EvidenceDrawerProps) {
  const [viewMode, setViewMode] = useState<"live" | "collage" | "code">("live");

  if (!detail && !loading) return null;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <h3>智力取证详情</h3>
            {detail && (
              <div className="section-sub">
                {detail.modelId} · {formatTime(detail.createdAt)} · {(detail.latencyMs / 1000).toFixed(1)}s
              </div>
            )}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <IconClose />
          </button>
        </div>

        <div className="drawer-body">
          {loading || !detail ? (
            <div className="empty-inline">正在加载动画作品与裁判证据…</div>
          ) : (
            <>
              <div className="drawer-score-hero">
                <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                  <span className="hero-score" style={{ color: scoreColor(detail.totalScore), fontSize: 42 }}>
                    {detail.totalScore === null ? "—" : detail.totalScore}
                  </span>
                  <span className="hero-denom">/ 100</span>
                </div>
                <div className="section-sub">
                  {detail.judgeMode === "vision" ? "视觉 4 帧裁判" : detail.judgeMode === "code" ? "代码裁判" : "仅静态检查"}
                  {detail.judgeModel ? ` · ${detail.judgeModel}` : ""}
                </div>
              </div>

              <div className="segmented" style={{ marginBottom: 14 }}>
                <button
                  type="button"
                  className={viewMode === "live" ? "active" : ""}
                  disabled={!detail.artworkCode}
                  onClick={() => setViewMode("live")}
                >
                  实时动画
                </button>
                <button
                  type="button"
                  className={viewMode === "collage" ? "active" : ""}
                  disabled={!detail.collageDataUrl}
                  onClick={() => setViewMode("collage")}
                >
                  视觉 4 帧拼图
                </button>
                <button
                  type="button"
                  className={viewMode === "code" ? "active" : ""}
                  disabled={!detail.artworkCode}
                  onClick={() => setViewMode("code")}
                >
                  SVG 源码
                </button>
              </div>

              {viewMode === "live" && detail.artworkCode && detail.artworkKind && (
                <iframe
                  className="preview-frame"
                  sandbox="allow-scripts"
                  title="Pelican Artwork Preview"
                  srcDoc={buildPreviewSrcDoc(detail.artworkKind, detail.artworkCode)}
                />
              )}

              {viewMode === "collage" && detail.collageDataUrl && (
                <img src={detail.collageDataUrl} alt="4-frame VLM Collage" className="collage-img" />
              )}

              {viewMode === "code" && detail.artworkCode && (
                <pre className="code-block">{detail.artworkCode}</pre>
              )}

              {!detail.artworkCode && (
                <div className="empty-inline">该记录无保存的动画正文（历史评分已保留）。</div>
              )}

              {detail.summary && (
                <div className="drawer-diagnosis">
                  <div className="drawer-section-label">视觉裁判诊断</div>
                  <p className="judge-note">{detail.summary}</p>
                  {detail.defects.length > 0 && (
                    <ul className="defect-list">
                      {detail.defects.map((d, i) => (
                        <li key={i}>{d}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {detail.subScores && (
                <>
                  <hr className="hairline-sep" />
                  <div className="drawer-section-label" style={{ marginBottom: 10 }}>
                    五大认知瓶颈剖面
                  </div>
                  <CognitiveRadar
                    current={detail.subScores}
                    baseline={baselineSubScores}
                    accentColor={accentColor}
                  />
                  <div className="dim-breakdown">
                    {DIMS.map((dim) => {
                      const val = detail.subScores![dim.key];
                      const pct = Math.min(100, Math.round((val / dim.max) * 100));
                      return (
                        <div key={dim.key} className="dim-row">
                          <div className="dim-meta">
                            <strong>{dim.label}</strong>
                            <span className="muted">{dim.desc}</span>
                          </div>
                          <div className="dim-bar-track">
                            <div className="dim-bar-fill" style={{ width: `${pct}%` }} />
                          </div>
                          <span className="dim-val">
                            {val}/{dim.max}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
