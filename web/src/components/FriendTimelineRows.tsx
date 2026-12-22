import { useState } from "react";
import { api, ApiError, type Agent, type Message } from "../lib/api";
import { parseFriendDeviceIdFromPeerTopic } from "../lib/friendPrivacy";
import { useI18n } from "../lib/i18n";
import type { OpenWork } from "../ui/MessageWorkCard";
import { formatTime } from "./ChatTimelineRowParts";
import { MarkdownContent } from "./markdown/MarkdownContent";

export function FriendPeerTopicChip({
  peerTopicId,
  peerLabel,
  onSelectTopic,
}: {
  peerTopicId: string;
  peerLabel: string;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const [opening, setOpening] = useState(false);
  const [removed, setRemoved] = useState(false);
  const deviceId = parseFriendDeviceIdFromPeerTopic(peerTopicId);

  if (removed) {
    return (
      <span
        className="dm-peer-topic is-removed"
        title={L("该好友已移除，无法打开话题", "Friend removed — topic unavailable")}
      >
        {peerLabel} · {L("已移除", "Removed")}
      </span>
    );
  }

  if (!onSelectTopic || !deviceId) {
    return <span className="dm-peer-topic">{peerLabel}</span>;
  }

  return (
    <button
      type="button"
      className="dm-peer-topic"
      disabled={opening}
      title={L(`打开好友「${peerLabel}」的独立话题`, `Open friend topic "${peerLabel}"`)}
      onClick={() => {
        if (opening) return;
        setOpening(true);
        void api
          .ensureFriendTopic(deviceId)
          .then((tp) => {
            onSelectTopic(tp.id);
          })
          .catch((err) => {
            setRemoved(err instanceof ApiError && err.status === 404);
          })
          .finally(() => {
            setOpening(false);
          });
      }}
    >
      {peerLabel}
    </button>
  );
}

export function FriendGlassBoxRow({
  m,
  topicId,
  agents,
  agentMap,
  isHighlighted,
  onOpenFile,
  onOpenWork,
  onFillComposer,
}: {
  m: Message;
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  isHighlighted: boolean;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer: (text: string) => void;
}) {
  const { L } = useI18n();
  const isIncoming = m.peerDirection === "in";
  const fromName =
    (m.agentId ? agentMap.get(m.agentId)?.displayName : undefined) ??
    m.senderName ??
    m.agentId ??
    L("成员", "Member");
  const toName = m.recipientAgentId
    ? agentMap.get(m.recipientAgentId)?.displayName ?? m.recipientAgentId
    : "";
  const peerLabel = m.peerTopicTitle || "";
  const dirLabel = isIncoming ? L("来信", "Inbound") : L("外发", "Outbound");
  const statusLabel =
    m.status === "streaming"
      ? L("传输中…", "Sending…")
      : m.status === "error"
        ? L("未送达", "Failed")
        : "";

  return (
    <div
      className={`friend-glass-row ${isIncoming ? "is-in" : "is-out"}${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="friend-glass-head">
        <span className={`friend-glass-dir ${isIncoming ? "is-in" : "is-out"}`}>
          {dirLabel}
        </span>
        <span className="friend-glass-who">
          {fromName}
          {toName ? ` → ${toName}` : !isIncoming && peerLabel ? ` → ${peerLabel}` : ""}
        </span>
        {statusLabel && (
          <span className={`friend-glass-status${m.status === "error" ? " is-error" : ""}`}>
            {statusLabel}
          </span>
        )}
        <span className="friend-glass-time">{formatTime(m.createdAt)}</span>
      </div>
      {m.content && (
        <div className="friend-glass-body">
          <MarkdownContent
            content={m.content}
            topicId={topicId}
            agents={agents}
            streaming={m.status === "streaming"}
            compact
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {m.errorText && <div className="msg-error">{m.errorText}</div>}
    </div>
  );
}
