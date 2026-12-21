import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  buildProfileFromTemplate,
  pickUniqueTemplateName,
  resolveReadyTemplateCLIs,
} from "../../lib/agentTemplates";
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
import { SelectField } from "../SelectField";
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
  onOpenSettingsTab?: (tab: "cli" | "accounts") => void;
}

export function AddMemberTemplateModal({
  open,
  agents,
  harnesses,
  presets = [],
  uiStyle,
  onClose,
  onCreated,
  onOpenSettingsTab,
}: AddMemberTemplateModalProps) {
  const { L } = useI18n();
  const readyCLIs = useMemo(() => resolveReadyTemplateCLIs(harnesses, agents), [harnesses, agents]);
  const [adapter, setAdapter] = useState("");
  const [customName, setCustomName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setCustomName("");
    setError("");
    setAdapter((prev) => (prev && readyCLIs.some((h) => h.id === prev) ? prev : readyCLIs[0]?.id ?? ""));
  }, [open, readyCLIs]);

  if (!open) return null;

  const selectedCLI = readyCLIs.find((h) => h.id === adapter) ?? readyCLIs[0] ?? null;
  const cliOptions = readyCLIs.map((h) => ({
    value: h.id,
    label: h.viaBoundAccount && h.accountLabel ? `${h.label} · ${h.accountLabel}` : h.label,
    icon: <HarnessGlyph adapter={h.id} size={14} />,
  }));
  const existingNames = agents.flatMap((a) => [a.name, a.displayName].filter(Boolean));
  const baseLabel = (() => {
    if (!selectedCLI) return "";
    if (uiStyle === "catcafe") {
      const p = findCatCafePreset(presets, selectedCLI.id);
      if (p?.nickname) return p.nickname;
    }
    return selectedCLI.label;
  })();

  const handleApply = async (role: RoleTemplate) => {
    if (!selectedCLI || submitting) return;
    const raw = customName.trim() || `${baseLabel} ${role.shortLabel || role.label}`.trim();
    const displayName = pickUniqueTemplateName(raw, existingNames);
    setSubmitting(true);
    setError("");
    try {
      const created = await api.createAgent({
        name: displayName,
        displayName,
        adapter: selectedCLI.id,
        accountId: selectedCLI.accountId,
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
          {!selectedCLI ? (
            <div className="tpl-error">
              <div>{L("当前没有已就绪的 CLI 或可用绑定账号。", "No ready CLI or active linked account found.")}</div>
              {onOpenSettingsTab && (
                <div className="tpl-error-actions">
                  <button type="button" className="btn btn-sm" onClick={() => { onClose(); onOpenSettingsTab("cli"); }}>
                    {L("去安装 CLI", "Install CLI")}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => { onClose(); onOpenSettingsTab("accounts"); }}>
                    {L("去配置账号", "Configure accounts")}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="tpl-field-row">
                <SelectField
                  variant="field"
                  ariaLabel="CLI"
                  value={selectedCLI.id}
                  options={cliOptions}
                  onChange={setAdapter}
                />
                <input
                  type="text"
                  className="tpl-input"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder={L("留空自动按角色命名并去重", "Leave blank for auto-deduped role name")}
                  aria-label={L("成员名称", "Member name")}
                />
              </div>
              {selectedCLI.viaBoundAccount && (
                <p className="tpl-note">
                  {L(
                    `将复用已就绪成员绑定的账号${selectedCLI.accountLabel ? `（${selectedCLI.accountLabel}）` : ""}。`,
                    `Will reuse the active linked account${selectedCLI.accountLabel ? ` (${selectedCLI.accountLabel})` : ""}.`,
                  )}
                </p>
              )}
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
