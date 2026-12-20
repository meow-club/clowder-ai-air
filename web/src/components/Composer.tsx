import { X } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  isAgentReady,
  type Agent,
  type DeliveryMode,
  type DetectedHarness,
  type Message,
  type TopicQueueSnapshot,
  type Work,
} from "../lib/api";
import {
  tokenizeComposerHighlights,
  type LocalPathInsertInput,
} from "../lib/composerHighlight";
import {
  EMPTY_DRAFT,
  useTopicDraft,
  type DraftAttachment,
  type TopicDraft,
} from "../lib/draftStore";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import type { LightboxOpenRequest } from "../lib/topicImages";
import { extractReferencedTopicIdsFromText } from "../lib/topicLink";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { ComposerActionBar } from "./composer/ComposerActionBar";
import { ComposerAttachmentsStrip } from "./composer/ComposerAttachmentsStrip";
import { ComposerCompletionPopover } from "./composer/ComposerCompletionPopover";
import {
  CLOWDER_FILE_REF_MIME,
  extractDroppedFiles,
  queueModifierLabel,
  queueShortcutLabel,
} from "./composer/composerUtils";
import { useComposerAttachments } from "./composer/useComposerAttachments";
import { useComposerCompletion } from "./composer/useComposerCompletion";
import { useComposerRoutingPreview } from "./composer/useComposerRoutingPreview";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { QueueDockPanel } from "./QueueDockPanel";
import { ReturnKeyIcon } from "./ReturnKeyIcon";
import { RichComposerInput, type RichComposerHandle } from "./RichComposerInput";
import { useTopicLinkContext } from "./TopicLinkContext";
import "./Composer.css";

export {
  CLOWDER_FILE_REF_MIME,
  EMPTY_DRAFT,
  extractDroppedFiles,
  type DraftAttachment,
  type TopicDraft,
};

export interface ComposerHandle {
  addFiles: (files: File[]) => void;
  insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) => void;
  insertInlineTokens: (tokens: readonly string[]) => void;
  focus: () => void;
}

interface ComposerProps {
  variant?: "chat" | "draft";
  draftKey: string;
  topicId?: string;
  leadAgentId?: string;
  preferredAgentIds?: readonly string[];
  participantAgentIds?: readonly string[];
  messages?: readonly Message[];
  routingRefreshKey?: string;
  hasProjects?: boolean;
  agents: Agent[];
  works?: readonly Work[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  onChangeAgentEfforts?: (next: Record<string, string>) => void | Promise<void>;
  activeAgents?: string[];
  endlessMode?: boolean;
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  onSend: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  onCancel?: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  leftSlot?: ReactNode;
  autoFocus?: boolean;
  notice?: string;
  onClearNotice?: () => void;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  {
    variant = "chat",
    draftKey,
    topicId,
    leadAgentId = "",
    preferredAgentIds = [],
    participantAgentIds = [],
    messages = [],
    routingRefreshKey = "",
    hasProjects = false,
    agents,
    works = [],
    topicTitles,
    onEnsureTopicTitles,
    harnesses = [],
    agentEfforts,
    onChangeAgentEfforts,
    activeAgents = [],
    endlessMode = false,
    queue = null,
    onQueueChange,
    onSend,
    onCancel,
    leftSlot,
    autoFocus = false,
    notice,
    onClearNotice,
  },
  ref,
) {
  const [draft, onDraftChange] = useTopicDraft(draftKey);
  const { uiStyle, presets } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const topicLinkCtx = useTopicLinkContext();
  const effectiveTopicTitles = topicTitles ?? topicLinkCtx.topicTitles;
  const effectiveEnsureTopicTitles = onEnsureTopicTitles ?? topicLinkCtx.onEnsureTopicTitles;
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [isFocused, setIsFocused] = useState(false);
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);

  const editorRef = useRef<RichComposerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const composingRef = useRef(false);
  const justEndedCompositionRef = useRef(false);

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const { activeAgentItems, effectiveRoutingPreview } = useComposerRoutingPreview({
    variant,
    topicId,
    draftText: draft.text,
    leadAgentId,
    preferredAgentIds,
    participantAgentIds,
    messages,
    routingRefreshKey,
    agents,
    availAgents,
    activeAgents,
  });

  useEffect(() => {
    setSendError("");
  }, [topicId]);

  const clearSendError = useCallback(() => setSendError(""), []);

  const setText = useCallback(
    (nextText: string) => {
      setSendError("");
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange],
  );

  const handleSelectionChange = useCallback((nextSel: { start: number; end: number }) => {
    setSelection((prev) =>
      prev.start === nextSel.start && prev.end === nextSel.end ? prev : nextSel,
    );
  }, []);

  const attachments = useComposerAttachments({
    draftKey,
    topicId,
    draftRef,
    isFocusedRef,
    editorRef,
    fileInputRef,
    onDraftChange,
    onSetSendError: setSendError,
    onClearNotice,
  });

  const completion = useComposerCompletion({
    variant,
    topicId,
    hasProjects,
    draftText: draft.text,
    draftRef,
    selection,
    setSelection,
    isFocused,
    setIsFocused,
    availAgents,
    harnesses,
    agentEfforts,
    works,
    editorRef,
    composingRef,
    onDraftChange,
    onClearSendError: clearSendError,
  });

  useImperativeHandle(
    ref,
    () => ({
      addFiles: (files: File[]) => attachments.enqueueFiles(files),
      insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) =>
        attachments.insertLocalPathsAtRange(items),
      insertInlineTokens: (tokens: readonly string[]) =>
        attachments.insertInlineTokensAtRange(tokens),
      focus: () => editorRef.current?.focus(),
    }),
    [attachments],
  );

  const highlightSegments = useMemo(
    () =>
      tokenizeComposerHighlights(
        draft.text,
        availAgents,
        presets,
        undefined,
        works,
        effectiveTopicTitles,
        topicLinkCtx.loopTitles,
      ),
    [draft.text, availAgents, presets, works, effectiveTopicTitles, topicLinkCtx.loopTitles],
  );

  useEffect(() => {
    if (!effectiveEnsureTopicTitles || !draft.text) return;
    const ids = extractReferencedTopicIdsFromText(draft.text);
    if (ids.length === 0) return;
    const missing = effectiveTopicTitles ? ids.filter((id) => !effectiveTopicTitles.has(id)) : ids;
    if (missing.length > 0) {
      effectiveEnsureTopicTitles(missing);
    }
  }, [draft.text, effectiveTopicTitles, effectiveEnsureTopicTitles]);

  const readyAttachments = useMemo(
    () => draft.attachments.filter((a) => a.status === "ready" && a.server?.id),
    [draft.attachments],
  );
  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const canSend =
    !sending &&
    !hasUploading &&
    !hasErrorAttachment &&
    (draft.text.trim().length > 0 || readyAttachments.length > 0);
  const queueAwareBusy = variant === "chat" && (activeAgents.length > 0 || Boolean(queue?.paused));

  const handleSubmit = async (explicitDelivery?: DeliveryMode) => {
    if (!canSend) return;
    const trimmed = draft.text.trim();
    const attIds = readyAttachments.map((a) => a.server!.id);
    const delivery: DeliveryMode | undefined = explicitDelivery ?? "auto";
    setSending(true);
    setSendError("");
    try {
      await onSend(trimmed, attIds, delivery);
      onDraftChange({ text: "", attachments: [] });
    } catch (e) {
      setSendError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const sendLabel =
    variant === "draft"
      ? sending
        ? L("创建中…", "Creating…")
        : L("发送", "Send")
      : queueAwareBusy
        ? L("立刻插入", "Steer now")
        : L("发送", "Send");

  const placeholder =
    variant === "draft"
      ? styleCopy.composerDraftPlaceholder
      : queueAwareBusy
        ? L(
            `回车立刻插入，${queueShortcutLabel} 排入队列…`,
            `Enter to steer now, ${queueShortcutLabel} to queue…`,
          )
        : hasProjects
          ? styleCopy.composerProjectPlaceholder
          : styleCopy.composerDefaultPlaceholder;

  const placeholderContent =
    variant !== "draft" && queueAwareBusy ? (
      <>
        <kbd className="composer-placeholder-kbd">
          <ReturnKeyIcon size={11.5} />
        </kbd>
        <span>{L("立刻插入，", "Steer now, ")}</span>
        <kbd className="composer-placeholder-kbd">
          <span>{queueModifierLabel}</span>
          <ReturnKeyIcon size={11.5} />
        </kbd>
        <span>{L("排入队列…", "to queue…")}</span>
      </>
    ) : undefined;

  const hasExplicitMentionToken = highlightSegments.some(
    (seg) => seg.kind === "mention" || seg.kind === "group",
  );
  const isSteerable =
    variant === "chat" &&
    (Boolean(effectiveRoutingPreview?.steeredAgentIds?.length) ||
      (activeAgents.length > 0 && !hasExplicitMentionToken && !effectiveRoutingPreview?.explicit));
  const isMultiTarget = Boolean(
    effectiveRoutingPreview?.explicit &&
      (effectiveRoutingPreview?.targetAgentIds?.length ?? 0) >= 2,
  );
  const boxClassName = [
    "composer-box",
    isSteerable ? "is-steerable" : "",
    !isSteerable && isMultiTarget ? "is-multi-target" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const inner = (
    <div className={boxClassName}>
      <ComposerCompletionPopover
        popoverRef={completion.popoverRef}
        showUnmatchedMentionHint={completion.showUnmatchedMentionHint}
        activeKind={completion.activeKind}
        safeActiveIdx={completion.safeActiveIdx}
        mentionCandidates={completion.mentionCandidates}
        hashCandidates={completion.hashCandidates}
        onHoverIdx={completion.setActiveIdx}
        onSelectMention={completion.applyMentionCandidate}
        onSelectHash={completion.applyHashCandidate}
      />

      <ComposerAttachmentsStrip
        attachments={draft.attachments}
        onOpenLightbox={setLightboxImg}
        onRemove={attachments.removeAttachment}
        onExpandPasted={attachments.expandPastedAttachment}
      />

      <RichComposerInput
        ref={editorRef}
        autoFocus={autoFocus}
        className="composer-editor"
        value={draft.text}
        placeholder={placeholder}
        placeholderContent={placeholderContent}
        agents={availAgents}
        presets={presets}
        works={works}
        topicTitles={effectiveTopicTitles}
        loopTitles={topicLinkCtx.loopTitles}
        onChange={setText}
        onSelectionChange={handleSelectionChange}
        onFocusChange={setIsFocused}
        onCompositionStateChange={(composing, justEnded) => {
          composingRef.current = composing;
          justEndedCompositionRef.current = justEnded;
        }}
        onPasteFilesOrLongText={attachments.handlePasteFilesOrLongText}
        onKeyDown={(e) => {
          if (isImeComposing(e, composingRef.current, justEndedCompositionRef.current)) {
            return;
          }
          if (completion.activeKind && completion.activeCount > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              completion.setActiveIdx((i) => (i + 1) % completion.activeCount);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              completion.setActiveIdx((i) => (i - 1 + completion.activeCount) % completion.activeCount);
              return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              if (completion.activeKind === "mention") {
                const picked = completion.mentionCandidates[completion.safeActiveIdx];
                if (picked) completion.applyMentionCandidate(picked);
              } else {
                const picked = completion.hashCandidates[completion.safeActiveIdx];
                if (picked) completion.applyHashCandidate(picked);
              }
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              if (completion.triggerKey) completion.setDismissedKey(completion.triggerKey);
              return;
            }
          } else if (completion.showUnmatchedMentionHint && e.key === "Escape") {
            e.preventDefault();
            if (completion.triggerKey) completion.setDismissedKey(completion.triggerKey);
            return;
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && queueAwareBusy) {
            e.preventDefault();
            void handleSubmit("queue");
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />

      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          if (picked.length > 0) attachments.enqueueFiles(picked);
          e.target.value = "";
        }}
      />

      <ComposerActionBar
        variant={variant}
        draftKey={draftKey}
        topicId={topicId}
        leftSlot={leftSlot}
        availAgents={availAgents}
        harnesses={harnesses}
        agentEfforts={agentEfforts}
        onChangeAgentEfforts={onChangeAgentEfforts}
        draftText={draft.text}
        onDraftTextChange={setText}
        effectiveRoutingPreview={effectiveRoutingPreview}
        activeAgentItems={activeAgentItems}
        endlessMode={endlessMode}
        queueAwareBusy={queueAwareBusy}
        canSend={canSend}
        sending={sending}
        hasUploading={hasUploading}
        sendLabel={sendLabel}
        onFocusInput={() => editorRef.current?.focus()}
        onInsertText={(text) => editorRef.current?.insertTextAtSelection(text)}
        onPickFilesClick={attachments.handlePickFilesClick}
        onCancel={onCancel}
        onSubmit={(delivery) => void handleSubmit(delivery)}
      />

      {(sendError || notice) && (
        <div className="composer-feedback">
          <span>{sendError || notice}</span>
          <button
            type="button"
            className="composer-feedback-close"
            onClick={() => {
              setSendError("");
              onClearNotice?.();
            }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {lightboxImg && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          items={lightboxImg.items}
          initialIndex={lightboxImg.initialIndex}
          onClose={() => setLightboxImg(null)}
        />
      )}
    </div>
  );

  if (variant === "draft") {
    return inner;
  }
  return (
    <div className="composer-wrap">
      <div className="composer-stack">
        {topicId && onQueueChange && (
          <QueueDockPanel
            topicId={topicId}
            queue={queue}
            agents={agents}
            activeAgents={activeAgents}
            onQueueChange={onQueueChange}
            onRecallDraft={attachments.handleRecallDraft}
            onError={setSendError}
          />
        )}
        {inner}
      </div>
    </div>
  );
});
