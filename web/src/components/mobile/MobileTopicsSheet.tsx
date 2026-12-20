import { Infinity as InfinityIcon, Pin, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, Topic } from "../../lib/api";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { splitPinnedTopics } from "../../lib/sidebarView";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { MobileBottomSheet } from "../MobileBottomSheet";
import { SearchField } from "../SearchField";
import { WorkingIndicator } from "../WorkingIndicator";
import {
  topicStatusClass,
  type MultiHostInboxEntry,
  type TopicQuickFilter,
} from "./mobileTypes";

export interface MobileTopicsSheetProps {
  open: boolean;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  topics: Topic[];
  agentById: Map<string, Agent>;
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSelectTopic: (tid: string) => void;
  onOpenNewTopic: () => void;
  onOpenDevices: () => void;
}

export function MobileTopicsSheet({
  open,
  hosts,
  activeHost,
  activeTopic,
  topics,
  agentById,
  pendingByHost,
  L,
  onClose,
  onSelectTopic,
  onOpenNewTopic,
  onOpenDevices,
}: MobileTopicsSheetProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [topicFilter, setTopicFilter] = useState<TopicQuickFilter>("all");

  const filteredTopics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = topics.filter((t) => !t.archived);
    if (topicFilter === "active") {
      list = list.filter((t) => t.status === "working");
    } else if (topicFilter === "unread") {
      list = list.filter((t) => t.unreadCount > 0);
    } else if (topicFilter === "needs_reply") {
      list = list.filter((t) => t.status === "needs_reply" || t.status === "error");
    } else if (topicFilter === "pinned") {
      list = list.filter((t) => t.pinned);
    }
    if (!q) return list;
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q) ||
        (t.needsReplyNote ?? "").toLowerCase().includes(q) ||
        t.projects.some((p) => p.name.toLowerCase().includes(q)),
    );
  }, [topics, searchQuery, topicFilter]);

  const { pinnedItems: pinnedTopics, regularItems: regularTopics } = useMemo(
    () => splitPinnedTopics(filteredTopics, "activity"),
    [filteredTopics],
  );

  const activeAttentionTopics = useMemo(
    () => regularTopics.filter((t) => t.status !== "idle"),
    [regularTopics],
  );
  const recentIdleTopics = useMemo(
    () => regularTopics.filter((t) => t.status === "idle"),
    [regularTopics],
  );

  const renderTopicRow = (t: Topic, idx: number) => {
    const topicLead = t.leadAgentId ? agentById.get(t.leadAgentId) : undefined;
    const primaryProj = t.projects[0];
    return (
      <div key={t.id}>
        {idx > 0 && <div className="m-bs-div" />}
        <button
          type="button"
          className={`m-bs-row${t.id === activeTopic?.id ? " is-selected" : ""}${t.unreadCount > 0 ? " is-unread" : ""}`}
          onClick={() => onSelectTopic(t.id)}
        >
          {topicLead ? (
            <AgentAvatar agent={topicLead} size={AVATAR_SIZE.compact} />
          ) : (
            <span className="m-bs-row-dotwrap">
              {t.status === "working" ? (
                <WorkingIndicator size={12} />
              ) : (
                <span className={`m-dot ${topicStatusClass(t.status)}`} />
              )}
            </span>
          )}
          <span className="m-bs-row-main">
            <span className="m-bs-row-title-line">
              {t.pinned && <Pin size={11} className="m-topic-pin-ico" />}
              <span className="m-bs-row-title">{t.title || L("未命名话题", "Untitled topic")}</span>
              {t.endlessMode && <InfinityIcon size={12} className="m-topic-endless-ico" />}
            </span>
            <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>
              {primaryProj
                ? `${primaryProj.name}${t.needsReplyNote || t.statusNote ? ` · ${t.needsReplyNote || t.statusNote}` : ""}`
                : t.needsReplyNote || t.statusNote || L("纯讨论", "General")}
            </span>
          </span>
          {t.unreadCount > 0 ? (
            <span className="m-topic-unread">{t.unreadCount}</span>
          ) : t.status === "working" ? (
            <WorkingIndicator size={12} />
          ) : (
            <span className={`m-dot ${topicStatusClass(t.status)}`} />
          )}
        </button>
      </div>
    );
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("话题与设备", "Topics & Devices")}
      header={
        <>
          <h3>{L("话题与设备", "Topics & Devices")}</h3>
          <div className="m-bs-head-right">
            <button
              type="button"
              className="btn subtle btn-sm"
              disabled={!activeHost?.online}
              onClick={onOpenNewTopic}
            >
              <Plus size={13} />
              <span>{L("新话题", "New Topic")}</span>
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </div>
        </>
      }
    >
      <div className="m-dev-pills">
        {hosts.map((h) => {
          const cnt = pendingByHost[h.deviceId]?.length ?? 0;
          return (
            <button
              key={h.deviceId}
              type="button"
              className={`m-dev-pill${h.deviceId === activeHost?.deviceId ? " is-active" : ""}`}
              onClick={() => relayClient.setActiveHost(h.deviceId)}
            >
              <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
              <span>{h.deviceName}</span>
              {cnt > 0 && <span className="m-dev-pill-cnt">{cnt}</span>}
            </button>
          );
        })}
        <button type="button" className="m-dev-pill" onClick={onOpenDevices}>
          <Plus size={13} />
          <span>{L("配对", "Pair")}</span>
        </button>
      </div>

      <SearchField
        variant="card"
        size="lg"
        fullWidth
        enterKeyHint="search"
        placeholder={L("搜索话题或项目…", "Search topics or projects…")}
        value={searchQuery}
        onChange={setSearchQuery}
      />

      <div className="m-filter-pills">
        {(
          [
            { id: "all", label: L("全部", "All") },
            { id: "active", label: L("干活中", "Working") },
            { id: "unread", label: L("未读", "Unread") },
            { id: "needs_reply", label: L("待处理", "Needs attention") },
            { id: "pinned", label: L("置顶", "Pinned") },
          ] as const
        ).map((f) => (
          <button
            key={f.id}
            type="button"
            className={`m-filter-pill${topicFilter === f.id ? " is-active" : ""}`}
            onClick={() => setTopicFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {topicFilter === "pinned" ? (
        pinnedTopics.length > 0 && (
          <div className="m-bs-group">
            {pinnedTopics.map((t, idx) => renderTopicRow(t, idx))}
          </div>
        )
      ) : (
        <>
          {pinnedTopics.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("置顶", "Pinned")}</span>
                <span>{pinnedTopics.length}</span>
              </div>
              <div className="m-bs-group">
                {pinnedTopics.map((t, idx) => renderTopicRow(t, idx))}
              </div>
            </>
          )}

          {activeAttentionTopics.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("进行中与待处理", "Active & Needs Attention")}</span>
                <span>{activeAttentionTopics.length}</span>
              </div>
              <div className="m-bs-group">
                {activeAttentionTopics.map((t, idx) => renderTopicRow(t, idx))}
              </div>
            </>
          )}

          {recentIdleTopics.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("最近话题", "Recent Topics")}</span>
                <span>{recentIdleTopics.length}</span>
              </div>
              <div className="m-bs-group">
                {recentIdleTopics.map((t, idx) => renderTopicRow(t, idx))}
              </div>
            </>
          )}
        </>
      )}

      {filteredTopics.length === 0 && (
        <div className="m-bs-empty">{L("没有匹配的话题", "No matching topics")}</div>
      )}
    </MobileBottomSheet>
  );
}
