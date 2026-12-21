import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  AchillesRunRecord,
  ActiveJobState,
  LatestArtworkPreview,
  ModelHealthRow,
  PelicanRunDetail,
  PelicanRunRecord,
  PulseSettings,
} from "../../shared/types.ts";
import { api } from "../api.ts";
import {
  buildPreviewSrcDoc,
  formatChannelClass,
  formatRelative,
  formatTime,
  scoreColor,
  seriesColor,
  statusMeta,
  verdictMeta,
} from "../utils.ts";
import AchillesMatrix from "./charts/AchillesMatrix.tsx";
import CognitiveRadar from "./charts/CognitiveRadar.tsx";
import PulseCurveChart, { type TimeWindow } from "./charts/PulseCurveChart.tsx";
import {
  IconArrowLeft,
  IconCompare,
  IconPlay,
  IconShield,
  IconStop,
  IconTrash,
  IconZap,
} from "./Icons.tsx";
import ScorePopover from "./ScorePopover.tsx";

interface ModelFocusViewProps {
  row: ModelHealthRow;
  rowIndex: number;
  rows: ModelHealthRow[];
  preview?: LatestArtworkPreview;
  settings: PulseSettings;
  job: ActiveJobState;
  timeWindow: TimeWindow;
  onTimeWindowChange: (w: TimeWindow) => void;
  onBack: () => void;
  onSelectModel: (id: string) => void;
  onOpenEvidence: (runId: string) => void;
  onRunPelican: (modelId: string) => Promise<void>;
  onRunAchilles: (modelId: string) => Promise<void>;
  onCancelModel: (modelId: string) => Promise<void>;
  onRemoveModel: (modelId: string) => Promise<void>;
  onSetModelThreshold: (modelId: string, customMinScore: number | null) => Promise<void>;
}

export default function ModelFocusView(props: ModelFocusViewProps) {
  const { row, rowIndex, rows, preview, settings, job, timeWindow, onTimeWindowChange } = props;
  const accentColor = seriesColor(rowIndex >= 0 ? rowIndex : 0);
  const task = job.tasks?.[row.modelId];
  const isRunning = Boolean(task);

  const [pelicanRuns, setPelicanRuns] = useState<PelicanRunRecord[]>([]);
  const [achillesRuns, setAchillesRuns] = useState<AchillesRunRecord[]>([]);
  const [diffMode, setDiffMode] = useState(false);
  const [diffIds, setDiffIds] = useState<string[]>([]);
  const [diffDetails, setDiffDetails] = useState<[PelicanRunDetail | null, PelicanRunDetail | null]>([
    null,
    null,
  ]);
  const [thresholdOpen, setThresholdOpen] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState<string>(
    row.customMinScore !== null ? String(row.customMinScore) : "",
  );
  const [savingThreshold, setSavingThreshold] = useState(false);
  const thresholdAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setThresholdOpen(false);
    setThresholdDraft(row.customMinScore !== null ? String(row.customMinScore) : "");
  }, [row.modelId, row.customMinScore]);

  useEffect(() => {
    if (!thresholdOpen) return;
    const onDown = (e: MouseEvent) => {
      if (thresholdAnchorRef.current && !thresholdAnchorRef.current.contains(e.target as Node)) {
        setThresholdOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setThresholdOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [thresholdOpen]);

  const handleSaveThreshold = async () => {
    const trimmed = thresholdDraft.trim();
    const val = trimmed === "" ? null : Number(trimmed);
    if (val !== null && (Number.isNaN(val) || val < 5 || val > 98)) return;
    setSavingThreshold(true);
    try {
      await props.onSetModelThreshold(row.modelId, val);
      setThresholdOpen(false);
    } finally {
      setSavingThreshold(false);
    }
  };

  useEffect(() => {
    setDiffMode(false);
    setDiffIds([]);
    setDiffDetails([null, null]);
    api
      .modelHistory(row.modelId)
      .then((res) => {
        setPelicanRuns(res.pelicanRuns);
        setAchillesRuns(res.achillesRuns);
      })
      .catch(() => {});
  }, [row.modelId, isRunning, row.latestPelicanAt, row.latestAchillesAt]);

  const scoredArtworkCount = useMemo(
    () => pelicanRuns.filter((r) => r.hasArtwork && r.totalScore !== null).length,
    [pelicanRuns],
  );

  const handleSelectRun = async (runId: string) => {
    if (diffMode) {
      const next = diffIds.includes(runId)
        ? diffIds.filter((i) => i !== runId)
        : [...diffIds.slice(-1), runId];
      setDiffIds(next);
      const loaded = await Promise.all(next.map((id) => api.pelicanDetail(id).catch(() => null)));
      setDiffDetails([loaded[0] ?? null, loaded[1] ?? null]);
      return;
    }
    props.onOpenEvidence(runId);
  };

  const vm = verdictMeta(row.latestVerdict, row.suspectedFamily || row.claimedFamily);
  const st = statusMeta(row.productionStatus);
  const latestAchilles = achillesRuns[0] ?? null;

  return (
    <div className="focus-shell">
      {/* Top Breadcrumb + Quick Model Switcher */}
      <div className="focus-nav">
        <button type="button" className="back-btn" onClick={props.onBack}>
          <IconArrowLeft size={15} />
          <span>返回脉搏总览</span>
        </button>

        <div className="focus-switcher" role="tablist" aria-label="快速切换模型">
          {rows.map((r, idx) => (
            <button
              key={r.modelId}
              type="button"
              className={`switcher-chip ${r.modelId === row.modelId ? "active" : ""}`}
              onClick={() => props.onSelectModel(r.modelId)}
            >
              <span className="series-dot" style={{ background: seriesColor(idx) }} />
              <span>{r.displayName}</span>
              {job.tasks?.[r.modelId] && <span className="pulse-dot sm" />}
            </button>
          ))}
        </div>
      </div>

      {/* Header */}
      <header className="canvas-head">
        <div>
          <div className="canvas-title-row">
            <h1 className="canvas-title">{row.displayName}</h1>
          </div>
          <div className="canvas-subtitle">
            {row.provider} · {formatChannelClass(row.channelClass)} ·{" "}
            {formatRelative(row.latestPelicanAt || row.latestAchillesAt)}更新
          </div>
        </div>

        <div className="canvas-controls">
          {scoredArtworkCount >= 2 && (
            <button
              type="button"
              className={`quiet-toggle ${diffMode ? "active" : ""}`}
              title="并排播放两个历史时间点的鹈鹕动画，对比降智前后差异"
              onClick={() => {
                setDiffMode((v) => !v);
                setDiffIds([]);
                setDiffDetails([null, null]);
              }}
            >
              <IconCompare />
              <span>{diffMode ? "退出对比" : "对比历史"}</span>
            </button>
          )}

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

          {isRunning && task ? (
            <div className="focus-running-pill">
              <span className="pulse-dot" />
              <span>{task.step}</span>
              <button
                type="button"
                className="link-btn danger"
                onClick={() => void props.onCancelModel(row.modelId)}
              >
                停止
              </button>
            </div>
          ) : (
            <div className="focus-action-pair">
              <button
                type="button"
                className="btn"
                onClick={() => void props.onRunAchilles(row.modelId)}
              >
                <IconShield size={14} />
                <span>验血统</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void props.onRunPelican(row.modelId)}
              >
                <IconZap size={14} />
                <span>测智力</span>
              </button>
              <span className="focus-action-sep" aria-hidden="true" />
              <button
                type="button"
                className="icon-btn focus-delete-btn"
                title="移出监控列表"
                aria-label="移出监控列表"
                onClick={() => void props.onRemoveModel(row.modelId)}
              >
                <IconTrash size={14} />
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Hero Score Line */}
      <div className="hero-metric-line">
        <ScorePopover
          score={row.latestScore}
          subScores={row.latestSubScores}
          judgeModel={row.latestJudgeModel}
          judgeMode={row.latestJudgeMode}
          size="hero"
          align="left"
        />
        <span className="hero-denom">/ 100</span>

        {row.baselineReady && row.deltaPercentFromBaseline !== null ? (
          <span
            className={`hero-delta ${row.deltaPercentFromBaseline >= 0 ? "up" : "down"}`}
            title={`自身基线 ${row.baseline7d} 分（${row.deltaFromBaseline !== null && row.deltaFromBaseline >= 0 ? "+" : ""}${row.deltaFromBaseline ?? 0} 分）`}
          >
            {row.deltaPercentFromBaseline >= 0 ? `+${row.deltaPercentFromBaseline}%` : `${row.deltaPercentFromBaseline}%`}{" "}
            较自身基线 ({row.baseline7d})
          </span>
        ) : row.latestScore !== null ? (
          <span className="hero-delta muted" title={row.productionReason}>
            {row.sampleCount7d >= row.baselineMinSamples
              ? `基线已建 (${row.baselineMinSamples}/${row.baselineMinSamples})`
              : `基线累积中 (${row.sampleCount7d}/${row.baselineMinSamples})`}
          </span>
        ) : null}

        <span className={`inline-status ${vm.tone}`}>
          <span className={`status-dot ${vm.tone}`} />
          {vm.label}
        </span>

        {row.productionStatus !== "healthy" &&
          row.productionStatus !== "untested" &&
          row.productionStatus !== "spoof" && (
            <span className={`inline-status ${st.tone}`}>
              <span className={`status-dot ${st.tone}`} />
              {st.label}
            </span>
          )}

        <div className="threshold-anchor" ref={thresholdAnchorRef}>
          <button
            type="button"
            className={`threshold-trigger ${row.customMinScore !== null ? "custom" : ""}`}
            onClick={() => setThresholdOpen((v) => !v)}
            title="查看或自定义该模型的降智预警阈值"
          >
            {row.customMinScore !== null
              ? `自定义下限 < ${row.customMinScore}`
              : row.effectiveWarningThreshold !== null && row.warningThresholdSource === "adaptive"
                ? `预警线 < ${row.effectiveWarningThreshold} (-${settings.alerts.dropPercentThreshold}%)`
                : row.effectiveWarningThreshold !== null && row.warningThresholdSource === "global"
                  ? `全局下限 < ${row.effectiveWarningThreshold}`
                  : "设专属阈值"}
          </button>

          {thresholdOpen && (
            <div className="threshold-popover">
              <div className="threshold-pop-title">该模型降智预警</div>
              <p className="threshold-pop-desc">
                {row.baselineReady && row.baseline7d !== null
                  ? `当前自身基线 ${row.baseline7d} 分，默认跌幅超 ${settings.alerts.dropPercentThreshold}%（< ${Math.max(1, Math.round(row.baseline7d * (1 - settings.alerts.dropPercentThreshold / 100)))} 分）自动预警。`
                  : `满 ${row.baselineMinSamples} 次历史后自动按 -${settings.alerts.dropPercentThreshold}% 跌幅预警，也可直接为其设定专属固定下限。`}
              </p>
              <div className="threshold-input-row">
                <input
                  className="input threshold-input"
                  type="number"
                  min={5}
                  max={98}
                  placeholder="固定下限（5-98）"
                  value={thresholdDraft}
                  onChange={(e) => setThresholdDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleSaveThreshold();
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={savingThreshold}
                  onClick={() => void handleSaveThreshold()}
                >
                  应用
                </button>
              </div>
              {row.customMinScore !== null && (
                <button
                  type="button"
                  className="link-btn threshold-clear-btn"
                  disabled={savingThreshold}
                  onClick={() => {
                    setThresholdDraft("");
                    void props.onSetModelThreshold(row.modelId, null).then(() => setThresholdOpen(false));
                  }}
                >
                  清除专属下限，仅用自适应预警
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {diffMode && (
        <div className="diff-bar">
          <span>在下方曲线上点选两个历史节点（已选 {diffIds.length}/2），并排回放对比动画变化。</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setDiffMode(false);
              setDiffIds([]);
              setDiffDetails([null, null]);
            }}
          >
            退出对比
          </button>
        </div>
      )}

      {/* Centerpiece Trajectory Curve */}
      <section className="chart-band">
        <PulseCurveChart
          mode="focus"
          timeWindow={timeWindow}
          rows={rows}
          focusedRow={row}
          focusedRuns={pelicanRuns}
          globalMinScore={settings.alerts.enableGlobalMinScore ? settings.alerts.minScoreThreshold : null}
          dropPercentThreshold={settings.alerts.dropPercentThreshold}
          diffMode={diffMode}
          diffIds={diffIds}
          onSelectRun={(runId) => void handleSelectRun(runId)}
          onFocusModel={props.onSelectModel}
        />
      </section>

      {/* Dual-point Side-by-Side Animation Diff */}
      {diffMode && diffDetails[0] && diffDetails[1] && (
        <section className="editorial-section">
          <div className="editorial-head">
            <h2>双时间点并排动画对比</h2>
            <span className="muted">
              总分变化{" "}
              <strong
                style={{
                  color:
                    (diffDetails[1].totalScore ?? 0) - (diffDetails[0].totalScore ?? 0) >= 0
                      ? "var(--ok)"
                      : "var(--danger)",
                }}
              >
                {(diffDetails[1].totalScore ?? 0) - (diffDetails[0].totalScore ?? 0) >= 0 ? "+" : ""}
                {(diffDetails[1].totalScore ?? 0) - (diffDetails[0].totalScore ?? 0)}
              </strong>
            </span>
          </div>
          <div className="diff-grid">
            {[diffDetails[0], diffDetails[1]].map((d, idx) => (
              <div key={d.id}>
                <div className="diff-pane-head">
                  <span>
                    {idx === 0 ? "节点 A" : "节点 B"} · {formatTime(d.createdAt)}
                  </span>
                  <strong style={{ color: scoreColor(d.totalScore) }}>{d.totalScore ?? "—"} / 100</strong>
                </div>
                {d.artworkCode && d.artworkKind ? (
                  <iframe
                    className="preview-frame compact"
                    sandbox="allow-scripts"
                    title={`Diff ${idx}`}
                    srcDoc={buildPreviewSrcDoc(d.artworkKind, d.artworkCode)}
                  />
                ) : (
                  <div className="empty-inline">无保存的作品正文</div>
                )}
                <p className="diff-summary">{d.summary || d.error || "无评语"}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Lower Visual Evidence & Cognitive Breakdown */}
      <section className="focus-lower-grid">
        <div className="editorial-col">
          <div className="editorial-head">
            <h2>最新鹈鹕作品与视觉验收</h2>
            {row.latestPelicanId && (
              <button
                type="button"
                className="link-btn inline-icon-link"
                onClick={() => props.onOpenEvidence(row.latestPelicanId!)}
              >
                <IconPlay size={11} />
                <span>展开 4 帧拼图与源码</span>
              </button>
            )}
          </div>

          <div className="focus-verdict-split">
            {preview ? (
              <div
                className="focus-stage-wrap"
                onClick={() => props.onOpenEvidence(preview.runId)}
                title="点击查看 4 帧拼图与 SVG 源码"
              >
                <iframe
                  className="thumb-frame"
                  sandbox="allow-scripts"
                  title={`${row.displayName} preview`}
                  srcDoc={buildPreviewSrcDoc(preview.kind, preview.code)}
                />
              </div>
            ) : null}

            <div className="verdict-copy">
              {row.latestSummary ? (
                <p className="judge-note">{row.latestSummary}</p>
              ) : (
                <p className="empty-inline" style={{ padding: 0 }}>
                  {row.productionReason}
                </p>
              )}
              {row.latestDefects.length > 0 && (
                <ul className="defect-list">
                  {row.latestDefects.slice(0, 4).map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>

        <div className="editorial-col">
          <div className="editorial-head">
            <h2>五维认知轮廓</h2>
          </div>
          {row.latestSubScores ? (
            <CognitiveRadar
              current={row.latestSubScores}
              baseline={row.baselineSubScores}
              accentColor={accentColor}
            />
          ) : (
            <div className="empty-inline">完成首测后展示五维能力雷达。</div>
          )}

          <div className="editorial-head" style={{ marginTop: 22 }}>
            <h2>血统指纹</h2>
            <button
              type="button"
              className="link-btn inline-icon-link"
              disabled={isRunning}
              onClick={() => void props.onRunAchilles(row.modelId)}
            >
              <IconShield size={13} />
              <span>验血统</span>
            </button>
          </div>
          <AchillesMatrix
            targets={latestAchilles?.targetScores ?? row.latestAchillesTargets}
            latestRun={latestAchilles}
          />
        </div>
      </section>
    </div>
  );
}
