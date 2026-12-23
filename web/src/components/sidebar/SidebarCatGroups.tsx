import { Plus, Users } from "lucide-react";
import {
  groupCatToAgent,
  type CatGroupView,
  type Topic,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import "./SidebarCatGroups.css";

interface SidebarCatGroupsSectionProps {
  groups: CatGroupView[];
  topicsById: Map<string, Topic>;
  topicPendingCounts?: Map<string, number>;
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  onSelectTopic: (topicId: string) => void;
  onOpenCreateGroup: () => void;
}

export function SidebarCatGroupsSection({
  groups,
  topicsById,
  topicPendingCounts,
  activeTopicId,
  isTopicSelectionAllowed,
  onSelectTopic,
  onOpenCreateGroup,
}: SidebarCatGroupsSectionProps) {
  const { L } = useI18n();

  return (
    <div className="sb-section sb-groups-section">
      <div className="sb-section-head">
        <span className="sb-section-head-left">
          <span className="sb-section-head-title">{L("猫猫群", "Cat Groups")}</span>
          {groups.length > 0 && <span className="sb-count">{groups.length}</span>}
        </span>
        <span className="sb-section-head-right">
          <button
            type="button"
            className="sb-filter-btn"
            title={L("拉一个猫猫群", "Start a Cat Group")}
            aria-label={L("拉一个猫猫群", "Start a Cat Group")}
            onClick={onOpenCreateGroup}
          >
            <Plus size={13.5} strokeWidth={2} />
          </button>
        </span>
      </div>

      {groups.length > 0 && groups.map((g) => {
          const tp = g.topicId ? topicsById.get(g.topicId) : undefined;
          const isSelected = Boolean(isTopicSelectionAllowed && g.topicId && activeTopicId === g.topicId);
          const unread = tp?.unreadCount ?? 0;
          const pendingApprovals = g.topicId ? (topicPendingCounts?.get(g.topicId) ?? 0) : 0;
          const isError = tp?.status === "error";
          const isNeedsReply = tp?.status === "needs_reply";
          const hasAttention = isError || isNeedsReply || pendingApprovals > 0;
          const isWorking = Boolean((g.working && g.working.length > 0) || tp?.status === "working");
          const cats = g.members.flatMap((m) => m.cats).slice(0, 2);
          const attentionNote = (tp?.needsReplyNote || tp?.statusNote || "").trim();
          const baseTitle = L(
            `${g.name} · ${g.members.length} 人`,
            `${g.name} · ${g.members.length} members`,
          );
          const rowTitle = attentionNote ? `${baseTitle}\n${attentionNote}` : baseTitle;
          const unreadText = unread > 99 ? "99+" : String(unread);
          return (
            <button
              key={g.id}
              type="button"
              className={`topic-row is-compact sb-group-row${isSelected ? " is-selected" : ""}${unread > 0 || hasAttention ? " has-unread" : ""}`}
              onClick={() => {
                if (g.topicId) onSelectTopic(g.topicId);
              }}
              title={rowTitle}
            >
              <span className="sb-group-row-inner">
                {isWorking ? (
                  <span className="sb-group-working-wrap">
                    <WorkingIndicator size={12} />
                  </span>
                ) : cats.length > 0 ? (
                  <span className="sb-group-avas">
                    {cats.map((c) => (
                      <span key={c.id || c.name}>
                        <AgentAvatar agent={groupCatToAgent(c)} size={AVATAR_SIZE.chip} />
                      </span>
                    ))}
                  </span>
                ) : (
                  <Users size={13.5} strokeWidth={1.8} className="sb-group-fallback-ico" />
                )}
                <span className="sb-group-name">{g.name}</span>
                {isError ? (
                  <span className="sb-group-unread is-error">{unread > 0 ? unreadText : "!"}</span>
                ) : isNeedsReply ? (
                  <span className="sb-group-unread is-attention">
                    {unread > 0 ? `@ ${unreadText}` : "@"}
                  </span>
                ) : pendingApprovals > 0 ? (
                  <span className="sb-group-unread is-attention">
                    {unread > 0 ? unreadText : pendingApprovals}
                  </span>
                ) : unread > 0 ? (
                  <span className="sb-group-unread">{unreadText}</span>
                ) : (
                  <span className="sb-count">{g.members.length}</span>
                )}
              </span>
            </button>
          );
        })}
    </div>
  );
}
