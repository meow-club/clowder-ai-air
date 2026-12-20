import { Archive, Check, Compass, Folder, Infinity as InfinityIcon, Pin, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type Agent, type DetectedHarness, type Project, type Topic } from "../../lib/api";
import type { RelayHostState } from "../../lib/relayClient";
import { compareTopics } from "../../lib/topicFilter";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "../AgentAvatar";
import { MobileBottomSheet } from "../MobileBottomSheet";

export interface MobileNewTopicSheetProps {
  open: boolean;
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  projects: Project[];
  L: (zh: string, en: string) => string;
  onClose: () => void;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  onTopicCreated: (topicId: string) => void;
  showToast: (msg: string) => void;
}

export function MobileNewTopicSheet({
  open,
  activeHost,
  activeTopic,
  projects,
  L,
  onClose,
  setTopics,
  onTopicCreated,
  showToast,
}: MobileNewTopicSheetProps) {
  const [newTopicTitle, setNewTopicTitle] = useState("");
  const [newTopicProjectId, setNewTopicProjectId] = useState("");
  const [creatingTopic, setCreatingTopic] = useState(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setNewTopicTitle("");
      setNewTopicProjectId(activeTopic?.projects[0]?.id ?? "");
    }
    wasOpenRef.current = open;
  }, [open, activeTopic]);

  const handleCreateTopicSubmit = async () => {
    if (!activeHost || creatingTopic) return;
    setCreatingTopic(true);
    try {
      const created = await api.createTopic({
        title: newTopicTitle.trim() || undefined,
        projectIds: newTopicProjectId ? [newTopicProjectId] : undefined,
      });
      setTopics((prev) => [created, ...prev].sort(compareTopics));
      onTopicCreated(created.id);
      showToast(L("已创建新话题", "Topic created"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("创建话题失败", "Failed to create topic"));
    } finally {
      setCreatingTopic(false);
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      expandable={false}
      ariaLabel={L("新建话题", "New Topic")}
      header={
        <>
          <h3>{L("新建话题", "New Topic")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      <div className="m-bs-group m-form-card">
        <label className="m-form-field">
          <span className="m-form-label">{L("话题标题（可选）", "Topic title (optional)")}</span>
          <input
            type="text"
            className="m-form-input"
            placeholder={L(
              "留空将在首条消息后自动命名…",
              "Leave blank to auto-name after the first message…",
            )}
            value={newTopicTitle}
            onChange={(e) => setNewTopicTitle(e.target.value)}
          />
        </label>

        <div className="m-form-field">
          <span className="m-form-label">{L("关联工作目录", "Project directory")}</span>
          <div className="m-proj-pick-list">
            <button
              type="button"
              className={`m-proj-pick-item${newTopicProjectId === "" ? " is-selected" : ""}`}
              onClick={() => setNewTopicProjectId("")}
            >
              <span className="m-proj-name">{L("纯讨论（不挂目录）", "General (no directory)")}</span>
              {newTopicProjectId === "" && <Check size={14} className="m-check-ico" />}
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`m-proj-pick-item${newTopicProjectId === p.id ? " is-selected" : ""}`}
                onClick={() => setNewTopicProjectId(p.id)}
              >
                <Folder size={13.5} className="m-proj-ico" />
                <span className="m-proj-name">{p.name}</span>
                {newTopicProjectId === p.id && <Check size={14} className="m-check-ico" />}
              </button>
            ))}
          </div>
        </div>

        <button
          type="button"
          className="btn primary m-scan-btn"
          disabled={creatingTopic}
          onClick={() => void handleCreateTopicSubmit()}
        >
          <Plus size={14} />
          <span>{creatingTopic ? L("创建中…", "Creating…") : L("创建并进入话题", "Create & Open")}</span>
        </button>
      </div>
    </MobileBottomSheet>
  );
}

export interface MobileTopicSettingsSheetProps {
  open: boolean;
  activeTopic: Topic | undefined;
  topics: Topic[];
  leadAgent: Agent | undefined;
  readyAgents: Agent[];
  harnesses: DetectedHarness[];
  L: (zh: string, en: string) => string;
  onClose: () => void;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  onArchivedFallback: (nextTopicId: string) => void;
  showToast: (msg: string) => void;
}

export function MobileTopicSettingsSheet({
  open,
  activeTopic,
  topics,
  leadAgent,
  readyAgents,
  harnesses,
  L,
  onClose,
  setTopics,
  onArchivedFallback,
  showToast,
}: MobileTopicSettingsSheetProps) {
  const [titleDraft, setTitleDraft] = useState("");
  const [endlessGoalDraft, setEndlessGoalDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const initializedTopicIdRef = useRef("");

  useEffect(() => {
    if (!open) {
      initializedTopicIdRef.current = "";
      return;
    }
    if (activeTopic && initializedTopicIdRef.current !== activeTopic.id) {
      initializedTopicIdRef.current = activeTopic.id;
      setTitleDraft(activeTopic.title);
      setEndlessGoalDraft(activeTopic.endlessGoal ?? "");
    }
  }, [open, activeTopic]);

  const runUpdate = async (fn: () => Promise<void>, fallbackErr: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      showToast(e instanceof Error ? e.message : fallbackErr);
    } finally {
      setBusy(false);
    }
  };

  const handleSetLeadAgent = (agentId: string) =>
    runUpdate(async () => {
      if (!activeTopic) return;
      const nextLead = activeTopic.leadAgentId === agentId ? "" : agentId;
      const updated = await api.updateTopic(activeTopic.id, { leadAgentId: nextLead });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(
        nextLead
          ? L("已更新本话题统筹", "Topic lead updated")
          : L("已取消本话题统筹", "Topic lead cleared"),
      );
    }, L("设置失败", "Failed to update"));

  const handleToggleEndless = () =>
    runUpdate(async () => {
      if (!activeTopic) return;
      const nextEnabled = !activeTopic.endlessMode;
      const updated = await api.updateTopic(activeTopic.id, { endlessMode: nextEnabled });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(
        nextEnabled
          ? L("已开启无穷模式", "Endless mode enabled")
          : L("已关闭无穷模式", "Endless mode disabled"),
      );
    }, L("切换失败", "Failed to toggle"));

  const handleSaveEndlessGoal = () =>
    runUpdate(async () => {
      if (!activeTopic) return;
      const updated = await api.updateTopic(activeTopic.id, {
        endlessGoal: endlessGoalDraft.trim(),
      });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(L("已保存无穷目标", "Endless goal saved"));
    }, L("保存失败", "Failed to save"));

  const handleSaveTopicTitle = () => {
    const clean = titleDraft.trim();
    if (!activeTopic || !clean || clean === activeTopic.title) return;
    void runUpdate(async () => {
      const updated = await api.updateTopic(activeTopic.id, { title: clean });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(L("已更新标题", "Title updated"));
    }, L("更新标题失败", "Failed to update title"));
  };

  const handleTogglePinTopic = () =>
    runUpdate(async () => {
      if (!activeTopic) return;
      const updated = await api.updateTopic(activeTopic.id, { pinned: !activeTopic.pinned });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(updated.pinned ? L("已置顶话题", "Topic pinned") : L("已取消置顶", "Topic unpinned"));
    }, L("操作失败", "Action failed"));

  const handleArchiveActiveTopic = () =>
    runUpdate(async () => {
      if (!activeTopic) return;
      const updated = await api.updateTopic(activeTopic.id, { archived: true });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      const nextVisible = topics.find((t) => t.id !== activeTopic.id && !t.archived);
      onClose();
      onArchivedFallback(nextVisible?.id ?? "");
      showToast(L("已归档话题", "Topic archived"));
    }, L("归档失败", "Failed to archive"));

  return (
    <MobileBottomSheet
      open={open && Boolean(activeTopic)}
      onClose={onClose}
      ariaLabel={L("话题设置", "Topic Settings")}
      header={
        <>
          <h3>{L("话题设置", "Topic Settings")}</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={16} />
          </button>
        </>
      }
    >
      {activeTopic && (
        <>
          <div className="m-bs-sec">
            <span>{L("本话题统筹（点头像切换或取消）", "Topic Lead (tap avatar to set or clear)")}</span>
            {leadAgent && (
              <span>{L(`当前：${leadAgent.displayName}`, `Current: ${leadAgent.displayName}`)}</span>
            )}
          </div>
          <div className="m-bs-group m-lead-picker-card">
            <div className="m-lead-avatar-grid">
              {readyAgents.map((a) => {
                const isPicked = activeTopic.leadAgentId === a.id;
                const spec = resolveFormattedAgentRuntime(a, harnesses, activeTopic.agentEfforts?.[a.id]);
                return (
                  <button
                    key={a.id}
                    type="button"
                    className={`m-lead-avatar-cell${isPicked ? " is-picked" : ""}`}
                    disabled={busy}
                    onClick={() => void handleSetLeadAgent(a.id)}
                    title={spec.fullText}
                  >
                    <span className="m-lead-avatar-wrap">
                      <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                      {isPicked && (
                        <span className="m-lead-compass">
                          <Compass size={10} />
                        </span>
                      )}
                    </span>
                    <span className="m-lead-avatar-name">{a.displayName}</span>
                    {spec.effortPart && (
                      <span
                        className="runtime-effort-kbd is-compact"
                        data-effort-tier={spec.effortTier ?? undefined}
                      >
                        {spec.effortPart}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="m-bs-sec">
            <span>{L("无穷模式", "Endless Mode")}</span>
            {activeTopic.endlessMode && (
              <span>
                {L(
                  `已跑 ${activeTopic.endlessRounds ?? 0} 轮`,
                  `${activeTopic.endlessRounds ?? 0} ${(activeTopic.endlessRounds ?? 0) === 1 ? "round" : "rounds"}`,
                )}
              </span>
            )}
          </div>
          <div className="m-bs-group">
            <div className="m-dev-row">
              <div className="m-bs-row-main">
                <span className="m-dev-label">{L("持续自主推进", "Autonomous continuation")}</span>
                <span className="m-bs-row-sub">
                  {L(
                    "成员完成一轮后自动继续，直到达成目标",
                    "Members keep iterating automatically until the goal is reached",
                  )}
                </span>
              </div>
              <button
                type="button"
                className={`btn btn-sm${activeTopic.endlessMode ? " primary" : " subtle"}`}
                disabled={busy}
                onClick={() => void handleToggleEndless()}
              >
                <InfinityIcon size={13} />
                <span>{activeTopic.endlessMode ? L("已开启", "On") : L("开启", "Enable")}</span>
              </button>
            </div>
            {activeTopic.endlessMode && (
              <>
                <div className="m-bs-div" />
                <div className="m-goal-box">
                  <textarea
                    rows={2}
                    className="m-goal-input"
                    placeholder={L(
                      "写明本话题的终态验收目标…",
                      "Describe the final acceptance goal for this topic…",
                    )}
                    value={endlessGoalDraft}
                    onChange={(e) => setEndlessGoalDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    disabled={busy}
                    onClick={() => void handleSaveEndlessGoal()}
                  >
                    {L("保存目标", "Save goal")}
                  </button>
                </div>
              </>
            )}
          </div>

          {activeTopic.projects.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("关联工作目录", "Linked directories")}</span>
                <span>{activeTopic.projects.length}</span>
              </div>
              <div className="m-bs-group">
                {activeTopic.projects.map((p, idx) => (
                  <div key={p.id}>
                    {idx > 0 && <div className="m-bs-div" />}
                    <div className="m-dev-row">
                      <Folder size={14} className="m-proj-ico" />
                      <div className="m-bs-row-main">
                        <span className="m-bs-row-title">{p.name}</span>
                        <span className="m-bs-row-sub">{p.path}</span>
                      </div>
                      {idx === 0 && <span className="m-role-pill">{L("主目录", "Primary")}</span>}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="m-bs-sec">
            <span>{L("标题与管理", "Title & Management")}</span>
          </div>
          <div className="m-bs-group">
            <div className="m-rename-row">
              <input
                type="text"
                className="m-form-input"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                placeholder={L("输入话题标题…", "Enter topic title…")}
              />
              <button
                type="button"
                className="btn subtle btn-sm"
                disabled={busy || !titleDraft.trim() || titleDraft.trim() === activeTopic.title}
                onClick={handleSaveTopicTitle}
              >
                {L("保存", "Save")}
              </button>
            </div>
            <div className="m-bs-div" />
            <button
              type="button"
              className="m-bs-row"
              disabled={busy}
              onClick={() => void handleTogglePinTopic()}
            >
              <Pin size={14} />
              <span className="m-bs-row-main">
                <span className="m-bs-row-title">
                  {activeTopic.pinned ? L("取消置顶", "Unpin topic") : L("置顶此话题", "Pin topic")}
                </span>
              </span>
            </button>
            <div className="m-bs-div" />
            <button
              type="button"
              className="m-bs-row m-stop-all-row"
              disabled={busy}
              onClick={() => void handleArchiveActiveTopic()}
            >
              <Archive size={14} />
              <span className="m-bs-row-main">
                <span className="m-bs-row-title">{L("归档话题", "Archive topic")}</span>
                <span className="m-bs-row-sub">
                  {L(
                    "隐藏于默认列表，可随时在电脑端恢复",
                    "Hides from the main list; can be restored anytime on desktop",
                  )}
                </span>
              </span>
            </button>
          </div>
        </>
      )}
    </MobileBottomSheet>
  );
}
