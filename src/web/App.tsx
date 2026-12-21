import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ActiveJobState,
  AlertLogEntry,
  CatalogModel,
  LatestArtworkPreview,
  ModelHealthRow,
  PelicanRunDetail,
  PulseSettings,
  SystemCapabilities,
} from "../shared/types.ts";
import { api } from "./api.ts";
import IntelligenceObservatory from "./components/charts/IntelligenceObservatory.tsx";
import type { TimeWindow } from "./components/charts/PulseCurveChart.tsx";
import EvidenceDrawer from "./components/EvidenceDrawer.tsx";
import GroupedModelPicker from "./components/GroupedModelPicker.tsx";
import { IconClose, IconFlask, IconPlus, IconSettings, IconStop, IconZap } from "./components/Icons.tsx";
import LabView from "./components/LabView.tsx";
import ModelFocusView from "./components/ModelFocusView.tsx";
import ModelMatrix from "./components/ModelMatrix.tsx";
import SettingsDrawer from "./components/SettingsDrawer.tsx";
import { scoreColor, seriesColor } from "./utils.ts";

const EMPTY_JOB: ActiveJobState = {
  id: null,
  kind: null,
  source: null,
  running: false,
  startedAt: null,
  total: 0,
  completed: 0,
  currentModel: null,
  currentStep: null,
  activeTasks: [],
  tasks: {},
  error: null,
};

export default function App() {
  const [rows, setRows] = useState<ModelHealthRow[]>([]);
  const [previews, setPreviews] = useState<Record<string, LatestArtworkPreview>>({});
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [settings, setSettings] = useState<PulseSettings | null>(null);
  const [job, setJob] = useState<ActiveJobState>(EMPTY_JOB);
  const [alerts, setAlerts] = useState<AlertLogEntry[]>([]);
  const [capabilities, setCapabilities] = useState<SystemCapabilities | null>(null);

  const [focusedModelId, setFocusedModelId] = useState<string | null>(null);
  const [highlightedModelId, setHighlightedModelId] = useState<string | null>(null);
  const [timeWindow, setTimeWindow] = useState<TimeWindow>("7d");
  const [showAddModal, setShowAddModal] = useState(false);
  const [addSelected, setAddSelected] = useState<Set<string>>(new Set());
  const [showSettings, setShowSettings] = useState(false);
  const [showLab, setShowLab] = useState(false);
  const [drawerDetail, setDrawerDetail] = useState<PelicanRunDetail | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const prevTaskKeysRef = useRef<string>("");

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3600);
  }, []);

  const refreshPreviews = useCallback(async () => {
    try {
      const res = await api.previews();
      setPreviews(res.previews);
    } catch {}
  }, []);

  const refreshCatalog = useCallback(async () => {
    try {
      const res = await api.catalog();
      setCatalog(res.models);
    } catch {}
  }, []);

  const refresh = useCallback(
    async (withPreviews = false) => {
      try {
        const ov = await api.overview();
        setRows(ov.dashboard);
        setSettings(ov.settings);
        setJob(ov.job);
        setAlerts(ov.alerts);
        setCapabilities(ov.capabilities);
        if (withPreviews) {
          void refreshPreviews();
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : "连接 ModelPulse 本地服务失败");
      }
    },
    [refreshPreviews, showToast],
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const theme = params.get("theme");
    if (theme === "dark" || theme === "light") {
      document.documentElement.dataset.theme = theme;
    }
    void refresh(true);
    void refreshCatalog();
  }, [refresh, refreshCatalog]);

  useEffect(() => {
    if (!job.running) return;
    const timer = setInterval(async () => {
      try {
        const next = await api.state();
        setJob(next);
        const nextKeys = Object.keys(next.tasks || {}).sort().join(",");
        if (nextKeys !== prevTaskKeysRef.current || !next.running) {
          prevTaskKeysRef.current = nextKeys;
          await refresh(true);
        }
      } catch {}
    }, 1200);
    return () => clearInterval(timer);
  }, [job.running, refresh]);

  const handleRunPelican = async (modelIds: string[], opts?: { customPrompt?: string; source?: "manual" | "lab" }) => {
    try {
      const next = await api.runPelican(modelIds, opts);
      setJob(next);
      prevTaskKeysRef.current = Object.keys(next.tasks || {}).sort().join(",");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "启动智力测试失败");
    }
  };

  const handleRunAchilles = async (
    modelIds: string[],
    mode: "fast" | "deep" = "fast",
    source: "manual" | "lab" = "manual",
  ) => {
    try {
      const next = await api.runAchilles(modelIds, mode, source);
      setJob(next);
      prevTaskKeysRef.current = Object.keys(next.tasks || {}).sort().join(",");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "启动血统检测失败");
    }
  };

  const handleRunFullAll = async () => {
    const idleEnabled = rows
      .filter((r) => r.enabled && !job.tasks?.[r.modelId])
      .map((r) => r.modelId);
    if (!idleEnabled.length) {
      showToast("所有启用模型均已在检测中");
      return;
    }
    try {
      const next = await api.runFull(idleEnabled, "fast");
      setJob(next);
      prevTaskKeysRef.current = Object.keys(next.tasks || {}).sort().join(",");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "启动全量体检失败");
    }
  };

  const handleCancel = async (modelId?: string) => {
    try {
      const next = await api.cancel(modelId);
      setJob(next);
      await refresh(false);
    } catch {}
  };

  const handleConfirmAddModels = async () => {
    const picked = catalog
      .filter((m) => addSelected.has(m.id))
      .map((m) => ({
        modelId: m.id,
        displayName: m.name,
        provider: m.provider,
        channelClass: m.channelClass,
        claimedFamily: m.claimedFamily,
      }));
    if (!picked.length) return;
    try {
      const res = await api.addMonitored(picked);
      setRows(res.dashboard);
      setAddSelected(new Set());
      setShowAddModal(false);
      showToast(`已添加 ${picked.length} 个模型监控`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "添加监控失败");
    }
  };

  const handleRemoveModel = async (modelId: string) => {
    try {
      const res = await api.removeMonitored(modelId);
      setRows(res.dashboard);
      if (focusedModelId === modelId) setFocusedModelId(null);
      showToast(`已移除 ${modelId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "移除失败");
    }
  };

  const handleSetModelThreshold = async (modelId: string, customMinScore: number | null) => {
    try {
      const res = await api.setModelThreshold(modelId, customMinScore);
      setRows(res.dashboard);
      showToast(
        customMinScore === null
          ? "已清除自定义阈值，恢复自适应跌幅预警"
          : `已设置该模型专属预警下限 < ${customMinScore} 分`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存模型阈值失败");
    }
  };

  const handleOpenEvidence = async (runId: string) => {
    setDrawerLoading(true);
    setDrawerDetail(null);
    try {
      const detail = await api.pelicanDetail(runId);
      setDrawerDetail(detail);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "加载作品详情失败");
    } finally {
      setDrawerLoading(false);
    }
  };

  const existingIds = useMemo(() => new Set(rows.map((r) => r.modelId)), [rows]);
  const healthyCount = rows.filter((r) => r.productionStatus === "healthy").length;
  const degradedRows = useMemo(
    () => rows.filter((r) => r.productionStatus === "degraded"),
    [rows],
  );
  const spoofRows = useMemo(
    () => rows.filter((r) => r.productionStatus === "spoof" || r.latestVerdict === "suspected_spoof"),
    [rows],
  );
  const fleetAvg = useMemo(() => {
    const scored = rows.map((r) => r.latestScore).filter((s): s is number => s !== null);
    if (!scored.length) return null;
    return Math.round(scored.reduce((a, b) => a + b, 0) / scored.length);
  }, [rows]);

  const activeTaskCount = Object.keys(job.tasks || {}).length;
  const focusedIndex = focusedModelId ? rows.findIndex((r) => r.modelId === focusedModelId) : -1;
  const focusedRow = focusedIndex >= 0 ? rows[focusedIndex] : null;

  const drawerModelIndex = drawerDetail ? rows.findIndex((r) => r.modelId === drawerDetail.modelId) : -1;
  const drawerRow = drawerModelIndex >= 0 ? rows[drawerModelIndex] : null;

  return (
    <div className="app-shell">
      {/* === MINIMAL COMMERCIAL TOP BAR === */}
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <button
              type="button"
              className="brand-home-btn"
              onClick={() => setFocusedModelId(null)}
            >
              <span className="brand-mark" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 64 64" fill="none">
                  <path
                    d="M8 34H19L25 16L33 48L40 26L45 34H56"
                    stroke="#ffffff"
                    strokeWidth="6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="brand-name">ModelPulse</span>
            </button>

            {activeTaskCount > 0 && (
              <span className="topbar-live-pill">
                <span className="pulse-dot" />
                <span>{activeTaskCount} 个模型并行检测中</span>
                <button
                  type="button"
                  className="topbar-stop-all"
                  title="停止全部检测"
                  onClick={() => void handleCancel()}
                >
                  <IconStop size={10} />
                </button>
              </span>
            )}
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="topbar-ghost-btn"
              onClick={() => {
                setAddSelected(new Set());
                setShowAddModal(true);
                void refreshCatalog();
              }}
            >
              <IconPlus size={14} />
              <span>添加模型</span>
            </button>
            <button
              type="button"
              className="topbar-ghost-btn"
              onClick={() => {
                setShowLab(true);
                void refreshCatalog();
              }}
            >
              <IconFlask size={14} />
              <span>临时验证</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="设置与巡检"
              title="设置与巡检"
              onClick={() => {
                setShowSettings(true);
                void refreshCatalog();
              }}
            >
              <IconSettings size={16} />
            </button>
            {rows.length > 0 && !focusedRow && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleRunFullAll()}
              >
                <IconZap size={14} />
                <span>全量并行体检</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* === UNIFIED EXECUTIVE CANVAS === */}
      <main className="main-stage">
        <div className="stage-container">
          {settings && !settings.judgeModel && (
            <div className="notice-strip warn">
              <span>尚未配置第三方裁判模型，当前仅记录基础静态分。</span>
              <button type="button" className="link-btn" onClick={() => setShowSettings(true)}>
                前往配置
              </button>
            </div>
          )}

          {rows.length === 0 ? (
            <div className="empty-canvas">
              <div className="empty-glyph" aria-hidden="true">
                <svg width="38" height="38" viewBox="0 0 64 64" fill="none">
                  <path
                    d="M8 34H19L25 16L33 48L40 26L45 34H56"
                    stroke="var(--accent)"
                    strokeWidth="4.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
              <h2>实时洞察生产模型的智力波动与真伪</h2>
              <p>添加常用模型或第三方中转站，追踪智力基线曲线并排查隐性降智与套壳。</p>
              <div className="empty-actions">
                <button type="button" className="btn btn-primary" onClick={() => setShowAddModal(true)}>
                  添加监控模型
                </button>
                {settings && !settings.judgeModel && (
                  <button type="button" className="btn" onClick={() => setShowSettings(true)}>
                    配置视觉裁判
                  </button>
                )}
              </div>
            </div>
          ) : focusedRow && settings ? (
            <ModelFocusView
              row={focusedRow}
              rowIndex={focusedIndex}
              rows={rows}
              preview={previews[focusedRow.modelId]}
              settings={settings}
              job={job}
              timeWindow={timeWindow}
              onTimeWindowChange={setTimeWindow}
              onBack={() => setFocusedModelId(null)}
              onSelectModel={setFocusedModelId}
              onOpenEvidence={(runId) => void handleOpenEvidence(runId)}
              onRunPelican={(id) => handleRunPelican([id])}
              onRunAchilles={(id) => handleRunAchilles([id])}
              onCancelModel={(id) => handleCancel(id)}
              onRemoveModel={handleRemoveModel}
              onSetModelThreshold={handleSetModelThreshold}
            />
          ) : settings ? (
            <div className="executive-surface">
              {/* === BORDERLESS KPI SIGNAL STRIP === */}
              <div className="kpi-strip">
                <div className="kpi-cell">
                  <span className="kpi-label">在监综合智分</span>
                  <div className="kpi-value-row">
                    <span className="kpi-value" style={{ color: scoreColor(fleetAvg) }}>
                      {fleetAvg === null ? "—" : fleetAvg}
                    </span>
                    <span className="kpi-unit">/ 100</span>
                  </div>
                </div>

                <div className="kpi-divider" />

                <div className="kpi-cell">
                  <span className="kpi-label">智力健康度</span>
                  <div className="kpi-value-row">
                    <span className="kpi-value">{healthyCount}</span>
                    <span className="kpi-unit">/ {rows.length} 稳定</span>
                    {degradedRows.length > 0 && (
                      <button
                        type="button"
                        className="kpi-alert-link"
                        onClick={() => setFocusedModelId(degradedRows[0].modelId)}
                      >
                        <span className="status-dot sm danger" />
                        {degradedRows[0].displayName} 降智预警
                      </button>
                    )}
                  </div>
                </div>

                <div className="kpi-divider" />

                <div className="kpi-cell">
                  <span className="kpi-label">血统真伪</span>
                  <div className="kpi-value-row">
                    {spoofRows.length > 0 ? (
                      <button
                        type="button"
                        className="kpi-spoof-btn"
                        onClick={() => setFocusedModelId(spoofRows[0].modelId)}
                      >
                        <span className="status-dot danger" />
                        <span>
                          {spoofRows[0].displayName} · 疑似 {spoofRows[0].suspectedFamily || "套壳"}
                        </span>
                      </button>
                    ) : (
                      <span className="inline-status ok" style={{ fontSize: 16, fontWeight: 650 }}>
                        <span className="status-dot ok" />
                        未发现套壳异常
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* === HERO VISUALIZATION OBSERVATORY === */}
              <IntelligenceObservatory
                rows={rows}
                previews={previews}
                globalMinScore={settings.alerts.enableGlobalMinScore ? settings.alerts.minScoreThreshold : null}
                dropPercentThreshold={settings.alerts.dropPercentThreshold}
                timeWindow={timeWindow}
                highlightedModelId={highlightedModelId}
                onHoverModel={setHighlightedModelId}
                onTimeWindowChange={setTimeWindow}
                onFocusModel={setFocusedModelId}
                onSelectRun={(runId) => void handleOpenEvidence(runId)}
              />

              {/* === PRECISION TELEMETRY MATRIX === */}
              <ModelMatrix
                rows={rows}
                job={job}
                highlightedModelId={highlightedModelId}
                onHoverModel={setHighlightedModelId}
                onFocusModel={setFocusedModelId}
                onRunPelican={(id) => handleRunPelican([id])}
                onRunAchilles={(id) => handleRunAchilles([id])}
                onCancelModel={(id) => handleCancel(id)}
                onRemoveModel={handleRemoveModel}
              />
            </div>
          ) : null}
        </div>
      </main>

      {/* Add Monitored Models Modal */}
      {showAddModal && (
        <div className="drawer-backdrop center" onClick={() => setShowAddModal(false)}>
          <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <div>
                <h3>添加生产监控模型</h3>
                <span className="section-sub">按供应商分组浏览 MagPie 已接入模型</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setShowAddModal(false)} aria-label="关闭">
                <IconClose />
              </button>
            </div>
            <div className="drawer-body">
              <GroupedModelPicker
                catalog={catalog}
                selectedIds={addSelected}
                disabledIds={existingIds}
                onToggle={(id) => {
                  setAddSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  });
                }}
                onToggleGroup={(ids, select) => {
                  setAddSelected((prev) => {
                    const next = new Set(prev);
                    for (const id of ids) {
                      if (existingIds.has(id)) continue;
                      if (select) next.add(id);
                      else next.delete(id);
                    }
                    return next;
                  });
                }}
              />
            </div>
            <div className="drawer-foot">
              <span className="muted small">已选 {addSelected.size} 个新模型</span>
              <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={() => setShowAddModal(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={addSelected.size === 0}
                  onClick={() => void handleConfirmAddModels()}
                >
                  加入监控列表
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Lab Sheet Drawer */}
      {showLab && (
        <div className="drawer-backdrop" onClick={() => setShowLab(false)}>
          <aside className="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <div>
                <h3>临时验证实验室</h3>
                <span className="section-sub">单次探测任意模型，不干扰正式监控列表</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setShowLab(false)} aria-label="关闭">
                <IconClose />
              </button>
            </div>
            <div className="drawer-body">
              <LabView
                catalog={catalog}
                job={job}
                onRunPelican={async (ids, customPrompt) => {
                  await handleRunPelican(ids, { customPrompt, source: "lab" });
                  setShowLab(false);
                }}
                onRunAchilles={async (ids, mode) => {
                  await handleRunAchilles(ids, mode, "lab");
                  setShowLab(false);
                }}
                onInspectModel={(id) => {
                  setShowLab(false);
                  setFocusedModelId(id);
                }}
              />
            </div>
          </aside>
        </div>
      )}

      {settings && capabilities && (
        <SettingsDrawer
          open={showSettings}
          settings={settings}
          catalog={catalog}
          capabilities={capabilities}
          monitoredCount={rows.length}
          alerts={alerts}
          onClose={() => setShowSettings(false)}
          onSave={async (next) => {
            const saved = await api.saveSettings(next);
            setSettings(saved.settings);
            await refresh(false);
            showToast("配置已保存");
          }}
          onTestAlerts={async () => {
            const res = await api.testAlerts();
            return res.results;
          }}
        />
      )}

      <EvidenceDrawer
        detail={drawerDetail}
        baselineSubScores={drawerRow?.baselineSubScores}
        accentColor={seriesColor(drawerModelIndex >= 0 ? drawerModelIndex : 0)}
        loading={drawerLoading}
        onClose={() => {
          setDrawerDetail(null);
          setDrawerLoading(false);
        }}
      />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
