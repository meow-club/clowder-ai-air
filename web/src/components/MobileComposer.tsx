import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Agent,
  DeliveryMode,
  DetectedHarness,
  TopicQueueSnapshot,
} from "../lib/api";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
} from "../lib/composerCompletion";
import { EMPTY_DRAFT, useTopicDraft, type DraftAttachment } from "../lib/draftStore";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import { isStalePostSendEcho, isUncertainSendError } from "../lib/mobileSheet";
import type { LightboxOpenRequest } from "../lib/topicImages";
import { findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import { resolveFormattedAgentRuntime } from "./AgentAvatar";
import {
  MobileComposerAttachmentStrip,
  MobileComposerInlineMentions,
  MobileComposerRecoverBar,
  MobileComposerToolbar,
  type InlineMentionCandidate,
} from "./mobile/MobileComposerBar";
import { MobileComposerQueueDock } from "./mobile/MobileComposerQueueDock";
import {
  MobileEffortSheet,
  MobileMentionSheet,
  MobileStopAgentsSheet,
} from "./mobile/MobileComposerSheets";
import { useMobileComposerAttachments } from "./mobile/useMobileComposerAttachments";
import { useMobileComposerRouting } from "./mobile/useMobileComposerRouting";
import "./MobileComposer.css";

export interface MobileComposerProps {
  draftKey: string;
  topicId: string;
  leadAgentId?: string;
  fallbackAgentId?: string;
  agents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  activeAgents: string[];
  isWorking: boolean;
  endlessMode?: boolean;
  queue: TopicQueueSnapshot | null;
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
  ) => Promise<{ queued?: boolean }>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onFocusChange: (focused: boolean) => void;
  onToast: (msg: string) => void;
  onOpenLightbox: (img: LightboxOpenRequest) => void;
  externalFillRequest?: { id: number; text: string } | null;
}

export function MobileComposer({
  draftKey,
  topicId,
  leadAgentId = "",
  fallbackAgentId = "",
  agents,
  harnesses,
  agentEfforts,
  onChangeAgentEfforts,
  activeAgents,
  isWorking,
  endlessMode = false,
  queue,
  onQueueChange,
  onSend,
  onCancel,
  onFocusChange,
  onToast,
  onOpenLightbox,
  externalFillRequest,
}: MobileComposerProps) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [draft, onDraftChange] = useTopicDraft(draftKey);
  const [sending, setSending] = useState(false);
  const [failedRecoverDraft, setFailedRecoverDraft] = useState<{
    text: string;
    attachments: DraftAttachment[];
    reason: string;
  } | null>(null);
  const [activeSheet, setActiveSheet] = useState<"none" | "mention" | "effort" | "stop">("none");
  const [effortTabId, setEffortTabId] = useState("");
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [focused, setFocused] = useState(false);
  const [dismissedTriggerKey, setDismissedTriggerKey] = useState<string | null>(null);
  const [inputEpoch, setInputEpoch] = useState(0);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputEpochRef = useRef(0);
  const lastAppliedFillIdRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const justEndedComposeRef = useRef(false);
  const justEndedTimerRef = useRef<number | null>(null);
  const lastSentGuardRef = useRef<{ raw: string; guardUntil: number }>({ raw: "", guardUntil: 0 });
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const { handleFileInputChange, handlePaste, removeDraftAttachment } = useMobileComposerAttachments({
    topicId,
    draftRef,
    onDraftChange,
    onToast,
  });

  const routing = useMobileComposerRouting({
    draftText: draft.text,
    agents,
    activeAgents,
    isWorking,
    leadAgentId,
    fallbackAgentId,
    harnesses,
    agentEfforts,
    effortTabId,
    onDraftChange,
  });

  useEffect(() => {
    if (!externalFillRequest) return;
    if (lastAppliedFillIdRef.current === externalFillRequest.id) return;
    lastAppliedFillIdRef.current = externalFillRequest.id;
    onDraftChange((prev) => ({
      ...prev,
      text: externalFillRequest.text,
    }));
    window.setTimeout(() => {
      const ta = inputRef.current;
      if (ta) {
        ta.focus();
        const end = ta.value.length;
        ta.setSelectionRange(end, end);
      }
    }, 30);
  }, [externalFillRequest, onDraftChange]);

  useEffect(() => {
    composingRef.current = false;
    justEndedComposeRef.current = false;
    lastSentGuardRef.current = { raw: "", guardUntil: 0 };
    setFailedRecoverDraft(null);
    setActiveSheet("none");
  }, [topicId, draftKey]);

  useEffect(() => {
    return () => {
      if (justEndedTimerRef.current !== null) {
        window.clearTimeout(justEndedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(132, Math.max(24, ta.scrollHeight))}px`;
  }, [draft.text, topicId, inputEpoch]);

  const activeTrigger = useMemo(() => {
    if (!focused) return null;
    const trig = detectCompletionTrigger(draft.text, selection.start, selection.end);
    return trig?.kind === "mention" ? trig : null;
  }, [focused, draft.text, selection.start, selection.end]);

  const triggerKey = activeTrigger ? `mention:${activeTrigger.start}` : null;
  const effectiveTrigger =
    activeTrigger && triggerKey !== dismissedTriggerKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedTriggerKey !== null && dismissedTriggerKey !== triggerKey)) {
      setDismissedTriggerKey(null);
    }
  }, [triggerKey, dismissedTriggerKey]);

  const inlineMentionCandidates = useMemo<InlineMentionCandidate[]>(() => {
    if (!effectiveTrigger) return [];
    const items: InlineMentionCandidate[] = [
      ...routing.readyAgents.map((a) => {
        const extraAliases: string[] = [];
        if (!a.customName) {
          const preset = findCatCafePreset(presets, a.adapter);
          if (preset) {
            extraAliases.push(
              preset.nickname,
              ...(preset.nicknameZh ? [preset.nicknameZh] : []),
              ...(preset.nicknameEn ? [preset.nicknameEn] : []),
              preset.minimalName,
              preset.adapter,
            );
          }
        }
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? []), ...extraAliases],
          spec: resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]),
          agent: a,
        };
      }),
      {
        id: "__all__",
        handle: "all",
        label: L("全体成员", "All members"),
        aliases: ["全体"],
        spec: null,
        agent: undefined,
      },
    ];
    return filterAndRankMentions(items, effectiveTrigger.query);
  }, [effectiveTrigger, routing.readyAgents, presets, harnesses, agentEfforts, L]);

  const applyInlineMention = useCallback(
    (item: InlineMentionCandidate) => {
      if (!effectiveTrigger) return;
      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        draftRef.current.text,
        effectiveTrigger,
        `@${item.handle}`,
        [item.handle, item.label, ...item.aliases],
      );
      onDraftChange((prev) => ({ ...prev, text: nextText }));
      setSelection({ start: nextCaret, end: nextCaret });
      window.setTimeout(() => {
        const ta = inputRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCaret, nextCaret);
        }
      }, 0);
    },
    [effectiveTrigger, onDraftChange],
  );

  const readyAttachments = useMemo(
    () => draft.attachments.filter((a) => a.status === "ready" && a.server?.id),
    [draft.attachments],
  );
  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const hasContent = draft.text.trim().length > 0 || readyAttachments.length > 0;
  const canSend = !sending && !hasUploading && !hasErrorAttachment && hasContent;

  const handleSend = useCallback(
    async (delivery?: DeliveryMode) => {
      if (sending || hasUploading || hasErrorAttachment) return;
      const ta = inputRef.current;
      const liveText = ta ? ta.value : draftRef.current.text;
      const raw = liveText.trim();
      const attsSnapshot = draftRef.current.attachments.filter(
        (a) => a.status === "ready" && a.server?.id,
      );
      const attIds = attsSnapshot.map((a) => a.server!.id);
      if (!raw && attIds.length === 0) return;

      const nextEpoch = inputEpochRef.current + 1;
      inputEpochRef.current = nextEpoch;
      lastSentGuardRef.current = { raw, guardUntil: Date.now() + 900 };
      composingRef.current = false;
      justEndedComposeRef.current = false;
      if (justEndedTimerRef.current !== null) {
        window.clearTimeout(justEndedTimerRef.current);
        justEndedTimerRef.current = null;
      }

      if (ta) {
        ta.value = "";
        ta.style.height = "24px";
        if (document.activeElement === ta) {
          ta.blur();
          ta.value = "";
        }
      }

      setFocused(false);
      onFocusChange(false);
      setSelection({ start: 0, end: 0 });
      setDismissedTriggerKey(null);
      setFailedRecoverDraft(null);
      setSending(true);
      setInputEpoch(nextEpoch);
      onDraftChange(EMPTY_DRAFT);

      window.requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el && isStalePostSendEcho(el.value, raw, Date.now(), lastSentGuardRef.current.guardUntil)) {
          el.value = "";
          el.style.height = "24px";
          onDraftChange((prev) =>
            isStalePostSendEcho(prev.text, raw, Date.now(), lastSentGuardRef.current.guardUntil)
              ? { ...prev, text: "" }
              : prev,
          );
        }
      });

      try {
        const res = await onSend(raw, attIds, delivery);
        if (res.queued) {
          onToast(L("已排入队列", "Added to queue"));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : L("发送失败", "Failed to send");
        const isUncertainNetwork = isUncertainSendError(msg);
        setFailedRecoverDraft({ text: raw, attachments: attsSnapshot, reason: msg });
        onToast(
          isUncertainNetwork
            ? L(
                "网络波动，如未发出可点上方恢复文字",
                "Network hiccup — tap Restore above if it wasn't delivered",
              )
            : msg,
        );
      } finally {
        setSending(false);
      }
    },
    [sending, hasUploading, hasErrorAttachment, onDraftChange, onFocusChange, onSend, onToast, L],
  );

  const queueAwareBusy = isWorking || routing.activeAgentItems.length > 0 || Boolean(queue?.paused);
  const handleStopClick = () => {
    if (routing.activeAgentItems.length > 1) {
      setActiveSheet("stop");
    } else {
      void onCancel(true);
    }
  };

  return (
    <div className="m-composer-wrap">
      {failedRecoverDraft && (
        <MobileComposerRecoverBar
          reason={failedRecoverDraft.reason}
          onRestore={() => {
            onDraftChange({
              text: failedRecoverDraft.text,
              attachments: failedRecoverDraft.attachments,
            });
            setFailedRecoverDraft(null);
            window.setTimeout(() => inputRef.current?.focus(), 20);
          }}
          onDismiss={() => setFailedRecoverDraft(null)}
        />
      )}

      <MobileComposerQueueDock
        topicId={topicId}
        draftKey={draftKey}
        queue={queue}
        onQueueChange={onQueueChange}
        onDraftChange={onDraftChange}
        onToast={onToast}
      />

      {effectiveTrigger && (
        <MobileComposerInlineMentions
          candidates={inlineMentionCandidates}
          onSelect={applyInlineMention}
        />
      )}

      <div className="m-composer-box">
        <MobileComposerAttachmentStrip
          attachments={draft.attachments}
          uploadingSpinner={<Loader2 size={12} className="spin" />}
          onOpenLightbox={onOpenLightbox}
          onRemove={removeDraftAttachment}
        />

        <textarea
          key={`${draftKey}:${inputEpoch}`}
          ref={inputRef}
          className="m-composer-input"
          rows={1}
          enterKeyHint="send"
          placeholder={
            queueAwareBusy
              ? L("输入随时插话或排队…", "Steer live or add to queue…")
              : L("输入消息，@ 点名，或语音听写…", "Message, @ mention, or dictate…")
          }
          value={draft.text}
          onFocus={() => {
            if (inputEpoch !== inputEpochRef.current) return;
            setFocused(true);
            onFocusChange(true);
          }}
          onBlur={() => {
            if (inputEpoch !== inputEpochRef.current) return;
            setFocused(false);
            onFocusChange(false);
          }}
          onCompositionStart={() => {
            if (inputEpoch !== inputEpochRef.current) return;
            composingRef.current = true;
            justEndedComposeRef.current = false;
            if (justEndedTimerRef.current !== null) {
              window.clearTimeout(justEndedTimerRef.current);
              justEndedTimerRef.current = null;
            }
          }}
          onCompositionEnd={(e) => {
            if (inputEpoch !== inputEpochRef.current) return;
            composingRef.current = false;
            justEndedComposeRef.current = true;
            if (justEndedTimerRef.current !== null) {
              window.clearTimeout(justEndedTimerRef.current);
            }
            justEndedTimerRef.current = window.setTimeout(() => {
              justEndedComposeRef.current = false;
              justEndedTimerRef.current = null;
            }, 60);
            const guard = lastSentGuardRef.current;
            if (isStalePostSendEcho(e.currentTarget.value, guard.raw, Date.now(), guard.guardUntil)) {
              e.currentTarget.value = "";
              onDraftChange((prev) => (prev.text ? { ...prev, text: "" } : prev));
            }
          }}
          onChange={(e) => {
            if (inputEpoch !== inputEpochRef.current) return;
            const val = e.target.value;
            const guard = lastSentGuardRef.current;
            if (isStalePostSendEcho(val, guard.raw, Date.now(), guard.guardUntil)) {
              e.target.value = "";
              onDraftChange((prev) => (prev.text ? { ...prev, text: "" } : prev));
              return;
            }
            setSelection({
              start: e.target.selectionStart ?? val.length,
              end: e.target.selectionEnd ?? val.length,
            });
            onDraftChange((prev) => ({ ...prev, text: val }));
          }}
          onSelect={(e) => {
            if (inputEpoch !== inputEpochRef.current) return;
            const el = e.currentTarget;
            setSelection({ start: el.selectionStart ?? 0, end: el.selectionEnd ?? 0 });
          }}
          onPaste={(e) => {
            if (inputEpoch !== inputEpochRef.current) return;
            handlePaste(e);
          }}
          onKeyDown={(e) => {
            if (inputEpoch !== inputEpochRef.current) return;
            if (isImeComposing(e, composingRef.current, justEndedComposeRef.current)) return;
            if (e.key === "Escape" && effectiveTrigger && triggerKey) {
              e.preventDefault();
              setDismissedTriggerKey(triggerKey);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,application/pdf,text/*,.md,.json,.ts,.tsx,.js,.py,.go,.csv,.log"
          style={{ display: "none" }}
          onChange={handleFileInputChange}
        />

        <MobileComposerToolbar
          hasExplicitMention={routing.hasExplicitMention}
          mentionedAll={routing.mentionedAll}
          stackAgents={routing.stackAgents}
          stackOverflow={routing.stackOverflow}
          routingShortLabel={routing.routingShortLabel}
          onOpenMentionSheet={() => setActiveSheet("mention")}
          primaryEffortDisplay={routing.primaryEffortDisplay}
          onOpenEffortSheet={() => {
            setEffortTabId(routing.primaryEffortAgent?.id ?? "");
            setActiveSheet("effort");
          }}
          onPickFiles={() => fileInputRef.current?.click()}
          queueAwareBusy={queueAwareBusy}
          hasContent={hasContent}
          canSend={canSend}
          busySpinner={<Loader2 size={14} className="spin" />}
          isSendingOrUploading={sending || hasUploading}
          activeAgentCount={routing.activeAgentItems.length}
          endlessMode={endlessMode}
          onStopClick={handleStopClick}
          onSend={(delivery) => void handleSend(delivery)}
        />
      </div>

      <MobileMentionSheet
        open={activeSheet === "mention"}
        onClose={() => setActiveSheet("none")}
        hasExplicitMention={routing.hasExplicitMention}
        mentionedAll={routing.mentionedAll}
        mentionedAgentIds={routing.mentionedAgentIds}
        readyAgents={routing.readyAgents}
        routingTargets={routing.routingSummary.targets}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        onClearAll={routing.clearAllMentions}
        onToggleAll={routing.toggleMentionAll}
        onToggleAgent={routing.toggleMentionAgent}
      />

      <MobileEffortSheet
        open={activeSheet === "effort"}
        onClose={() => setActiveSheet("none")}
        activeEffortAgent={routing.activeEffortAgent}
        effortCapableAgents={routing.effortCapableAgents}
        effortMetaById={routing.effortMetaById}
        agentEfforts={agentEfforts}
        harnesses={harnesses}
        onSelectTab={setEffortTabId}
        onChangeAgentEfforts={onChangeAgentEfforts}
      />

      <MobileStopAgentsSheet
        open={activeSheet === "stop"}
        onClose={() => setActiveSheet("none")}
        activeAgentItems={routing.activeAgentItems}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        endlessMode={endlessMode}
        onCancel={onCancel}
      />
    </div>
  );
}
