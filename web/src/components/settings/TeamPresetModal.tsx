import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildProfileFromTemplate,
  createEmptyTeamExecutionState,
  enableA2ACollabPlaybook,
  executeTeamPresetStepwise,
  planTeamPreset,
  resolveA2ACollabScope,
  resolveReadyTemplateCLIs,
  shouldUnlockTeamPlan,
  type A2ACollabScope,
  type PlannedTeamMember,
  type TeamExecutionState,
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
  onOpenSettingsTab?: (tab: "cli" | "accounts") => void;
  onOpenLibrary?: (focusInstrSetId?: string) => void;
}

const DEFAULT_SCOPE: A2ACollabScope = { mode: "all", targetLabels: [], externalSyncLabels: [] };

function useTeamPresetData(open: boolean, setPresetId: (id: string) => void) {
  const [catalog, setCatalog] = useState<AgentTemplatesCatalog | null>(null);
  const [playbookAlreadyOn, setPlaybookAlreadyOn] = useState(false);
  const [scope, setScope] = useState<A2ACollabScope>(DEFAULT_SCOPE);
  const [libraryError, setLibraryError] = useState("");
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  const loadLibraryState = useCallback(async (isAlive: () => boolean = () => true) => {
    setLibraryLoading(true);
    setLibraryError("");
    try {
      const lib = await api.getLibrary();
      if (!isAlive()) return;
      setPlaybookAlreadyOn(Boolean(lib.instrSets?.find((s) => s.id === "a2a-collab")?.on));
      setScope(
        resolveA2ACollabScope({
          instrSets: lib.instrSets,
          targets: lib.targets,
          globalInstrAgents: lib.instrAgents,
        }),
      );
    } catch (e) {
      if (!isAlive()) return;
      setPlaybookAlreadyOn(false);
      setLibraryError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isAlive()) setLibraryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setLoadError("");
    api
      .getAgentTemplates()
      .then((cat) => {
        if (!alive) return;
        setCatalog(cat);
        if (cat.presets.length > 0) setPresetId(cat.presets[0].id);
      })
      .catch((e) => {
        if (alive) setLoadError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    void loadLibraryState(() => alive);
    return () => {
      alive = false;
    };
  }, [open, setPresetId, loadLibraryState]);

  const retryLibrary = useCallback(() => {
    void loadLibraryState();
  }, [loadLibraryState]);

  return { catalog, playbookAlreadyOn, scope, libraryError, libraryLoading, retryLibrary, loading, loadError };
}

function TeamPresetPlanList({ plan, completedKeys }: { plan: PlannedTeamMember[]; completedKeys: Set<string> }) {
  const { L } = useI18n();
  return (
    <div className="tpl-plan-list">
      {plan.map((item) => {
        const done = completedKeys.has(item.key);
        return (
          <div key={item.key} className="tpl-plan-row">
            <AgentAvatar
              agent={{ name: item.displayName, displayName: item.displayName, avatar: "", color: "", adapter: item.adapter }}
              size={AVATAR_SIZE.chip}
            />
            <div className="tpl-plan-main">
              <div className="tpl-plan-name">{item.displayName}</div>
              <div className="tpl-plan-sub">{done ? L("已创建", "Created") : item.role.summary}</div>
            </div>
            <span className="tpl-plan-cli">
              <HarnessGlyph adapter={item.adapter} size={14} />
              <span>{item.accountLabel ? `${item.adapterLabel} · ${item.accountLabel}` : item.adapterLabel}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

function TeamPresetPlaybookToggle({
  playbookAlreadyOn, enablePlaybook, scope, libraryError, libraryLoading, disabled,
  onChange, onRetryLibrary, onConfigureTargets,
}: {
  playbookAlreadyOn: boolean;
  enablePlaybook: boolean;
  scope: A2ACollabScope;
  libraryError: string;
  libraryLoading: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  onRetryLibrary: () => void;
  onConfigureTargets?: () => void;
}) {
  const { L } = useI18n();
  const playbookBlocked = Boolean(libraryError) || scope.mode === "none";
  const noteText = (() => {
    if (libraryError) {
      return L(
        "资源库状态暂不可用，暂无法确认剧本生效范围；普通建队不受影响。",
        "Library status is unavailable, so playbook scope cannot be verified yet. Building a team still works.",
      );
    }
    if (libraryLoading) {
      return L("正在读取资源库作用域…", "Checking Library instruction scope…");
    }
    if (scope.mode === "none") {
      return L(
        "当前未选择生效目标（请在资源库中勾选目标成员后生效）。",
        "No target CLIs selected in Library yet (pick targets in Library for it to take effect).",
      );
    }
    if (scope.mode === "picked") {
      const targetText = scope.targetLabels.join(" / ");
      return scope.externalSyncLabels.length > 0
        ? L(
            `仅对资源库中已勾选的目标（${targetText}）生效；外部文件同步至 ${scope.externalSyncLabels.join(" / ")}。仅在猫咖多成员协作话题中执行。`,
            `Applies only to selected Library targets (${targetText}); external files sync to ${scope.externalSyncLabels.join(" / ")}. Multi-member Clowder chats only.`,
          )
        : L(
            `仅对资源库中已勾选的目标（${targetText}）生效（不写入外部 CLI 全局文件）。仅在猫咖多成员协作话题中执行。`,
            `Applies only to selected Library targets (${targetText}) without writing external global CLI files. Multi-member Clowder chats only.`,
          );
    }
    return scope.externalSyncLabels.length > 0
      ? L(
          `适用于猫咖多成员协作；并同步写入已开启外部同步的 CLI（${scope.externalSyncLabels.join(" / ")}）。单人对话或离开猫咖时忽略。`,
          `Applies to multi-member Clowder collaboration, and syncs to externally enabled CLIs (${scope.externalSyncLabels.join(" / ")}). Ignored in solo chats.`,
        )
      : L(
          "适用于猫咖多成员协作（不写入外部 CLI 全局文件）。单人对话或离开猫咖时忽略。",
          "Applies to multi-member Clowder collaboration (without writing external global CLI files). Ignored in solo chats.",
        );
  })();

  return (
    <div className="tpl-playbook-box">
      <label className="tpl-confirm-check">
        <input
          type="checkbox"
          checked={Boolean(!playbookBlocked && (playbookAlreadyOn || enablePlaybook))}
          disabled={playbookAlreadyOn || disabled || playbookBlocked || libraryLoading}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>
          {playbookAlreadyOn && !libraryError
            ? L("团队协作剧本（a2a-collab）已启用", "Team playbook (a2a-collab) is already enabled")
            : L("同时启用团队协作剧本（a2a-collab，默认关闭）", "Also enable the team playbook (a2a-collab, off by default)")}
        </span>
      </label>
      <p className="tpl-note">{noteText}</p>
      {(libraryError || (scope.mode === "none" && !libraryLoading && onConfigureTargets)) && (
        <div className="tpl-error-actions">
          {libraryError && (
            <button type="button" className="btn btn-sm" onClick={onRetryLibrary} disabled={libraryLoading}>
              {libraryLoading ? L("重试中…", "Retrying…") : L("重试读取", "Retry")}
            </button>
          )}
          {!libraryError && scope.mode === "none" && onConfigureTargets && (
            <button type="button" className="btn btn-sm" onClick={onConfigureTargets}>
              {L("配置生效目标", "Configure targets")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function TeamPresetModal({
  open, agents, harnesses, presets = [], uiStyle,
  onClose, onCompleted, onOpenSettingsTab, onOpenLibrary,
}: TeamPresetModalProps) {
  const { L } = useI18n();
  const [presetId, setPresetId] = useState("pair");
  const [enablePlaybook, setEnablePlaybook] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [execState, setExecState] = useState<TeamExecutionState>(createEmptyTeamExecutionState);
  const lockedPlanRef = useRef<PlannedTeamMember[] | null>(null);
  const { catalog, playbookAlreadyOn, scope, libraryError, libraryLoading, retryLibrary, loading, loadError } = useTeamPresetData(open, setPresetId);

  useEffect(() => {
    if (open) {
      setEnablePlaybook(false);
      setSubmitError("");
      setExecState(createEmptyTeamExecutionState());
      lockedPlanRef.current = null;
    }
  }, [open]);

  const readyCLIs = useMemo(() => resolveReadyTemplateCLIs(harnesses, agents), [harnesses, agents]);
  const activePreset = useMemo(
    () => catalog?.presets.find((p) => p.id === presetId) ?? catalog?.presets[0] ?? null,
    [catalog, presetId],
  );
  const computedPlan = useMemo(() => {
    if (!catalog || !activePreset) return [];
    return planTeamPreset({
      preset: activePreset,
      roles: catalog.roles,
      readyHarnesses: readyCLIs,
      existingAgents: agents,
      defaultNameForAdapter: (adapter, fallback) =>
        uiStyle === "catcafe" ? findCatCafePreset(presets, adapter)?.nickname || fallback : fallback,
    });
  }, [catalog, activePreset, readyCLIs, agents, presets, uiStyle]);

  const plan = lockedPlanRef.current ?? computedPlan;
  if (!open) return null;

  const canEnablePlaybook = enablePlaybook && !libraryError && !libraryLoading && scope.mode !== "none";
  const hasPartialProgress = execState.completedKeys.size > 0 || execState.membersDone;
  const remainingCount = execState.membersDone ? 0 : plan.filter((m) => !execState.completedKeys.has(m.key)).length;
  const error = submitError || loadError;

  const handleSelectPreset = (nextId: string) => {
    if (submitting || hasPartialProgress) return;
    lockedPlanRef.current = null;
    setPresetId(nextId);
    setSubmitError("");
  };

  const handleSubmit = async () => {
    if (submitting || plan.length === 0) return;
    lockedPlanRef.current = plan;
    setSubmitting(true);
    setSubmitError("");
    const result = await executeTeamPresetStepwise({
      plan,
      state: execState,
      enablePlaybook: canEnablePlaybook,
      playbookAlreadyOn,
      createMember: (item) =>
        api.createAgent({
          name: item.displayName,
          displayName: item.displayName,
          adapter: item.adapter,
          accountId: item.accountId,
          customName: true,
          available: true,
          profile: { ...buildProfileFromTemplate(item.role), personality: item.role.personality, moments: "", autoUpdate: true, sources: [] },
        }),
      enablePlaybookFn: () =>
        enableA2ACollabPlaybook({
          getLibrary: () => api.getLibrary(),
          restoreBuiltin: (id) => api.restoreLibraryBuiltinInstrSet(id),
          updateInstrSet: (id, body) => api.updateLibraryInstrSet(id, body),
        }),
    });
    setExecState(result.state);
    setSubmitting(false);
    if (result.error) {
      if (shouldUnlockTeamPlan(result.state)) lockedPlanRef.current = null;
      const doneNote = result.state.createdNames.length > 0
        ? L(`已创建 ${result.state.createdNames.join("、")}，重试将仅补跑未完成步骤。`, `Created ${result.state.createdNames.join(", ")}. Retry will finish only remaining steps.`)
        : "";
      setSubmitError(`${result.error}${doneNote ? ` ${doneNote}` : ""}`);
      return;
    }
    const playbookNote = result.playbookStatus === "enabled" || result.playbookStatus === "restored_and_enabled"
      ? L(" · 已开启协作剧本", " · Playbook enabled")
      : "";
    await onCompleted(L(`已新增 ${result.state.createdNames.join("、")}${playbookNote}`, `Added ${result.state.createdNames.join(", ")}${playbookNote}`));
    onClose();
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
                      key={p.id} type="button" role="tab" aria-selected={activePreset?.id === p.id}
                      disabled={submitting || hasPartialProgress}
                      className={`seg-btn${activePreset?.id === p.id ? " is-active" : ""}`}
                      onClick={() => handleSelectPreset(p.id)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              )}
              <p className="tpl-note">
                {activePreset?.description || L("保留已有成员，按可用 CLI 动态分配新角色。", "Keep existing members and assign new roles across ready CLIs.")}{" "}
                {readyCLIs.length === 1
                  ? L("当前仅 1 个就绪 CLI，将创建多角色分身并自动去重命名。", "Only 1 ready CLI found — role clones will be created with unique names.")
                  : readyCLIs.length > 1
                    ? L("将按已就绪 CLI（已登录优先）轮流分配并自动去重命名。", "Roles will rotate across ready CLIs (signed-in first) with unique names.")
                    : ""}
              </p>
              {readyCLIs.length === 0 && !hasPartialProgress ? (
                <div className="tpl-error">
                  <div>{L("当前没有已就绪的 CLI 或可用绑定账号。", "No ready CLI or active linked account found.")}</div>
                  {onOpenSettingsTab && (
                    <div className="tpl-error-actions">
                      <button type="button" className="btn btn-sm" onClick={() => { onClose(); onOpenSettingsTab("cli"); }}>{L("去安装 CLI", "Install CLI")}</button>
                      <button type="button" className="btn btn-sm" onClick={() => { onClose(); onOpenSettingsTab("accounts"); }}>{L("去配置账号", "Configure accounts")}</button>
                    </div>
                  )}
                </div>
              ) : (
                <TeamPresetPlanList plan={plan} completedKeys={execState.completedKeys} />
              )}
              <TeamPresetPlaybookToggle
                playbookAlreadyOn={playbookAlreadyOn} enablePlaybook={enablePlaybook}
                scope={scope} libraryError={libraryError} libraryLoading={libraryLoading}
                disabled={submitting || execState.membersDone} onChange={setEnablePlaybook}
                onRetryLibrary={retryLibrary}
                onConfigureTargets={onOpenLibrary ? () => { onClose(); onOpenLibrary("a2a-collab"); } : undefined}
              />
            </>
          )}
          {error && <div className="tpl-error">{error}</div>}
        </div>
        <div className="tpl-modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>{L("取消", "Cancel")}</button>
          <button type="button" className="btn primary" disabled={loading || submitting || plan.length === 0} onClick={() => void handleSubmit()}>
            {submitting
              ? L("执行中…", "Working…")
              : execState.membersDone
                ? L("重试开启剧本", "Retry playbook")
                : hasPartialProgress
                  ? L(`重试剩余 ${remainingCount} 位`, `Retry ${remainingCount} remaining`)
                  : L(`新增 ${plan.length} 位成员`, `Add ${plan.length} members`)}
          </button>
        </div>
      </div>
    </div>
  );
}
