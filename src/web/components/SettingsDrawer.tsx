import React, { useEffect, useMemo, useState } from "react";
import type {
  AlertLogEntry,
  CatalogModel,
  NotifyChannelConfig,
  PulseSettings,
  SystemCapabilities,
} from "../../shared/types.ts";
import { formatTime } from "../utils.ts";
import { IconClose } from "./Icons.tsx";

interface SettingsDrawerProps {
  open: boolean;
  settings: PulseSettings;
  catalog: CatalogModel[];
  capabilities: SystemCapabilities;
  monitoredCount: number;
  alerts: AlertLogEntry[];
  onClose: () => void;
  onSave: (next: PulseSettings) => Promise<void>;
  onTestAlerts: () => Promise<Array<{ type: string; ok: boolean; error?: string }>>;
}

type SettingsTab = "judge" | "schedule" | "alerts" | "community";

const CHANNEL_TYPES: Array<{ type: NotifyChannelConfig["type"]; label: string }> = [
  { type: "feishu", label: "飞书" },
  { type: "dingtalk", label: "钉钉" },
  { type: "wecom", label: "企业微信" },
  { type: "telegram", label: "Telegram" },
  { type: "ntfy", label: "ntfy" },
  { type: "bark", label: "Bark" },
  { type: "serverchan", label: "Server酱" },
  { type: "gotify", label: "Gotify" },
  { type: "webhook", label: "Webhook" },
];

export default function SettingsDrawer(props: SettingsDrawerProps) {
  const [section, setSection] = useState<SettingsTab>("judge");
  const [draft, setDraft] = useState<PulseSettings>(() => structuredClone(props.settings));
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  useEffect(() => {
    if (props.open) {
      setDraft(structuredClone(props.settings));
      setSaveMsg(null);
    }
  }, [props.open, props.settings]);

  const catalogByProvider = useMemo(() => {
    const map = new Map<string, CatalogModel[]>();
    for (const m of props.catalog) {
      const list = map.get(m.provider) ?? [];
      list.push(m);
      map.set(m.provider, list);
    }
    return [...map.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(
        ([provider, list]) =>
          [
            provider,
            list.sort((a, b) => Number(b.supportsVision) - Number(a.supportsVision) || a.id.localeCompare(b.id)),
          ] as const,
      );
  }, [props.catalog]);

  const dailyCallsEstimate = useMemo(() => {
    const n = Math.max(1, props.monitoredCount);
    const pelPerDay = draft.pelicanSchedule.enabled ? (1440 / draft.pelicanSchedule.intervalMinutes) * n * 2 : 0;
    const achPerDay = draft.achillesSchedule.enabled ? (1440 / draft.achillesSchedule.intervalMinutes) * n * 24 : 0;
    return { pelPerDay: Math.round(pelPerDay), achPerDay: Math.round(achPerDay) };
  }, [draft, props.monitoredCount]);

  if (!props.open) return null;

  const save = async () => {
    setSaving(true);
    setSaveMsg(null);
    try {
      await props.onSave(draft);
      setSaveMsg("配置已保存并立即生效");
    } catch (err) {
      setSaveMsg(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const addChannel = (type: NotifyChannelConfig["type"]) => {
    setDraft((d) => ({
      ...d,
      alerts: { ...d.alerts, channels: [...d.alerts.channels, { type }] },
    }));
  };

  const updateChannel = (idx: number, patch: Partial<NotifyChannelConfig>) => {
    setDraft((d) => ({
      ...d,
      alerts: {
        ...d.alerts,
        channels: d.alerts.channels.map((c, i) => (i === idx ? { ...c, ...patch } : c)),
      },
    }));
  };

  const removeChannel = (idx: number) => {
    setDraft((d) => ({
      ...d,
      alerts: { ...d.alerts, channels: d.alerts.channels.filter((_, i) => i !== idx) },
    }));
  };

  const handleTestPush = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      await props.onSave(draft);
      const res = await props.onTestAlerts();
      const ok = res.filter((r) => r.ok).length;
      setTestResult(
        `测试完成：${ok}/${res.length} 个通道推送成功` +
          (ok < res.length
            ? `（${res
                .filter((r) => !r.ok)
                .map((r) => `${r.type}: ${r.error}`)
                .join("; ")}）`
            : ""),
      );
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : "测试推送失败");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={props.onClose}>
      <aside className="drawer-panel settings-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <h3>设置与巡检</h3>
            <div className="section-sub">本机 SQLite 占用 {(props.capabilities.storageBytes / 1024).toFixed(1)} KB</div>
          </div>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label="关闭设置">
            <IconClose />
          </button>
        </div>

        <div className="drawer-tabs">
          <div className="segmented full">
            <button type="button" className={section === "judge" ? "active" : ""} onClick={() => setSection("judge")}>
              裁判与思考
            </button>
            <button type="button" className={section === "schedule" ? "active" : ""} onClick={() => setSection("schedule")}>
              周期巡检
            </button>
            <button type="button" className={section === "alerts" ? "active" : ""} onClick={() => setSection("alerts")}>
              告警推送
            </button>
            <button type="button" className={section === "community" ? "active" : ""} onClick={() => setSection("community")}>
              公共基线
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {section === "judge" && (
            <div className="settings-stack">
              <div className="inline-meta-bar">
                <span className={`status-dot ${props.capabilities.chromeAvailable ? "ok" : "warn"}`} />
                <span>
                  {props.capabilities.chromeAvailable
                    ? "本机 Chrome 离屏 4 帧拍照就绪"
                    : "未检测到 Chrome，将自动降级为纯代码裁判"}
                </span>
              </div>

              <div className="field">
                <label>第三方裁判模型（直接复用 MagPie 模型库）</label>
                <select
                  className="select"
                  value={draft.judgeModel}
                  onChange={(e) => setDraft({ ...draft, judgeModel: e.target.value })}
                >
                  <option value="">未选择（仅运行 D1 静态门控）</option>
                  {catalogByProvider.map(([provider, models]) => (
                    <optgroup key={provider} label={`${provider} (${models.length})`}>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.supportsVision ? "[视觉] " : "[文本] "}
                          {m.name} ({m.id})
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <span className="field-hint">推荐选择视觉模型，由本机 Chrome 截 4 帧关键图发给 VLM 做五大认知瓶颈验收。</span>
              </div>

              <div className="field">
                <label>裁判模式</label>
                <select
                  className="select"
                  value={draft.judgeMode}
                  onChange={(e) => setDraft({ ...draft, judgeMode: e.target.value as PulseSettings["judgeMode"] })}
                >
                  <option value="auto">自动（优先 4 帧视觉裁判，无 Chrome 时降级代码裁判）</option>
                  <option value="vision">强制视觉 4 帧裁判</option>
                  <option value="code">纯代码裁判（更省视觉 Token）</option>
                </select>
              </div>

              <div className="field">
                <label>鹈鹕智力测试 · Thinking 思考档位</label>
                <select
                  className="select"
                  value={draft.pelicanReasoningEffort}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      pelicanReasoningEffort: e.target.value as PulseSettings["pelicanReasoningEffort"],
                    })
                  }
                >
                  <option value="default">模型默认（贴近生产真实水平，推荐）</option>
                  <option value="none">关闭 Thinking（none，最快最省额度）</option>
                  <option value="low">低思考（low）</option>
                  <option value="medium">中思考（medium）</option>
                  <option value="high">高思考（high）</option>
                </select>
                <span className="field-hint">
                  若某上游模型强制思考（如 workbuddy/hy4std 仅开放 high），上游会忽略关闭参数。
                </span>
              </div>

              <div className="field">
                <label>防套壳探测（Achilles）· Thinking 思考档位</label>
                <select
                  className="select"
                  value={draft.achillesReasoningEffort}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      achillesReasoningEffort: e.target.value as PulseSettings["achillesReasoningEffort"],
                    })
                  }
                >
                  <option value="none">关闭 Thinking（none，强烈推荐，快 3 到 5 倍）</option>
                  <option value="low">低思考（low）</option>
                  <option value="default">跟随模型默认</option>
                </select>
              </div>

              <div className="form-grid">
                <div className="field">
                  <label>多模型并发数</label>
                  <select
                    className="select"
                    value={draft.concurrency}
                    onChange={(e) => setDraft({ ...draft, concurrency: Number(e.target.value) })}
                  >
                    <option value={1}>1（串行）</option>
                    <option value={2}>2（双路）</option>
                    <option value={3}>3（三路，推荐）</option>
                    <option value={4}>4（四路）</option>
                  </select>
                </div>
                <div className="field">
                  <label>单次生成超时上限（秒）</label>
                  <input
                    className="input"
                    type="number"
                    min={30}
                    max={900}
                    value={Math.round(draft.timeoutMs / 1000)}
                    onChange={(e) => setDraft({ ...draft, timeoutMs: Number(e.target.value) * 1000 })}
                  />
                </div>
              </div>

              <div className="field">
                <label>动画作品本地存储上限（MiB，超限 LRU 淘汰正文但保留分数曲线）</label>
                <input
                  className="input"
                  type="number"
                  min={4}
                  max={512}
                  value={draft.maxArtworkStorageMb}
                  onChange={(e) => setDraft({ ...draft, maxArtworkStorageMb: Number(e.target.value) })}
                />
              </div>
            </div>
          )}

          {section === "schedule" && (
            <div className="settings-stack">
              <div className="toggle-row">
                <div>
                  <strong>定时智力巡检（鹈鹕 + 裁判）</strong>
                  <div className="field-hint">
                    {props.capabilities.nextPelicanRunAt
                      ? `下次巡检：${formatTime(props.capabilities.nextPelicanRunAt)}`
                      : "当前已暂停"}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.pelicanSchedule.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      pelicanSchedule: { ...draft.pelicanSchedule, enabled: e.target.checked },
                    })
                  }
                />
              </div>

              <div className="field">
                <label>智力巡检周期</label>
                <select
                  className="select"
                  value={draft.pelicanSchedule.intervalMinutes}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      pelicanSchedule: { ...draft.pelicanSchedule, intervalMinutes: Number(e.target.value) },
                    })
                  }
                >
                  <option value={60}>每 1 小时</option>
                  <option value={180}>每 3 小时</option>
                  <option value={360}>每 6 小时（推荐）</option>
                  <option value={720}>每 12 小时</option>
                  <option value={1440}>每 24 小时</option>
                  <option value={4320}>每 3 天</option>
                </select>
              </div>

              <hr className="hairline-sep" />

              <div className="toggle-row">
                <div>
                  <strong>定时血统验真（分级 Achilles Tokens）</strong>
                  <div className="field-hint">
                    {props.capabilities.nextAchillesRunAt
                      ? `下次验真：${formatTime(props.capabilities.nextAchillesRunAt)}`
                      : "当前已暂停"}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.achillesSchedule.enabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      achillesSchedule: { ...draft.achillesSchedule, enabled: e.target.checked },
                    })
                  }
                />
              </div>

              <div className="field">
                <label>血统巡检周期</label>
                <select
                  className="select"
                  value={draft.achillesSchedule.intervalMinutes}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      achillesSchedule: { ...draft.achillesSchedule, intervalMinutes: Number(e.target.value) },
                    })
                  }
                >
                  <option value={360}>每 6 小时</option>
                  <option value={720}>每 12 小时</option>
                  <option value={1440}>每 24 小时（推荐）</option>
                  <option value={4320}>每 3 天</option>
                  <option value={10080}>每 7 天</option>
                </select>
              </div>

              <label className="check-inline">
                <input
                  type="checkbox"
                  checked={draft.achillesSchedule.autoEscalateDeep}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      achillesSchedule: { ...draft.achillesSchedule, autoEscalateDeep: e.target.checked },
                    })
                  }
                />
                <span>快速筛查发现异常时自动升级全量 136 词复核</span>
              </label>

              {(draft.pelicanSchedule.enabled || draft.achillesSchedule.enabled) && (
                <div className="notice-strip warn" style={{ marginBottom: 0 }}>
                  <span>
                    预计每日调用：智力约 <b>{dailyCallsEstimate.pelPerDay}</b> 次（含裁判），血统约{" "}
                    <b>{dailyCallsEstimate.achPerDay}</b> 次极短复述请求。请确认符合所选供应商自动化条款。
                  </span>
                </div>
              )}
            </div>
          )}

          {section === "alerts" && (
            <div className="settings-stack">
              <div className="form-grid">
                <div className="field">
                  <label>较自身基线跌幅预警（%）</label>
                  <input
                    className="input"
                    type="number"
                    min={5}
                    max={60}
                    value={draft.alerts.dropPercentThreshold}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        alerts: { ...draft.alerts, dropPercentThreshold: Number(e.target.value) },
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>基线最少累积样本（次）</label>
                  <input
                    className="input"
                    type="number"
                    min={2}
                    max={10}
                    value={draft.alerts.baselineMinSamples}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        alerts: { ...draft.alerts, baselineMinSamples: Number(e.target.value) },
                      })
                    }
                  />
                </div>
              </div>
              <span className="field-hint" style={{ marginTop: -6 }}>
                每个模型独立累积历史中位数基线，冷启动阶段不误报降智；也可在各模型详情页单独设定专属下限。
              </span>

              <div className="toggle-row">
                <div>
                  <strong>启用全局固定分数下限（可选）</strong>
                  <div className="field-hint">
                    默认关闭；开启后，任意模型低于该固定分数即触发预警（含冷启动模型）
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.alerts.enableGlobalMinScore}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      alerts: { ...draft.alerts, enableGlobalMinScore: e.target.checked },
                    })
                  }
                />
              </div>

              {draft.alerts.enableGlobalMinScore && (
                <div className="field">
                  <label>全局固定下限分数（5 到 98）</label>
                  <input
                    className="input"
                    type="number"
                    min={5}
                    max={98}
                    value={draft.alerts.minScoreThreshold}
                    onChange={(e) =>
                      setDraft({ ...draft, alerts: { ...draft.alerts, minScoreThreshold: Number(e.target.value) } })
                    }
                  />
                </div>
              )}

              <div className="form-grid">
                <div className="field">
                  <label>同类告警冷却（分钟）</label>
                  <input
                    className="input"
                    type="number"
                    min={5}
                    max={10080}
                    value={draft.alerts.cooldownMinutes}
                    onChange={(e) =>
                      setDraft({ ...draft, alerts: { ...draft.alerts, cooldownMinutes: Number(e.target.value) } })
                    }
                  />
                </div>
                <div className="field">
                  <label>疑似套壳告警</label>
                  <div className="toggle-row compact">
                    <span>检出疑似套壳立即推送</span>
                    <input
                      type="checkbox"
                      checked={draft.alerts.alertOnSpoof}
                      onChange={(e) =>
                        setDraft({ ...draft, alerts: { ...draft.alerts, alertOnSpoof: e.target.checked } })
                      }
                    />
                  </div>
                </div>
              </div>

              <div className="toggle-row">
                <div>
                  <strong>复用 MagPie Notify 插件推送渠道</strong>
                  <div className="field-hint">
                    {props.capabilities.gatewayNotifyDetected
                      ? `已发现 ${props.capabilities.gatewayNotifyChannelCount} 个 gateway-notify 渠道，开启后自动复用`
                      : "未检测到 gateway-notify 配置，可在下方直接添加独立渠道"}
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.alerts.reuseGatewayNotify}
                  onChange={(e) =>
                    setDraft({ ...draft, alerts: { ...draft.alerts, reuseGatewayNotify: e.target.checked } })
                  }
                />
              </div>

              <div className="channel-adder">
                <span className="field-hint">添加推送渠道：</span>
                <div className="channel-pills">
                  {CHANNEL_TYPES.map((ct) => (
                    <button key={ct.type} type="button" className="btn btn-sm" onClick={() => addChannel(ct.type)}>
                      + {ct.label}
                    </button>
                  ))}
                </div>
              </div>

              {draft.alerts.channels.map((ch, idx) => (
                <div key={idx} className="channel-item">
                  <div className="channel-item-head">
                    <strong>{CHANNEL_TYPES.find((t) => t.type === ch.type)?.label || ch.type}</strong>
                    <button type="button" className="link-btn danger" onClick={() => removeChannel(idx)}>
                      删除
                    </button>
                  </div>
                  <div className="form-grid">
                    {(ch.type === "feishu" || ch.type === "dingtalk" || ch.type === "wecom") && (
                      <div className="field">
                        <label>Webhook URL</label>
                        <input
                          className="input"
                          value={ch.webhook || ""}
                          placeholder="https://..."
                          onChange={(e) => updateChannel(idx, { webhook: e.target.value })}
                        />
                      </div>
                    )}
                    {(ch.type === "feishu" || ch.type === "dingtalk") && (
                      <div className="field">
                        <label>加签 Secret（可选）</label>
                        <input
                          className="input"
                          type="password"
                          value={ch.secret || ""}
                          onChange={(e) => updateChannel(idx, { secret: e.target.value })}
                        />
                      </div>
                    )}
                    {ch.type === "telegram" && (
                      <>
                        <div className="field">
                          <label>Bot Token</label>
                          <input
                            className="input"
                            type="password"
                            value={ch.token || ""}
                            onChange={(e) => updateChannel(idx, { token: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label>Chat ID</label>
                          <input
                            className="input"
                            value={String(ch.chatId ?? "")}
                            onChange={(e) => updateChannel(idx, { chatId: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {ch.type === "ntfy" && (
                      <>
                        <div className="field">
                          <label>Topic</label>
                          <input
                            className="input"
                            value={ch.topic || ""}
                            onChange={(e) => updateChannel(idx, { topic: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label>Server</label>
                          <input
                            className="input"
                            value={ch.server || ""}
                            placeholder="https://ntfy.sh"
                            onChange={(e) => updateChannel(idx, { server: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {(ch.type === "bark" || ch.type === "serverchan") && (
                      <div className="field">
                        <label>{ch.type === "bark" ? "Device Key" : "SendKey"}</label>
                        <input
                          className="input"
                          type="password"
                          value={ch.key || ""}
                          onChange={(e) => updateChannel(idx, { key: e.target.value })}
                        />
                      </div>
                    )}
                    {ch.type === "gotify" && (
                      <>
                        <div className="field">
                          <label>Server URL</label>
                          <input
                            className="input"
                            value={ch.server || ""}
                            onChange={(e) => updateChannel(idx, { server: e.target.value })}
                          />
                        </div>
                        <div className="field">
                          <label>App Token</label>
                          <input
                            className="input"
                            type="password"
                            value={ch.token || ""}
                            onChange={(e) => updateChannel(idx, { token: e.target.value })}
                          />
                        </div>
                      </>
                    )}
                    {ch.type === "webhook" && (
                      <div className="field">
                        <label>Webhook URL</label>
                        <input
                          className="input"
                          value={ch.url || ""}
                          placeholder="https://..."
                          onChange={(e) => updateChannel(idx, { url: e.target.value })}
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}

              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <button type="button" className="btn" disabled={testing} onClick={handleTestPush}>
                  {testing ? "发送中…" : "保存并发送测试推送"}
                </button>
                {testResult && <span className="field-hint">{testResult}</span>}
              </div>

              {props.alerts.length > 0 && (
                <details className="evidence-disclosure">
                  <summary>最近告警记录（{props.alerts.length} 条）</summary>
                  <div className="code-block" style={{ marginTop: 8 }}>
                    {props.alerts
                      .slice(0, 10)
                      .map((a) => `[${formatTime(a.createdAt)}] ${a.delivered ? "已达" : "记录"} ${a.title}`)
                      .join("\n")}
                  </div>
                </details>
              )}
            </div>
          )}

          {section === "community" && (
            <div className="settings-stack">
              <div className="empty-inline">
                <strong>全网公共众包基准库（Phase 2 规划）</strong>
                <p style={{ margin: "8px 0 0" }}>
                  二期接入轻量公共聚合后端后，你可以选择「匿名上报脱敏指标」或「只读拉取」，在个人曲线上叠加全网官方直连模型的 P25–P50–P75 置信区间带，一眼分辨是全网降智还是仅自己账号被降智。当前 Phase 1 默认纯本地离线运行，零外部数据上传。
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="drawer-foot">
          <span className="field-hint" style={{ marginRight: "auto" }}>
            {saveMsg || ""}
          </span>
          <button type="button" className="btn" onClick={props.onClose}>
            关闭
          </button>
          <button type="button" className="btn btn-primary" disabled={saving} onClick={save}>
            {saving ? "保存中…" : "保存配置"}
          </button>
        </div>
      </aside>
    </div>
  );
}
