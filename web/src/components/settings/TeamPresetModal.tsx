import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  buildProfileFromTemplate,
  enableA2ACollabPlaybook,
  planTeamPreset,
  type PlannedTeamMember,
} from "../../lib/agentTemplates";
import {
  api,
  type Agent,
  type AgentTemplatesCatalog,
  type CatCafePreset,
  type DetectedHarness,
  type UIStyle,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { findCatCafePreset } from "../../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "../AgentAvatar";
import "./AgentTemplates.css";

interface TeamPresetModalProps {
  open: boolean;
  agents: Agent[];
  harnesses: DetectedHarness[];
  presets?: CatCafePreset[];
  uiStyle: UIStyle;
  onClose: () => void;
  onCompleted: (summary: string) => Promise<void> | void;
}

function sortReadyHarnesses(harnesses: DetectedHarness[]): DetectedHarness[] {
  const ready = harnesses.filter((h) => h.installed && h.authStatus !== "logged_out");
  return [...ready].sort((a, b) => (a.authStatus === "logged_in" ? 0 : 1) - (b.authStatus === "logged_in" ? 0 : 1));
}

function useTeamPresetData(open: boolean, presetId: string, setPresetId: (id: string) => void) {
  const [catalog, setCatalog] = useState<AgentTemplatesCatalog | null>(null);
  const [playbookAlreadyOn, setPlaybookAlreadyOn] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setLoadError("");
    Promise.all([api.getAgentTemplates(), api.getLibrary().catch(() => null)])
      .then(([cat, lib]) => {
        if (!alive) return;
        setCatalog(cat);
        if (cat.presets.length > 0 && !cat.presets.some((p) => p.id === presetId)) {
          setPresetId(cat.presets[0].id);
        }
        setPlaybookAlreadyOn(Boolean(lib?.instrSets?.find((s) => s.id === "a2a-collab")?.on));
      })
      .catch((e) => {
        if (alive) setLoadError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, presetId, setPresetId]);

  return { catalog, playbookAlreadyOn, loading, loadError };
}

function TeamPresetPlanList({ plan }: { plan: PlannedTeamMember[] }) {
  return (
    <div className="tpl-plan-list">
      {plan.map((item) => (
        <div key={`${item.role.id}-${item.displayName}`} className="tpl-plan-row">
          <AgentAvatar
            agent={{ name: item.displayName, displayName: item.displayName, avatar: "", color: "", adapter: item.adapter }}
            size={AVATAR_SIZE.chip}
          />
          <div className="tpl-plan-main">
            <div className="tpl-plan-name">{item.displayName}</div>
            <div className="tpl-plan-sub">{item.role.summary}</div>
          </div>
          <span className="tpl-plan-cli">
            <HarnessGlyph adapter={item.adapter} size={14} />
            <span>{item.adapterLabel}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

function TeamPresetPlaybookToggle({
  playbookAlreadyOn,
  enablePlaybook,
  scopeLabels,
  onChange,
}: {
  playbookAlreadyOn: boolean;
  enablePlaybook: boolean;
  scopeLabels: string[];
  onChange: (checked: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="tpl-playbook-box">
      <label className="tpl-confirm-check">
        <input
          type="checkbox"
          checked={playbookAlreadyOn || enablePlaybook}
          disabled={playbookAlreadyOn}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {playbookAlreadyOn
            ? L("团队协作剧本（a2a-collab）已启用", "Team playbook (a2a-collab) is already enabled")
            : L("同时启用团队协作剧本（a2a-collab，默认关闭）", "Also enable the team playbook (a2a-collab, off by default)")}
        </span>
      </label>
      <p className="tpl-note">
        {scopeLabels.length > 0
          ? L(
              `作用于 ${scopeLabels.join(" / ")} 的后续多成员协作会话；如已配置外部写回目标，会同步更新对应 CLI 指令文件。`,
              `Applies to ${scopeLabels.join(" / ")} in future multi-member sessions and syncs to configured external CLI files.`,
            )
          : L(
              "仅在猫咖多成员协作话题中执行，单人对话或离开猫咖时忽略。",
              "Follow only in multi-member Clowder collaboration. Ignore in solo chats.",
            )}
      </p>
    </div>
  );
}

async function executeTeamPresetPlan(params: {
  plan: PlannedTeamMember[];
  enablePlaybook: boolean;
  playbookAlreadyOn: boolean;
  L: (zh: string, en: string) => string;
}): Promise<string> {
  const { plan, enablePlaybook, playbookAlreadyOn, L } = params;
  const createdNames: string[] = [];
  try {
    for (const item of plan) {
      const created = await api.createAgent({
        name: item.displayName,
        displayName: item.displayName,
        adapter: item.adapter,
        customName: true,
        available: true,
        profile: {
          ...buildProfileFromTemplate(item.role),
          personality: item.role.personality,
          moments: "",
          autoUpdate: true,
          sources: [],
        },
      });
      createdNames.push(created.displayName || item.displayName);
    }
    let playbookNote = "";
    if (enablePlaybook && !playbookAlreadyOn) {
      const status = await enableA2ACollabPlaybook({
        getLibrary: () => api.getLibrary(),
        restoreBuiltin: (id) => api.restoreLibraryBuiltinInstrSet(id),
        updateInstrSet: (id, body) => api.updateLibraryInstrSet(id, body),
      });
      if (status === "enabled" || status === "restored_and_enabled") {
        playbookNote = L(" · 已开启协作剧本", " · Playbook enabled");
      }
    }
    return L(`已新增 ${createdNames.join("、")}${playbookNote}`, `Added ${createdNames.join(", ")}${playbookNote}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(
      createdNames.length > 0
        ? L(`已创建 ${createdNames.join("、")}，后续步骤失败：${msg}`, `Created ${createdNames.join(", ")}, but a later step failed: ${msg}`)
        : msg,
    );
  }
}

export function TeamPresetModal({
  open,
  agents,
  harnesses,
  presets = [],
  uiStyle,
  onClose,
  onCompleted,
}: TeamPresetModalProps) {
  const { L } = useI18n();
  const [presetId, setPresetId] = useState("pair");
  const [enablePlaybook, setEnablePlaybook] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const { catalog, playbookAlreadyOn, loading, loadError } = useTeamPresetData(open, presetId, setPresetId);

  useEffect(() => {
    if (open) {
      setEnablePlaybook(false);
      setSubmitError("");
    }
  }, [open]);

  const readyHarnesses = useMemo(() => sortReadyHarnesses(harnesses), [harnesses]);
  const activePreset = useMemo(
    () => catalog?.presets.find((p) => p.id === presetId) ?? catalog?.presets[0] ?? null,
    [catalog, presetId],
  );
  const plan = useMemo(() => {
    if (!catalog || !activePreset) return [];
    return planTeamPreset({
      preset: activePreset,
      roles: catalog.roles,
      readyHarnesses,
      existingAgents: agents,
      defaultNameForAdapter: (adapter, fallback) =>
        uiStyle === "catcafe" ? findCatCafePreset(presets, adapter)?.nickname || fallback : fallback,
    });
  }, [catalog, activePreset, readyHarnesses, agents, presets, uiStyle]);

  const scopeLabels = useMemo(
    () => Array.from(new Set(plan.map((item) => item.adapterLabel))),
    [plan],
  );

  if (!open) return null;
  const error = submitError || loadError;

  const handleSubmit = async () => {
    if (submitting || plan.length === 0) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      const summary = await executeTeamPresetPlan({ plan, enablePlaybook, playbookAlreadyOn, L });
      await onCompleted(summary);
      onClose();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tpl-modal-backdrop" role="dialog" aria-modal="true" aria-label={L("快速建队", "Build a team")}>
      <div className="tpl-modal">
        <div className="tpl-modal-head">
          <h3 className="tpl-modal-title">{L("快速建队", "Build a team")}</h3>
          <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={onClose} disabled={submitting}>
            <X size={15} />
          </button>
        </div>

        <div className="tpl-modal-body">
          {loading ? (
            <p className="tpl-note">{L("正在加载团队预设…", "Loading team presets…")}</p>
          ) : (
            <>
              {catalog && catalog.presets.length > 0 && (
                <div className="seg" role="tablist" aria-label={L("团队预设", "Team preset")}>
                  {catalog.presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={activePreset?.id === p.id}
                      className={`seg-btn${activePreset?.id === p.id ? " is-active" : ""}`}
                      onClick={() => setPresetId(p.id)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}

              <p className="tpl-note">
                {activePreset?.description || L("保留已有成员，按可用 CLI 动态分配新角色。", "Keep existing members and assign new roles across ready CLIs.")}
                {" "}
                {readyHarnesses.length === 1
                  ? L("当前仅 1 个就绪 CLI，将创建多角色分身并自动去重命名。", "Only 1 ready CLI found — role clones will be created with unique names.")
                  : readyHarnesses.length > 1
                    ? L("将按已就绪 CLI 轮流分配并自动去重命名。", "Roles will rotate across ready CLIs with unique names.")
                    : ""}
              </p>

              {readyHarnesses.length === 0 ? (
                <div className="tpl-error">
                  {L("当前没有已就绪的 CLI，请先前往设置安装或登录。", "No ready CLI found. Install or sign in via Settings first.")}
                </div>
              ) : (
                <TeamPresetPlanList plan={plan} />
              )}

              <TeamPresetPlaybookToggle
                playbookAlreadyOn={playbookAlreadyOn}
                enablePlaybook={enablePlaybook}
                scopeLabels={scopeLabels}
                onChange={setEnablePlaybook}
              />
            </>
          )}
          {error && <div className="tpl-error">{error}</div>}
        </div>

        <div className="tpl-modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={loading || submitting || plan.length === 0}
            onClick={() => void handleSubmit()}
          >
            {submitting ? L("创建中…", "Creating…") : L(`新增 ${plan.length} 位成员`, `Add ${plan.length} members`)}
          </button>
        </div>
      </div>
    </div>
  );
}
