import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { buildProfileFromTemplate, pickUniqueTemplateName } from "../../lib/agentTemplates";
import {
  api,
  type Agent,
  type CatCafePreset,
  type DetectedHarness,
  type RoleTemplate,
  type UIStyle,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { findCatCafePreset } from "../../lib/uiStyle";
import { HarnessGlyph } from "../AgentAvatar";
import { RoleTemplatePicker } from "./RoleTemplatePicker";
import "./AgentTemplates.css";

interface AddMemberTemplateModalProps {
  open: boolean;
  agents: Agent[];
  harnesses: DetectedHarness[];
  presets?: CatCafePreset[];
  uiStyle: UIStyle;
  onClose: () => void;
  onCreated: (created: Agent) => Promise<void> | void;
}

export function AddMemberTemplateModal({
  open,
  agents,
  harnesses,
  presets = [],
  uiStyle,
  onClose,
  onCreated,
}: AddMemberTemplateModalProps) {
  const { L } = useI18n();
  const readyHarnesses = useMemo(
    () => harnesses.filter((h) => h.installed && h.authStatus !== "logged_out"),
    [harnesses],
  );
  const [adapter, setAdapter] = useState("");
  const [customName, setCustomName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setCustomName("");
    setError("");
    setAdapter((prev) =>
      prev && readyHarnesses.some((h) => h.id === prev) ? prev : readyHarnesses[0]?.id ?? "",
    );
  }, [open, readyHarnesses]);

  if (!open) return null;

  const selectedHarness = readyHarnesses.find((h) => h.id === adapter) ?? readyHarnesses[0] ?? null;
  const existingNames = agents.flatMap((a) => [a.name, a.displayName].filter(Boolean));
  const baseLabel = (() => {
    if (!selectedHarness) return "";
    if (uiStyle === "catcafe") {
      const p = findCatCafePreset(presets, selectedHarness.id);
      if (p?.nickname) return p.nickname;
    }
    return selectedHarness.label;
  })();

  const handleApply = async (role: RoleTemplate) => {
    if (!selectedHarness || submitting) return;
    const raw = customName.trim() || `${baseLabel} ${role.shortLabel || role.label}`.trim();
    const displayName = pickUniqueTemplateName(raw, existingNames);
    setSubmitting(true);
    setError("");
    try {
      const created = await api.createAgent({
        name: displayName,
        displayName,
        adapter: selectedHarness.id,
        customName: true,
        available: true,
        profile: {
          ...buildProfileFromTemplate(role),
          personality: role.personality,
          moments: "",
          autoUpdate: true,
          sources: [],
        },
      });
      await onCreated(created);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tpl-modal-backdrop" role="dialog" aria-modal="true" aria-label={L("按角色模板新建成员", "Add member from role template")}>
      <div className="tpl-modal">
        <div className="tpl-modal-head">
          <h3 className="tpl-modal-title">{L("按角色模板新建成员", "Add member from role template")}</h3>
          <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={onClose} disabled={submitting}>
            <X size={15} />
          </button>
        </div>
        <div className="tpl-modal-body">
          {!selectedHarness ? (
            <div className="tpl-error">
              {L("当前没有已就绪的 CLI，请先前往设置安装或登录。", "No ready CLI found. Install or sign in via Settings first.")}
            </div>
          ) : (
            <>
              <div className="tpl-field-row">
                <HarnessGlyph adapter={selectedHarness.id} size={16} />
                <select
                  className="tpl-select"
                  aria-label="CLI"
                  value={selectedHarness.id}
                  onChange={(e) => setAdapter(e.target.value)}
                >
                  {readyHarnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.label}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className="tpl-input"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={L("留空自动按角色命名并去重", "Leave blank for auto-deduped role name")}
                  aria-label={L("成员名称", "Member name")}
                />
              </div>
              <RoleTemplatePicker
                submitLabel={L("创建成员", "Create member")}
                submitting={submitting}
                onApply={handleApply}
                onCancel={onClose}
              />
            </>
          )}
          {error && <div className="tpl-error">{error}</div>}
        </div>
      </div>
    </div>
  );
}
