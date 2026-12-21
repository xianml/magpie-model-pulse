import React, { useMemo, useState } from "react";
import type { CatalogModel } from "../../shared/types.ts";
import { formatChannelClass } from "../utils.ts";

interface GroupedModelPickerProps {
  catalog: CatalogModel[];
  selectedIds: Set<string>;
  disabledIds?: Set<string>;
  onToggle: (modelId: string) => void;
  onToggleGroup?: (modelIds: string[], select: boolean) => void;
  onInspectModel?: (modelId: string) => void;
}

export default function GroupedModelPicker(props: GroupedModelPickerProps) {
  const { catalog, selectedIds, disabledIds } = props;
  const [search, setSearch] = useState("");
  const [activeProvider, setActiveProvider] = useState<string>("__all__");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const providers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of catalog) {
      counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [catalog]);

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map = new Map<string, CatalogModel[]>();
    for (const m of catalog) {
      if (activeProvider !== "__all__" && m.provider !== activeProvider) continue;
      if (
        q &&
        !m.id.toLowerCase().includes(q) &&
        !m.name.toLowerCase().includes(q) &&
        !m.provider.toLowerCase().includes(q)
      ) {
        continue;
      }
      const list = map.get(m.provider) ?? [];
      list.push(m);
      map.set(m.provider, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [catalog, search, activeProvider]);

  const toggleCollapse = (provider: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(provider)) next.delete(provider);
      else next.add(provider);
      return next;
    });
  };

  return (
    <div>
      <input
        className="input"
        style={{ width: "100%" }}
        placeholder="搜索模型名、ID 或供应商（如 claude / codex / openrouter / workbuddy）…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />

      <div className="provider-pills">
        <button
          type="button"
          className={`provider-pill ${activeProvider === "__all__" ? "active" : ""}`}
          onClick={() => setActiveProvider("__all__")}
        >
          全部供应商 ({catalog.length})
        </button>
        {providers.map(([prov, count]) => (
          <button
            key={prov}
            type="button"
            className={`provider-pill ${activeProvider === prov ? "active" : ""}`}
            onClick={() => setActiveProvider(prov)}
          >
            {prov} ({count})
          </button>
        ))}
      </div>

      {groups.length === 0 ? (
        <div className="muted small" style={{ padding: "22px 0", textAlign: "center" }}>
          没有匹配筛选条件的模型
        </div>
      ) : (
        <div className="provider-groups">
          {groups.map(([provider, models]) => {
            const isCollapsed = collapsed.has(provider);
            const selectable = models.filter((m) => !disabledIds?.has(m.id));
            const selectedInGroup = selectable.filter((m) => selectedIds.has(m.id)).length;
            const allSelected = selectable.length > 0 && selectedInGroup === selectable.length;
            const channelLabel = formatChannelClass(models[0].channelClass);

            return (
              <div key={provider} className="provider-group">
                <div className="provider-group-head" onClick={() => toggleCollapse(provider)}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span className="muted small">{isCollapsed ? "▸" : "▾"}</span>
                    <strong>{provider}</strong>
                    <span className="muted small">
                      {channelLabel} · {models.length} 个模型
                      {selectedInGroup > 0 ? ` · 已选 ${selectedInGroup}` : ""}
                    </span>
                  </div>
                  {props.onToggleGroup && selectable.length > 0 && (
                    <button
                      type="button"
                      className="link-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        props.onToggleGroup!(
                          selectable.map((m) => m.id),
                          !allSelected,
                        );
                      }}
                    >
                      {allSelected ? "取消全选" : "全选本组"}
                    </button>
                  )}
                </div>

                {!isCollapsed && (
                  <div className="catalog-list">
                    {models.map((m) => {
                      const isDisabled = Boolean(disabledIds?.has(m.id));
                      const isSelected = selectedIds.has(m.id);
                      return (
                        <div
                          key={m.id}
                          className={`catalog-item ${isSelected ? "selected" : ""}`}
                          style={isDisabled ? { opacity: 0.52, cursor: "default" } : undefined}
                          onClick={() => !isDisabled && props.onToggle(m.id)}
                        >
                          <input type="checkbox" checked={isDisabled || isSelected} disabled={isDisabled} readOnly />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="model-name">
                              {m.name}
                            </div>
                            <div className="model-id" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {m.id}
                            </div>
                            <div className="muted small">
                              {m.supportsVision ? "支持视觉" : "仅文本"}
                              {m.claimedFamily ? ` · ${m.claimedFamily}` : ""}
                              {isDisabled ? " · 已在监控" : ""}
                            </div>
                          </div>
                          {props.onInspectModel && (
                            <button
                              type="button"
                              className="link-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                props.onInspectModel!(m.id);
                              }}
                            >
                              趋势
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
