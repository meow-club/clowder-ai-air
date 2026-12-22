import { ChevronRight, MessageSquare } from "lucide-react";
import { memo, useMemo, useState } from "react";
import {
  api,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type Attachment,
  type Message,
  type Work,
} from "../../lib/api";
import { resolveAgentLastEventMs } from "../../lib/agentSilence";
import {
  isFlatFriendTopicMessage,
  isFriendDMMessage,
  parseFriendDeviceIdFromPeerTopic,
} from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { copyUserMessageToClipboard, writeTextToClipboard } from "../../lib/messageCopy";
import { useAgentSilenceHint } from "../../lib/useAgentSilenceHint";
import { workQuote } from "../../lib/works";
import { MarkdownContent } from "../markdown/MarkdownContent";
import { LightboxShell } from "../markdown/MediaLightbox";
import type { OpenWork } from "../../ui/MessageWorkCard";
import {
  formatMsgTime,
  MobileAgentMessage,
  MobileEventMessage,
  MobileScheduleMessage,
  MobileSystemMessage,
  MobileUserMessage,
  type AgentRuntimeBadgeMeta,
} from "./MobileMessageParts";
import { WorkPreviewSurface } from "../WorkPreviewSurface";
import "./MobileMessageItem.css";

export type { AgentRuntimeBadgeMeta };

export type MobileTimelineItem =
  | { kind: "message"; message: Message }
  | { kind: "dm_group"; id: string; messages: Message[] };

export function groupMobileTimelineItems(
  messages: Message[],
  topicExternalKey?: string,
): MobileTimelineItem[] {
  const items: MobileTimelineItem[] = [];
  for (const m of messages) {
    if (isFlatFriendTopicMessage(m, topicExternalKey)) {
      items.push({ kind: "message", message: m });
    } else if (m.channel === "dm") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "dm_group") {
        prev.messages.push(m);
      } else {
        items.push({ kind: "dm_group", id: `dm-${m.id}`, messages: [m] });
      }
    } else {
      items.push({ kind: "message", message: m });
    }
  }
  return items;
}

function summarizeDMPreview(text: string): string {
  const first = text.replace(/\s+/g, " ").trim();
  if (first.length <= 32) return first;
  return `${first.slice(0, 32)}…`;
}

export interface MobileMessageItemProps {
  msg: Message;
  agent?: Agent;
  isLead: boolean;
  runtimeMeta?: AgentRuntimeBadgeMeta;
  agentRuntimeState?: ActiveAgentState;
  topicId: string;
  topicExternalKey?: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  worksById?: Map<string, Work>;
  approval?: Approval;
  onResolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onToast: (msg: string) => void;
}

function MobileWorkPreviewModal({
  preview,
  agents,
  worksById,
  openWork,
  onFillComposer,
  onClose,
}: {
  preview: { id: string; version?: number; title: string } | null;
  agents: Agent[];
  worksById?: Map<string, Work>;
  openWork: OpenWork;
  onFillComposer: (text: string) => void;
  onClose: () => void;
}) {
  if (!preview) return null;
  return (
    <LightboxShell title={preview.title} onClose={onClose}>
      <WorkPreviewSurface
        embedded
        allowWindowFullscreen={false}
        key={preview.id}
        agents={agents}
        workId={preview.id}
        initialVersion={preview.version}
        initialWork={worksById?.get(preview.id)}
        onOpenWork={openWork}
        onQuoteWork={(work, version) => {
          const tok = workQuote(work, version.version);
          if (tok) onFillComposer(`${tok} `);
          onClose();
        }}
      />
    </LightboxShell>
  );
}

function MobileFriendGlassBoxRow({
  msg,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onFillComposer,
}: {
  msg: Message;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
}) {
  const { L } = useI18n();
  const isIncoming = msg.peerDirection === "in";
  const fromName =
    (msg.agentId ? agentById.get(msg.agentId)?.displayName : undefined) ??
    msg.senderName ??
    msg.agentId ??
    L("成员", "Member");
  const toName = msg.recipientAgentId
    ? agentById.get(msg.recipientAgentId)?.displayName ?? msg.recipientAgentId
    : "";
  const peerLabel = msg.peerTopicTitle || "";
  const dirLabel = isIncoming ? L("来信", "In") : L("外发", "Out");
  const statusLabel =
    msg.status === "streaming"
      ? L("传输中…", "Sending…")
      : msg.status === "error"
        ? L("未送达", "Failed")
        : "";

  return (
    <div className={`m-friend-glass-row ${isIncoming ? "is-in" : "is-out"}`}>
      <div className="m-friend-glass-head">
        <span className={`m-friend-glass-dir ${isIncoming ? "is-in" : "is-out"}`}>
          {dirLabel}
        </span>
        <span className="m-friend-glass-who">
          {fromName}
          {toName ? ` → ${toName}` : !isIncoming && peerLabel ? ` → ${peerLabel}` : ""}
        </span>
        {statusLabel && (
          <span className={`m-friend-glass-status${msg.status === "error" ? " is-error" : ""}`}>
            {statusLabel}
          </span>
        )}
        <span className="m-friend-glass-time">{formatMsgTime(msg.createdAt)}</span>
      </div>
      {msg.content && (
        <div className="m-friend-glass-body">
          <MarkdownContent
            content={msg.content}
            topicId={topicId}
            agents={agents}
            streaming={msg.status === "streaming"}
            compact
            onOpenFile={onOpenFile}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {msg.errorText && <div className="msg-error">{msgErrorText(msg.errorText)}</div>}
    </div>
  );
}

export const MobileMessageItem = memo(function MobileMessageItem(props: MobileMessageItemProps) {
  const {
    msg, agent, isLead, runtimeMeta, agentRuntimeState, topicId, topicExternalKey, agents, agentById,
    worksById, approval, onResolveApproval, onOpenFile,
    onFillComposer, onOpenLightbox, onToast,
  } = props;
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [preview, setPreview] = useState<{ id: string; version?: number; title: string } | null>(null);

  const isAgentStreaming = msg.senderType === "agent" && msg.status === "streaming";
  const agentLastEventMs = isAgentStreaming ? resolveAgentLastEventMs(agentRuntimeState, msg) : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);
  const worksList = useMemo(
    () => (worksById ? Array.from(worksById.values()) : undefined),
    [worksById],
  );
  if (isFlatFriendTopicMessage(msg, topicExternalKey)) {
    return (
      <MobileFriendGlassBoxRow
        msg={msg}
        topicId={topicId}
        agents={agents}
        agentById={agentById}
        onOpenFile={onOpenFile}
        onFillComposer={onFillComposer}
      />
    );
  }
  const openWork: OpenWork = (id, version, ref) => {
    const matched = worksById?.get(id) ?? worksList?.find((w) => w.slug === id);
    setPreview({
      id: matched?.id ?? id,
      version,
      title: matched?.title || ref?.title || L("作品", "Work"),
    });
  };
  const workPreview = (
    <MobileWorkPreviewModal
      preview={preview}
      agents={agents}
      worksById={worksById}
      openWork={openWork}
      onFillComposer={onFillComposer}
      onClose={() => setPreview(null)}
    />
  );

  const flashCopied = (ok: boolean) => {
    if (ok) {
      setCopied(true);
      onToast(L("已复制", "Copied"));
      window.setTimeout(() => setCopied(false), 1400);
    } else {
      onToast(L("复制失败", "Copy failed"));
    }
  };
  const handleCopyText = (text: string) => void writeTextToClipboard(text).then(flashCopied);
  const handleCopyUserMsg = (atts: Attachment[]) =>
    void copyUserMessageToClipboard(msg.content, atts, { fetcher: api.fetchAttachment }).then(
      flashCopied,
    );

  const shared = {
    msg, topicId, agents, worksList, workPreview, openWork,
    onOpenFile, onFillComposer, onOpenLightbox,
  };
  if (msg.senderType === "user") {
    return (
      <MobileUserMessage
        {...shared}
        copied={copied}
        onCopyText={handleCopyText}
        onCopyUserMsg={handleCopyUserMsg}
      />
    );
  }
  if (msg.senderType === "event") return <MobileEventMessage {...shared} />;
  if (msg.senderType === "schedule") return <MobileScheduleMessage {...shared} />;
  if (msg.senderType === "system") {
    return (
      <MobileSystemMessage
        {...shared}
        agentById={agentById}
        worksById={worksById}
        approval={approval}
        onResolveApproval={onResolveApproval}
      />
    );
  }
  return (
    <MobileAgentMessage
      {...shared}
      agent={agent}
      isLead={isLead}
      runtimeMeta={runtimeMeta}
      worksById={worksById}
      approval={approval}
      copied={copied}
      infoOpen={infoOpen}
      silentHint={silentHint}
      onToggleInfo={() => setInfoOpen((v) => !v)}
      onCopyText={handleCopyText}
      onResolveApproval={onResolveApproval}
    />
  );
});

export interface MobileDmGroupRowProps {
  messages: Message[];
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
}

function buildDmGroupSummary(
  messages: Message[],
  agentById: Map<string, Agent>,
  L: (zh: string, en: string) => string,
) {
  const pairNames: string[] = [];
  const seenIds = new Set<string>();
  const peerTopicLabels: string[] = [];
  const seenPeerTopics = new Set<string>();
  for (const dm of messages) {
    for (const id of [dm.agentId, dm.recipientAgentId]) {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        pairNames.push(agentById.get(id)?.displayName ?? id);
      }
    }
    if (dm.peerTopicId && !seenPeerTopics.has(dm.peerTopicId)) {
      seenPeerTopics.add(dm.peerTopicId);
      peerTopicLabels.push(dm.peerTopicTitle || dm.peerTopicId);
    }
  }
  const streaming = messages.some((dm) => dm.status === "streaming");
  const lastDM = messages[messages.length - 1];
  const preview = lastDM?.content ? summarizeDMPreview(lastDM.content) : "";
  const foldTitle =
    peerTopicLabels.length > 0
      ? peerTopicLabels.length === 1
        ? L(
            `跨话题私聊 · ${peerTopicLabels[0]} · ${messages.length} 条`,
            `Cross-topic DM · ${peerTopicLabels[0]} · ${messages.length}`,
          )
        : L(`跨话题私聊了 ${messages.length} 条`, `${messages.length} cross-topic DMs`)
      : L(
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "同伴"} 私聊了 ${messages.length} 条`,
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "Peers"} · ${messages.length} ${messages.length === 1 ? "DM" : "DMs"}`,
        );
  return { foldTitle, streaming, preview };
}

function MobileFriendPeerChip({
  peerTopicId,
  peerLabel,
  onSelectTopic,
}: {
  peerTopicId: string;
  peerLabel: string;
  onSelectTopic: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const [opening, setOpening] = useState(false);
  const [removed, setRemoved] = useState(false);
  const deviceId = parseFriendDeviceIdFromPeerTopic(peerTopicId);

  if (removed) {
    return (
      <span className="m-dm-peer-btn is-removed">
        {peerLabel} · {L("已移除", "Removed")}
      </span>
    );
  }
  if (!deviceId) {
    return <span className="m-dm-peer-btn">{peerLabel}</span>;
  }
  return (
    <button
      type="button"
      className="m-dm-peer-btn"
      disabled={opening}
      onClick={() => {
        if (opening) return;
        setOpening(true);
        void api
          .ensureFriendTopic(deviceId)
          .then((tp) => onSelectTopic(tp.id))
          .catch(() => setRemoved(true))
          .finally(() => setOpening(false));
      }}
    >
      {peerLabel}
    </button>
  );
}

function MobileDmEntryCard({
  dm,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onFillComposer,
  onSelectTopic,
}: {
  dm: Message;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const fromName =
    (dm.agentId ? agentById.get(dm.agentId)?.displayName : undefined) ??
    dm.senderName ??
    dm.agentId ??
    L("成员", "Member");
  const toName = dm.recipientAgentId
    ? (agentById.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId)
    : "";
  const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
  const isFriendDM = isFriendDMMessage(dm);
  const peerChip = dm.peerTopicId ? (
    isFriendDM ? (
      <MobileFriendPeerChip
        peerTopicId={dm.peerTopicId}
        peerLabel={peerLabel}
        onSelectTopic={onSelectTopic}
      />
    ) : (
      <button type="button" className="m-dm-peer-btn" onClick={() => onSelectTopic(dm.peerTopicId!)}>
        {peerLabel}
      </button>
    )
  ) : null;
  return (
    <div className="m-dm-item">
      <div className="m-dm-item-head">
        <span className="m-dm-item-who">
          {dm.peerDirection === "in" && peerChip}
          <span>
            {fromName}
            {toName ? ` → ${toName}` : ""}
          </span>
          {dm.peerDirection === "out" && peerChip}
        </span>
        <span className="m-msg-agent-time">{formatMsgTime(dm.createdAt)}</span>
      </div>
      {dm.content && (
        <div className="m-dm-item-body">
          <MarkdownContent
            content={dm.content}
            topicId={topicId}
            agents={agents}
            streaming={dm.status === "streaming"}
            compact
            onOpenFile={onOpenFile}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {dm.errorText && <div className="msg-error">{msgErrorText(dm.errorText)}</div>}
    </div>
  );
}

export const MobileDmGroupRow = memo(function MobileDmGroupRow({
  messages,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onFillComposer,
  onSelectTopic,
}: MobileDmGroupRowProps) {
  const { L } = useI18n();
  const { foldTitle, streaming, preview } = buildDmGroupSummary(messages, agentById, L);

  return (
    <details className="m-dm-fold">
      <summary>
        <ChevronRight size={13} className="m-dm-chev" />
        <MessageSquare size={12} className="m-dm-ico" />
        <span className="m-dm-title">{foldTitle}</span>
        {streaming && <span className="m-dm-live">{L("沟通中…", "Chatting…")}</span>}
        {preview && <span className="m-dm-preview">· {preview}</span>}
      </summary>
      <div className="m-dm-list">
        {messages.map((dm) => (
          <MobileDmEntryCard
            key={dm.id}
            dm={dm}
            topicId={topicId}
            agents={agents}
            agentById={agentById}
            onOpenFile={onOpenFile}
            onFillComposer={onFillComposer}
            onSelectTopic={onSelectTopic}
          />
        ))}
      </div>
    </details>
  );
});

function msgErrorText(err: string): string {
  return err.trim();
}
