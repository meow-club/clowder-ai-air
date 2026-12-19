import {
  FolderOpen,
  GitBranch,
  GitFork,
  MessageSquareQuote,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  ProjectWorktrees,
  Topic,
  WorktreeAgent,
  WorktreeEntry,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { shortenHomePath } from "./FolderPickerPopover";
import { WorkingIndicator } from "./WorkingIndicator";
import { useI18n } from "../lib/i18n";
import "./WorktreePopover.css";

export interface BrowsingWorktree {
  projectId: string;
  path: string;
  branch: string;
  dirName: string;
}

type WorktreeFilter = "all" | "active" | "removable";

interface WorktreePopoverProps {
  topic: Topic;
  agents: Agent[];
  workingAgents: Agent[];
  isRouting: boolean;
  repos: ProjectWorktrees[];
  loading: boolean;
  onRefresh: () => void | Promise<void>;
  onSelectTopic: (topicId: string) => void;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuotePath: (refText: string) => void;
  onRemoveWorktrees: (projectId: string, paths: string[]) => Promise<string | null>;
  onJumpStreaming?: () => void;
}

function resolveAgent(agents: Agent[], wa: WorktreeAgent): Agent {
  const existing = agents.find((a) => a.id === wa.agentId);
  if (existing) return existing;
  return {
    id: wa.agentId,
    name: wa.agentId,
    displayName: wa.displayName || wa.agentId,
    avatar: "",
    color: "#2383e2",
    adapter: wa.adapter || "mock",
    model: "",
    reasoningEffort: "",
    aliases: [],
    available: true,
    createdAt: "",
    updatedAt: "",
  };
}

export function WorktreePopover({
  topic,
  agents,
  workingAgents,
  isRouting,
  repos,
  loading,
  onRefresh,
  onSelectTopic,
  onBrowseWorktree,
  onQuotePath,
  onRemoveWorktrees,
  onJumpStreaming,
}: WorktreePopoverProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [selectedRepoId, setSelectedRepoId] = useState<string>("");
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const [confirmCleanAll, setConfirmCleanAll] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [removeErr, setRemoveErr] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const gitRepos = useMemo(
    () => repos.filter((r) => r.isGitRepo && r.worktrees.length > 0),
    [repos],
  );

  const activeRepo = useMemo(() => {
    if (gitRepos.length === 0) return null;
    if (selectedRepoId) {
      const hit = gitRepos.find((r) => r.projectId === selectedRepoId);
      if (hit) return hit;
    }
    return gitRepos[0];
  }, [gitRepos, selectedRepoId]);

  // Reset transient popover states when switching topics.
  useEffect(() => {
    setOpen(false);
    setFilter("all");
    setConfirmPath(null);
    setConfirmCleanAll(false);
    setRemoveErr(null);
  }, [topic.id]);

  // Close popover on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setConfirmPath(null);
        setConfirmCleanAll(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setConfirmPath(null);
        setConfirmCleanAll(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const visibleWorkingAgents = workingAgents.slice(0, 3);
  const extraWorkingCount = Math.max(0, workingAgents.length - visibleWorkingAgents.length);
  const isTopicWorking = workingAgents.length > 0 || isRouting;
  const workingNamesLabel = workingAgents.map((a) => a.displayName).join(L("、", ", "));

  // Non-git fallback: keep the exact 050 working-avatars pill when active, nothing when idle.
  if (!activeRepo) {
    if (!isTopicWorking) return null;
    if (visibleWorkingAgents.length > 0) {
      if (onJumpStreaming) {
        return (
          <button
            type="button"
            className="status-tag is-working-avatars is-clickable"
            title={L(`${workingNamesLabel} 正在处理（点击定位）`, `${workingNamesLabel} working (click to jump)`)}
            aria-label={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
            onClick={onJumpStreaming}
          >
            <WorkingIndicator size={12} />
            <span className="working-avatar-stack">
              {visibleWorkingAgents.map((a) => (
                <span key={a.id} className="working-avatar-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
            </span>
            {extraWorkingCount > 0 && (
              <span className="working-avatar-more">+{extraWorkingCount}</span>
            )}
          </button>
        );
      }
      return (
        <span
          className="status-tag is-working-avatars"
          title={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
          aria-label={L(`${workingNamesLabel} 正在处理`, `${workingNamesLabel} working`)}
        >
          <WorkingIndicator size={12} />
          <span className="working-avatar-stack">
            {visibleWorkingAgents.map((a) => (
              <span key={a.id} className="working-avatar-item">
                <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
              </span>
            ))}
          </span>
          {extraWorkingCount > 0 && (
            <span className="working-avatar-more">+{extraWorkingCount}</span>
          )}
        </span>
      );
    }
    return (
      <span
        className="status-tag is-working-routing"
        title={L("正在分派成员", "Assigning member")}
        aria-label={L("正在分派成员", "Assigning member")}
      >
        <WorkingIndicator size={12} />
        <span className="working-routing-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      </span>
    );
  }

  const mainWt = activeRepo.worktrees.find((w) => w.isMain) ?? activeRepo.worktrees[0];
  const derived = activeRepo.worktrees.filter((w) => !w.isMain);
  const currentTopicWt =
    derived.find((w) => w.isCurrentTopic) ?? mainWt;

  const activeCount = derived.filter((w) => w.agents.some((a) => a.working)).length;
  const removableList = derived.filter((w) => w.removable);
  const removableCount = removableList.length;

  // Peer working agents on other worktrees (surfaced in idle topbar pill).
  const peerWorkingAgents: { agent: Agent; branch: string }[] = [];
  for (const wt of activeRepo.worktrees) {
    if (wt.path === currentTopicWt?.path) continue;
    for (const wa of wt.agents) {
      if (!wa.working) continue;
      if (peerWorkingAgents.some((x) => x.agent.id === wa.agentId && x.branch === wt.branch)) {
        continue;
      }
      peerWorkingAgents.push({ agent: resolveAgent(agents, wa), branch: wt.branch });
    }
  }

  const filteredDerived = derived.filter((w) => {
    if (filter === "active") return w.agents.some((a) => a.working);
    if (filter === "removable") return w.removable;
    return true;
  });

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    setConfirmPath(null);
    setConfirmCleanAll(false);
    setRemoveErr(null);
    if (next) {
      void onRefresh();
    }
  };

  const handleRemove = async (paths: string[]) => {
    if (!activeRepo || paths.length === 0 || busyPath) return;
    setBusyPath(paths.length === 1 ? paths[0] : "__all__");
    setRemoveErr(null);
    try {
      const errMsg = await onRemoveWorktrees(activeRepo.projectId, paths);
      if (errMsg) {
        setRemoveErr(errMsg);
      } else {
        setConfirmPath(null);
        setConfirmCleanAll(false);
      }
    } finally {
      setBusyPath(null);
    }
  };

  const renderRow = (wt: WorktreeEntry) => {
    const isWorking = wt.agents.some((a) => a.working);
    const isCurrent = !wt.isMain && Boolean(wt.isCurrentTopic);
    const isConfirming = confirmPath === wt.path;
    const isBusy = busyPath === wt.path || busyPath === "__all__";

    let tagNode: React.ReactNode = null;
    if (wt.isMain) {
      tagNode = <span className="wt-tag is-main">{L("主仓", "Main")}</span>;
    } else if (wt.lifecycle === "merged") {
      tagNode = <span className="wt-tag is-merged">{L("已合并", "Merged")}</span>;
    } else if (wt.lifecycle === "locked" || wt.lifecycle === "check_failed") {
      tagNode = <span className="wt-tag is-pending">{wt.lifecycle === "locked" ? L("Git 已锁定", "Git locked") : L("无法核实状态", "Check failed")}</span>;
    } else if (wt.lifecycle === "pending") {
      tagNode = <span className="wt-tag is-pending">{L("待合并", "Pending")}</span>;
    }

    const handleRowClick = () => {
      if (isConfirming) return;
      if (wt.topicId && wt.topicId !== topic.id) {
        setOpen(false);
        onSelectTopic(wt.topicId);
        return;
      }
      if (!wt.prunable) {
        setOpen(false);
        onBrowseWorktree({
          projectId: activeRepo.projectId,
          path: wt.path,
          branch: wt.branch,
          dirName: wt.dirName,
        });
      }
    };

    return (
      <div
        key={wt.path}
        className={`wt-item${isWorking ? " is-working" : ""}${wt.lifecycle === "merged" ? " is-merged" : ""}${isCurrent ? " is-current-topic" : ""}${isConfirming ? " is-confirming" : ""}`}
        title={shortenHomePath(wt.path)}
        role="button"
        tabIndex={0}
        onClick={handleRowClick}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleRowClick();
          }
        }}
      >
        <div className="wt-item-top">
          <span className="wt-branch-ico" aria-hidden="true">
            <GitBranch size={13} strokeWidth={1.9} />
          </span>
          <span className="wt-branch-name">{wt.branch}</span>
          {tagNode}
          <span className="wt-item-right">
            <span className="wt-item-acts">
              {!wt.prunable && (
                <button
                  type="button"
                  className="wt-ico-btn"
                  title={L("在右侧文件树查看此目录", "Browse folder in files panel")}
                  aria-label={L(`在文件树查看 ${wt.branch}`, `Browse ${wt.branch}`)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                    onBrowseWorktree({
                      projectId: activeRepo.projectId,
                      path: wt.path,
                      branch: wt.branch,
                      dirName: wt.dirName,
                    });
                  }}
                >
                  <FolderOpen size={13} strokeWidth={1.85} />
                </button>
              )}
              <button
                type="button"
                className="wt-ico-btn"
                title={L("引用路径到输入框", "Quote path in composer")}
                aria-label={L(`引用 ${wt.branch} 路径`, `Quote ${wt.branch} path`)}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  const shortPath = shortenHomePath(wt.path);
                  const sep = shortPath.includes("\\") && !shortPath.includes("/") ? "\\" : "/";
                  const dirPath = shortPath.endsWith("/") || shortPath.endsWith("\\") ? shortPath : `${shortPath}${sep}`;
                  onQuotePath(`\`${dirPath}\``);
                }}
              >
                <MessageSquareQuote size={13} strokeWidth={1.85} />
              </button>
              {wt.removable && (
                <button
                  type="button"
                  className="wt-ico-btn is-danger"
                  disabled={isBusy}
                  title={L("移除已合并的 worktree", "Remove merged worktree")}
                  aria-label={L(`移除 ${wt.branch}`, `Remove ${wt.branch}`)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmCleanAll(false);
                    setConfirmPath(isConfirming ? null : wt.path);
                  }}
                >
                  <Trash2 size={13} strokeWidth={1.85} />
                </button>
              )}
            </span>

            {wt.removable && !isConfirming && (
              <button
                type="button"
                className="wt-orphan-btn"
                disabled={isBusy}
                title={L("移除已合并的 worktree", "Remove merged worktree")}
                aria-label={L(`移除 ${wt.branch}`, `Remove ${wt.branch}`)}
                onClick={(e) => {
                  e.stopPropagation();
                  setConfirmCleanAll(false);
                  setConfirmPath(wt.path);
                }}
              >
                <Trash2 size={13} strokeWidth={1.85} />
              </button>
            )}

            {wt.agents.length > 0 && (
              <span className="wt-agents">
                {wt.agents.slice(0, 3).map((wa) => {
                  const ag = resolveAgent(agents, wa);
                  const tip = wa.working
                    ? L(
                        `${ag.displayName}（活跃）${wa.activity ? ` · ${wa.activity}` : ""}`,
                        `${ag.displayName} (active)${wa.activity ? ` · ${wa.activity}` : ""}`,
                      )
                    : ag.displayName;
                  return (
                    <span
                      key={wa.agentId}
                      className="wt-agent-av"
                      title={tip}
                    >
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                      {wa.working && <span className="wt-agent-working-dot" />}
                    </span>
                  );
                })}
              </span>
            )}
          </span>
        </div>

        <div className="wt-item-sub">
          {wt.isMain ? (
            <span className="wt-sub-main is-muted is-mono">
              {shortenHomePath(wt.path)}
            </span>
          ) : wt.activity ? (
            <>
              <WorkingIndicator size={11} />
              <span className="wt-sub-main">{wt.activity}</span>
              {isCurrent ? (
                <span className="wt-sub-where is-here">{L("当前话题", "This topic")}</span>
              ) : wt.topicTitle ? (
                <span className="wt-sub-where">{wt.topicTitle}</span>
              ) : null}
            </>
          ) : (
            <>
              <span className="wt-sub-main is-muted">
                {wt.topicTitle || wt.dirName}
              </span>
              {isCurrent && <span className="wt-sub-where is-here">{L("当前话题", "This topic")}</span>}
            </>
          )}
        </div>

        {isConfirming && (
          <div
            className="wt-confirm-row"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="wt-confirm-text">
              {L("移除 ", "Remove ")}
              <code>{wt.dirName}</code>
              {L("？", "?")}
            </span>
            <span className="wt-confirm-btns">
              <button
                type="button"
                className="wt-mini-btn is-danger"
                disabled={isBusy}
                onClick={() => void handleRemove([wt.path])}
              >
                {isBusy ? L("移除中…", "Removing…") : L("移除", "Remove")}
              </button>
              <button
                type="button"
                className="wt-mini-btn"
                disabled={isBusy}
                onClick={() => setConfirmPath(null)}
              >
                {L("取消", "Cancel")}
              </button>
            </span>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="live-wt-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`live-wt-pill${isTopicWorking ? " is-working" : ""}${open ? " is-open" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={
          isTopicWorking
            ? L(
                `${workingNamesLabel || "成员"}活跃中 · 点击查看 Worktree`,
                `${workingNamesLabel || "Members"} active · View worktrees`,
              )
            : L(
                `查看 ${activeRepo.projectName} 的 Worktree 与成员分布`,
                `View worktrees and active members for ${activeRepo.projectName}`,
              )
        }
        onClick={handleToggle}
      >
        {isTopicWorking ? (
          <>
            <WorkingIndicator size={12} />
            {visibleWorkingAgents.length > 0 ? (
              <span className="working-avatar-stack">
                {visibleWorkingAgents.map((a) => (
                  <span key={a.id} className="working-avatar-item">
                    <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                  </span>
                ))}
              </span>
            ) : (
              <span className="working-routing-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            )}
            {extraWorkingCount > 0 && (
              <span className="working-avatar-more">+{extraWorkingCount}</span>
            )}
            <span className="live-wt-sep" aria-hidden="true" />
            <span className="live-wt-ico is-blue" aria-hidden="true">
              <GitFork size={13} strokeWidth={1.9} />
            </span>
            <span className="live-wt-branch">{currentTopicWt?.branch ?? activeRepo.mainBranch ?? "HEAD"}</span>
            {derived.length > 0 && <span className="live-wt-count">{derived.length}</span>}
          </>
        ) : (
          <>
            <span
              className={`live-wt-ico${currentTopicWt && !currentTopicWt.isMain ? " is-active" : ""}`}
              aria-hidden="true"
            >
              <GitFork size={13} strokeWidth={1.9} />
            </span>
            <span className="live-wt-branch">{currentTopicWt?.branch ?? activeRepo.mainBranch ?? "HEAD"}</span>
            {derived.length > 0 && (
              <>
                <span className="live-wt-sep" aria-hidden="true" />
                {peerWorkingAgents.length > 0 && (
                  <span className="wt-pill-peers">
                    {peerWorkingAgents.slice(0, 2).map((p) => (
                      <span
                        key={`${p.agent.id}:${p.branch}`}
                        className="wt-pill-peer-av"
                        title={L(
                          `${p.agent.displayName} 活跃于 ${p.branch}`,
                          `${p.agent.displayName} active on ${p.branch}`,
                        )}
                      >
                        <AgentAvatar agent={p.agent} size={AVATAR_SIZE.compact} />
                        <span className="wt-agent-working-dot is-sm" />
                      </span>
                    ))}
                  </span>
                )}
                <span className="live-wt-count">{derived.length}</span>
              </>
            )}
          </>
        )}
      </button>

      {open && (
        <div className="wt-popover" role="dialog" aria-label={L("Worktree 分布", "Worktrees")}>
          <div className="wt-pop-head">
            <span className="wt-pop-title">
              <GitFork size={13.5} strokeWidth={1.9} />
              <span className="wt-pop-repo-name">{activeRepo.projectName}</span>
              <span className="wt-pop-dot">·</span>
              <span>Worktree</span>
            </span>
            <div className="wt-pop-head-right">
              {derived.length > 0 && (
                <div className="wt-filter-pills" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "all"}
                    className={`wt-filter-btn${filter === "all" ? " is-active" : ""}`}
                    onClick={() => setFilter("all")}
                  >
                    {L("全部", "All")} {derived.length}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "active"}
                    className={`wt-filter-btn${filter === "active" ? " is-active" : ""}`}
                    onClick={() => setFilter("active")}
                  >
                    {L("活跃", "Active")}{activeCount > 0 ? ` ${activeCount}` : ""}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={filter === "removable"}
                    className={`wt-filter-btn${filter === "removable" ? " is-active" : ""}`}
                    onClick={() => setFilter("removable")}
                  >
                    {L("可清理", "Removable")}{removableCount > 0 ? ` ${removableCount}` : ""}
                  </button>
                </div>
              )}
              <button
                type="button"
                className={`wt-ico-btn${loading ? " is-spinning" : ""}`}
                title={L("刷新 Worktree", "Refresh worktrees")}
                aria-label={L("刷新 Worktree", "Refresh worktrees")}
                onClick={() => void onRefresh()}
              >
                <RefreshCw size={12.5} strokeWidth={1.9} />
              </button>
            </div>
          </div>

          {gitRepos.length > 1 && (
            <div className="wt-repo-tabs">
              {gitRepos.map((r) => (
                <button
                  key={r.projectId}
                  type="button"
                  className={`wt-filter-btn${r.projectId === activeRepo.projectId ? " is-active" : ""}`}
                  onClick={() => {
                    setSelectedRepoId(r.projectId);
                    setFilter("all");
                    setConfirmPath(null);
                    setConfirmCleanAll(false);
                  }}
                >
                  {r.projectName}
                </button>
              ))}
            </div>
          )}

          {removeErr && <div className="wt-pop-error">{removeErr}</div>}

          <div className="wt-pop-body">
            {derived.length === 0 ? (
              <>
                {mainWt && renderRow(mainWt)}
                <div className="wt-pop-empty">
                  {L(
                    `暂无派生 Worktree，当前仅主仓 ${activeRepo.mainBranch || "HEAD"}`,
                    `No derived worktrees — only main (${activeRepo.mainBranch || "HEAD"})`,
                  )}
                </div>
              </>
            ) : (
              <>
                {filteredDerived.length === 0 ? (
                  <div className="wt-pop-empty">{L("当前筛选下暂无 Worktree", "No worktrees match this filter")}</div>
                ) : (
                  filteredDerived.map(renderRow)
                )}
                {filter === "all" && mainWt && (
                  <>
                    <div className="wt-section-sep" />
                    {renderRow(mainWt)}
                  </>
                )}
              </>
            )}
          </div>

          {removableCount > 0 && (
            <div className="wt-pop-foot">
              {confirmCleanAll ? (
                <>
                  <span>
                    {L(
                      `确认移除这 ${removableCount} 棵已合并 worktree？`,
                      `Remove ${removableCount} merged ${removableCount === 1 ? "worktree" : "worktrees"}?`,
                    )}
                  </span>
                  <span className="wt-confirm-btns">
                    <button
                      type="button"
                      className="wt-mini-btn is-danger"
                      disabled={busyPath !== null}
                      onClick={() =>
                        void handleRemove(removableList.map((w) => w.path))
                      }
                    >
                      {busyPath === "__all__" ? L("清理中…", "Cleaning…") : L("确认清理", "Clean up")}
                    </button>
                    <button
                      type="button"
                      className="wt-mini-btn"
                      disabled={busyPath !== null}
                      onClick={() => setConfirmCleanAll(false)}
                    >
                      {L("取消", "Cancel")}
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <span>
                    {L(
                      `${removableCount} 棵已合并可安全移除`,
                      `${removableCount} merged ${removableCount === 1 ? "worktree" : "worktrees"} safe to remove`,
                    )}
                  </span>
                  <button
                    type="button"
                    className="wt-clean-all"
                    disabled={busyPath !== null}
                    onClick={() => {
                      setConfirmPath(null);
                      setConfirmCleanAll(true);
                    }}
                  >
                    {L("全部清理", "Clean all")}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
