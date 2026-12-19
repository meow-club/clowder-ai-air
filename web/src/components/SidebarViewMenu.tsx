import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Inbox,
  Pin,
} from "lucide-react";
import { useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Agent } from "../lib/api";
import type { SidebarViewPrefs, TopicGroupBy } from "../lib/sidebarView";
import {
  NO_PROJECT_FILTER,
  type FilterProjectOption,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../lib/topicFilter";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import "./SidebarViewMenu.css";

const GROUP_OPTIONS: { value: TopicGroupBy; label: string }[] = [
  { value: "none", label: "不分组" },
  { value: "project", label: "按项目" },
];

const SORT_OPTIONS: { value: TopicSortBy; label: string }[] = [
  { value: "activity", label: "最近活跃" },
  { value: "created", label: "创建时间" },
  { value: "manual", label: "手动排序" },
];

export const GROUP_LABEL: Record<TopicGroupBy, string> = {
  none: "不分组",
  project: "按项目",
};

export const SORT_LABEL: Record<TopicSortBy, string> = {
  activity: "最近活跃",
  created: "创建时间",
  manual: "手动排序",
};

interface SidebarViewMenuProps {
  popRef: RefObject<HTMLDivElement | null>;
  popPos: { left: number; top: number } | null;
  viewPrefs: SidebarViewPrefs;
  onChangeGroupBy: (next: TopicGroupBy) => void;
  onChangeSortBy: (next: TopicSortBy) => void;
  filter: TopicFilterState;
  filterActive: boolean;
  matchedCount: number;
  statusCounts: {
    working: number;
    unread: number;
    needsReply: number;
    pinned: number;
    archived: number;
  };
  filterProjects: FilterProjectOption[];
  unassignedCount: number;
  agents: Agent[];
  onToggleStatus: (next: Exclude<TopicStatusFilter, "">) => void;
  onToggleProject: (projectId: string) => void;
  onToggleAgent: (agentId: string) => void;
  onResetFilters: () => void;
}

export function SidebarViewMenu({
  popRef,
  popPos,
  viewPrefs,
  onChangeGroupBy,
  onChangeSortBy,
  filter,
  filterActive,
  matchedCount,
  statusCounts,
  filterProjects,
  unassignedCount,
  agents,
  onToggleStatus,
  onToggleProject,
  onToggleAgent,
  onResetFilters,
}: SidebarViewMenuProps) {
  const [openSub, setOpenSub] = useState<"group" | "sort" | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(() => {
    const nonArchivedStatus = filter.status !== "" && filter.status !== "archived";
    return nonArchivedStatus || filter.projectIds.length > 0 || filter.agentIds.length > 0;
  });

  const archivedOnly = filter.status === "archived";
  const nonArchivedFilterCount =
    (filter.status !== "" && filter.status !== "archived" ? 1 : 0) +
    filter.projectIds.length +
    filter.agentIds.length;

  const flipSubLeft =
    typeof window !== "undefined" && popPos
      ? popPos.left + 244 + 162 > window.innerWidth - 8
      : false;

  const showProjectSection =
    filterProjects.length > 0 || unassignedCount > 0 || filter.projectIds.length > 0;
  const showAgentSection = agents.length > 0;

  return createPortal(
    <div
      ref={popRef}
      className="custom-pop sb-view-pop"
      role="dialog"
      aria-label="话题分组、排序与筛选"
      style={
        popPos
          ? { left: `${popPos.left}px`, top: `${popPos.top}px` }
          : { left: "14px", top: "240px", visibility: "hidden" }
      }
      onMouseLeave={() => setOpenSub(null)}
    >
      {/* Group By */}
      <div
        className={`sb-view-row${openSub === "group" ? " is-active-sub" : ""}`}
        onMouseEnter={() => setOpenSub("group")}
        onClick={() => setOpenSub((cur) => (cur === "group" ? null : "group"))}
      >
        <span>分组方式</span>
        <span className="sb-view-row-val">
          <span>{GROUP_LABEL[viewPrefs.groupBy]}</span>
          <ChevronRight size={12} className="sb-view-chev" />
        </span>
        {openSub === "group" && (
          <div
            className={`custom-pop sb-view-submenu${flipSubLeft ? " is-flip-left" : ""}`}
            role="menu"
            aria-label="选择分组方式"
            onClick={(e) => e.stopPropagation()}
          >
            {GROUP_OPTIONS.map((opt) => {
              const selected = viewPrefs.groupBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`sb-view-sub-opt${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    onChangeGroupBy(opt.value);
                    setOpenSub(null);
                  }}
                >
                  <span>{opt.label}</span>
                  <span className="sb-view-sub-check">
                    {selected && <Check size={13} />}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Sort By */}
      <div
        className={`sb-view-row${openSub === "sort" ? " is-active-sub" : ""}`}
        onMouseEnter={() => setOpenSub("sort")}
        onClick={() => setOpenSub((cur) => (cur === "sort" ? null : "sort"))}
      >
        <span>排序方式</span>
        <span className="sb-view-row-val">
          <span>{SORT_LABEL[viewPrefs.sortBy]}</span>
          <ChevronRight size={12} className="sb-view-chev" />
        </span>
        {openSub === "sort" && (
          <div
            className={`custom-pop sb-view-submenu${flipSubLeft ? " is-flip-left" : ""}`}
            role="menu"
            aria-label="选择排序方式"
            onClick={(e) => e.stopPropagation()}
          >
            {SORT_OPTIONS.map((opt) => {
              const selected = viewPrefs.sortBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`sb-view-sub-opt${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    onChangeSortBy(opt.value);
                    setOpenSub(null);
                  }}
                >
                  <span>{opt.label}</span>
                  <span className="sb-view-sub-check">
                    {selected && <Check size={13} />}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Archived Only Toggle */}
      <button
        type="button"
        role="switch"
        aria-checked={archivedOnly}
        className="sb-view-row"
        onMouseEnter={() => setOpenSub(null)}
        onClick={() => onToggleStatus("archived")}
      >
        <span>只看已归档</span>
        <span className="sb-view-row-val">
          {statusCounts.archived > 0 && (
            <span className="sb-filter-cnt">{statusCounts.archived}</span>
          )}
          <span className={`sb-view-switch${archivedOnly ? " is-on" : ""}`} aria-hidden="true" />
        </span>
      </button>

      <div className="custom-pop-div" />

      {/* Collapsible Filter Drawer */}
      <button
        type="button"
        className="sb-view-row"
        aria-expanded={drawerOpen}
        onMouseEnter={() => setOpenSub(null)}
        onClick={() => setDrawerOpen((v) => !v)}
      >
        <span>筛选</span>
        <span className={`sb-view-row-val${nonArchivedFilterCount > 0 ? " is-accent" : ""}`}>
          {nonArchivedFilterCount > 0 && <span>已选 {nonArchivedFilterCount}</span>}
          <ChevronDown size={13} className={`sb-view-chev${drawerOpen ? " is-open" : ""}`} />
        </span>
      </button>

      {drawerOpen && (
        <div className="sb-filter-drawer">
          <div className="custom-pop-sec">状态</div>
          <div className="sb-filter-status-grid">
            <button
              type="button"
              className={`sb-filter-status-opt${filter.status === "working" ? " is-active" : ""}`}
              onClick={() => onToggleStatus("working")}
            >
              <span className="dot" style={{ background: "var(--blue)" }} />
              <span>干活中</span>
              <span className="sb-filter-cnt">{statusCounts.working}</span>
            </button>
            <button
              type="button"
              className={`sb-filter-status-opt${filter.status === "unread" ? " is-active" : ""}`}
              onClick={() => onToggleStatus("unread")}
            >
              <span className="dot" style={{ background: "var(--blue)", opacity: 0.55 }} />
              <span>未读</span>
              <span className="sb-filter-cnt">{statusCounts.unread}</span>
            </button>
            <button
              type="button"
              className={`sb-filter-status-opt${filter.status === "needs_reply" ? " is-active" : ""}`}
              onClick={() => onToggleStatus("needs_reply")}
            >
              <span className="dot" style={{ background: "var(--amber)" }} />
              <span>待回复</span>
              <span className="sb-filter-cnt">{statusCounts.needsReply}</span>
            </button>
            <button
              type="button"
              className={`sb-filter-status-opt${filter.status === "pinned" ? " is-active" : ""}`}
              onClick={() => onToggleStatus("pinned")}
            >
              <Pin size={11} />
              <span>已置顶</span>
              <span className="sb-filter-cnt">{statusCounts.pinned}</span>
            </button>
          </div>

          {showProjectSection && (
            <>
              <div className="custom-pop-div" />
              <div className="custom-pop-sec">项目</div>
              <div className="sb-filter-proj-list thin-scroll">
                {filterProjects.map((p) => {
                  const active = filter.projectIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`custom-pop-item sb-filter-proj-row${active ? " is-active" : ""}`}
                      onClick={() => onToggleProject(p.id)}
                    >
                      <Folder size={13} className="sb-filter-row-ico" />
                      <span className="sb-filter-row-label">{p.name}</span>
                      <span className="sb-filter-cnt">{p.count}</span>
                      <span className="sb-filter-check">
                        {active && <Check size={12} />}
                      </span>
                    </button>
                  );
                })}
                {(unassignedCount > 0 || filter.projectIds.includes(NO_PROJECT_FILTER)) && (
                  <button
                    type="button"
                    className={`custom-pop-item sb-filter-proj-row${filter.projectIds.includes(NO_PROJECT_FILTER) ? " is-active" : ""}`}
                    onClick={() => onToggleProject(NO_PROJECT_FILTER)}
                  >
                    <Inbox size={13} className="sb-filter-row-ico" />
                    <span className="sb-filter-row-label">未关联项目</span>
                    <span className="sb-filter-cnt">{unassignedCount}</span>
                    <span className="sb-filter-check">
                      {filter.projectIds.includes(NO_PROJECT_FILTER) && <Check size={12} />}
                    </span>
                  </button>
                )}
              </div>
            </>
          )}

          {showAgentSection && (
            <>
              <div className="custom-pop-div" />
              <div className="custom-pop-sec">成员 / 统筹</div>
              <div className="sb-filter-avatar-row">
                {agents.map((ag) => {
                  const active = filter.agentIds.includes(ag.id);
                  const name = ag.displayName || ag.name;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      className={`sb-filter-avatar-btn${active ? " is-active" : ""}`}
                      title={active ? `取消筛选 ${name}` : `按 ${name} 筛选`}
                      aria-label={name}
                      aria-pressed={active}
                      onClick={() => onToggleAgent(ag.id)}
                    >
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                      {active && (
                        <span className="sb-filter-avatar-badge" aria-hidden="true">
                          <Check size={8} strokeWidth={2.8} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {filterActive && (
        <>
          <div className="custom-pop-div" />
          <div className="sb-filter-pop-foot">
            <span>匹配 {matchedCount} 个话题</span>
            <button
              type="button"
              className="sb-filter-reset-link"
              onClick={onResetFilters}
            >
              重置筛选
            </button>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
