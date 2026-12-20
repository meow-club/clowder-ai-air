import { createContext } from "react";
import { ArrowUpRight, FileText, FileCode } from "lucide-react";
import type { Agent, Approval, WorkCardRef } from "../lib/api";
import { approvalWorks } from "../lib/approvalCard";
import { relayClient } from "../lib/relayClient";
import { useI18n } from "../lib/i18n";
import { workQuote } from "../lib/works";
import { LightboxShell } from "./markdown/MediaLightbox";
import { WorkPreviewSurface } from "./WorkPreviewSurface";
import "./ApprovalWorks.css";

export const InboxFeedback = createContext<{
  approvalId: string;
  item: WorkCardRef;
  consume: () => void;
} | null>(null);

export function ApprovalWorks({ approval, onOpen }: {
  approval?: Approval;
  onOpen: (ref: WorkCardRef) => void;
}) {
  const refs = approval && approvalWorks(approval);
  if (!refs?.length) return null;
  return <div className="approval-works">
    {refs.map(ref => {
      const Icon = ref.kind === "html" ? FileCode : FileText;
      return <button type="button" key={ref.workId} title={ref.title} onClick={() => onOpen(ref)}>
        <Icon size={16} /><span>{ref.title}</span><small>v{ref.version}</small><ArrowUpRight size={14} />
      </button>;
    })}
  </div>;
}

export function ApprovalPreview({ item, agents, hostId, hostName, onClose, onFeedback, onFillComposer }: {
  item: WorkCardRef;
  agents: Agent[];
  hostId?: string;
  hostName?: string;
  onClose: () => void;
  onFeedback?: () => void;
  onFillComposer?: (text: string) => void;
}) {
  const { L } = useI18n();
  const remote = hostId && hostId !== relayClient.getActiveHostId();
  return <LightboxShell title={item.title + " · v" + item.version} onClose={onClose}>
    {remote && <div className="approval-source">{hostName || hostId} · {L("只读", "Read only")}</div>}
    <WorkPreviewSurface key={[hostId, item.workId, item.version].join(":")} embedded agents={agents} hostId={hostId} workId={item.workId}
      initialVersion={item.version} fallbackRef={item} allowWindowFullscreen={false}
      onReturn={onClose} onFeedback={onFeedback}
      onQuoteWork={remote || !onFillComposer ? undefined : (work, version) => {
        onFillComposer(workQuote(work, version.version) + " ");
        onClose();
      }} />
  </LightboxShell>;
}
