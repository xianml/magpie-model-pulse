import React, { useMemo, useState } from "react";
import type { ActiveJobState, CatalogModel } from "../../shared/types.ts";
import GroupedModelPicker from "./GroupedModelPicker.tsx";

interface LabViewProps {
  catalog: CatalogModel[];
  job: ActiveJobState;
  onRunPelican: (ids: string[], customPrompt?: string) => Promise<void>;
  onRunAchilles: (ids: string[], mode: "fast" | "deep") => Promise<void>;
  onInspectModel: (id: string) => void;
}

export default function LabView(props: LabViewProps) {
  const [selected, setSelected] = useState<string[]>([]);
  const [customPrompt, setCustomPrompt] = useState("");
  const [achillesMode, setAchillesMode] = useState<"fast" | "deep">("fast");
  const [showCustomPrompt, setShowCustomPrompt] = useState(false);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const toggle = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleGroup = (ids: string[], select: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return [...next];
    });
  };

  return (
    <section className="panel-section lab-stage">
      <div className="section-head">
        <div>
          <h2>临时验证实验室</h2>
          <span className="section-sub">
            抽测新接入的中转站或单跑一次鹈鹕与 Achilles 验证，不触发生产告警
          </span>
        </div>
        <div className="lab-actions">
          <div className="segmented compact">
            <button
              type="button"
              className={achillesMode === "fast" ? "active" : ""}
              onClick={() => setAchillesMode("fast")}
            >
              快速 ~24 词
            </button>
            <button
              type="button"
              className={achillesMode === "deep" ? "active" : ""}
              onClick={() => setAchillesMode("deep")}
            >
              深度 136 词
            </button>
          </div>
          <button
            type="button"
            className="btn"
            disabled={props.job.running || selected.length === 0}
            onClick={() => props.onRunAchilles(selected, achillesMode)}
          >
            验真 ({selected.length})
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={props.job.running || selected.length === 0}
            onClick={() => props.onRunPelican(selected, customPrompt.trim() || undefined)}
          >
            测智力 ({selected.length})
          </button>
        </div>
      </div>

      <div style={{ marginBottom: 14 }}>
        <button
          type="button"
          className="link-btn"
          onClick={() => setShowCustomPrompt((v) => !v)}
        >
          {showCustomPrompt ? "收起自定义题目" : "使用自定义测试题目（可选）"}
        </button>
        {showCustomPrompt && (
          <div className="field" style={{ marginTop: 8 }}>
            <textarea
              className="textarea"
              placeholder="留空即使用标准 pelican-svg-v1 动画题以保证纵向可比…"
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
            />
          </div>
        )}
      </div>

      <GroupedModelPicker
        catalog={props.catalog}
        selectedIds={selectedSet}
        onToggle={toggle}
        onToggleGroup={toggleGroup}
        onInspectModel={props.onInspectModel}
      />
    </section>
  );
}
