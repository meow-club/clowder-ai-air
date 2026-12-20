import { WorkingIndicator } from "./WorkingIndicator";
import {
  ArrowUp,
  FileCode2,
  FileText,
  Film,
  Globe,
  Hash,
  Image as ImageIcon,
  Layers,
  ListPlus,
  Maximize2,
  Music,
  Paperclip,
  Puzzle,
  Square,
  X,
} from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type Attachment,
  type DeliveryMode,
  type DetectedHarness,
  type Message,
  type RoutingDecision,
  type TopicFileSearchHit,
  type TopicQueueSnapshot,
  type Work,
} from "../lib/api";
import {
  EMPTY_DRAFT,
  registerDraftInlineInserter,
  useTopicDraft,
  type DraftAttachment,
  type TopicDraft,
} from "../lib/draftStore";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  sameRoutingDecision,
} from "../lib/routingPreview";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import {
  formatInlineTokensInsertText,
  formatLocalPathInsertText,
  tokenizeComposerHighlights,
  type LocalPathInsertInput,
} from "../lib/composerHighlight";
import { extractPastedLoopLinks } from "../lib/loopLink";
import {
  extractPastedTopicLinks,
  extractReferencedTopicIdsFromText,
} from "../lib/topicLink";
import { formatWorkToken, pickRecentWorks } from "../lib/works";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
  type CompletionKind,
} from "../lib/composerCompletion";
import { isImeComposing } from "../lib/ime";
import { findCatCafePreset, getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "./AgentAvatar";
import { useTopicLinkContext } from "./TopicLinkContext";
import { RichComposerInput, type RichComposerHandle } from "./RichComposerInput";
import { ReturnKeyIcon } from "./ReturnKeyIcon";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import type { LightboxOpenRequest } from "../lib/topicImages";
import { MemberMentionPicker } from "./MemberMentionPicker";
import { QueueDockPanel } from "./QueueDockPanel";
import { TopicEffortPicker } from "./TopicEffortPicker";
import { PluginViewFrame, usePluginSlots } from "./PluginViewFrame";
import "./Composer.css";

export const CLOWDER_FILE_REF_MIME = "application/x-clowder-file-ref";

const MAX_ATTACHMENTS_PER_MSG = 16;
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const LONG_PASTE_LINE_THRESHOLD = 150;
const LONG_PASTE_CHAR_THRESHOLD = 8000;

export { EMPTY_DRAFT, type DraftAttachment, type TopicDraft };

export interface ComposerHandle {
  addFiles: (files: File[]) => void;
  insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) => void;
  insertInlineTokens: (tokens: readonly string[]) => void;
  focus: () => void;
}

export function extractDroppedFiles(dt: DataTransfer): { files: File[]; skippedDirs: number } {
  const files: File[] = [];
  let skippedDirs = 0;

  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind !== "file") continue;
      const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        skippedDirs++;
        continue;
      }
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    return { files, skippedDirs };
  }

  for (let i = 0; i < dt.files.length; i++) {
    const f = dt.files[i];
    if (f) files.push(f);
  }
  return { files, skippedDirs };
}

function formatSizeShort(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function makeLocalId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizePastedFile(file: File): File {
  const rawName = (file.name || "").trim();
  const isGenericImage =
    file.type.startsWith("image/") &&
    (!rawName || rawName === "image.png" || rawName === "image.jpg" || rawName === "image.jpeg" || rawName === "blob");
  if (!isGenericImage) return file;

  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const ext =
    file.type === "image/jpeg"
      ? ".jpg"
      : file.type === "image/webp"
        ? ".webp"
        : file.type === "image/gif"
          ? ".gif"
          : ".png";
  return new File([file], `screenshot-${stamp}${ext}`, {
    type: file.type || "image/png",
    lastModified: file.lastModified || Date.now(),
  });
}

function getModeTags(L: <T>(zh: T, en: T) => T) {
  return [
    { tag: "critique", label: L("尖锐审校", "Sharp critique"), sub: L("直指漏洞与反例", "Spot flaws and counterexamples") },
    { tag: "ideate", label: L("并行发散", "Parallel ideate"), sub: L("多成员同时出思路", "Multiple members brainstorm in parallel") },
    { tag: "execute", label: L("串行执行", "Serial execute"), sub: L("按顺序逐步推进", "Step through sequentially") },
  ];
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

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const queueModifierLabel = isMacPlatform ? "⌘" : "Ctrl";
const queueShortcutLabel = isMacPlatform ? "⌘↵" : "Ctrl+↵";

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
  const [activeIdx, setActiveIdx] = useState(0);
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [isFocused, setIsFocused] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [fileHits, setFileHits] = useState<TopicFileSearchHit[]>([]);
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [remoteRoutingPreview, setRemoteRoutingPreview] = useState<{
    topicId: string;
    draftText: string;
    refreshKey: string;
    decision: RoutingDecision;
  } | null>(null);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const stopMenuRef = useRef<HTMLDivElement>(null);
  const pluginSlots = usePluginSlots("composer_toolbar");
  const [pluginOpen, setPluginOpen] = useState<{ key: string; scope: string } | null>(null);
  const openPluginKey = pluginOpen?.scope === `${draftKey}\0${topicId ?? ""}` ? pluginOpen.key : null;
  const pluginWrapRef = useRef<HTMLDivElement>(null);
  const pluginBtnRef = useRef<HTMLButtonElement | null>(null);
  const closePlugin = useCallback((focus: boolean) => { setPluginOpen(null); if (focus) requestAnimationFrame(() => pluginBtnRef.current?.focus()); }, []);
  useEffect(() => setPluginOpen(null), [draftKey, topicId]);
  useEffect(() => { if (openPluginKey && !pluginSlots.some((slot) => slot.key === openPluginKey)) setPluginOpen(null); }, [openPluginKey, pluginSlots]);
  useEffect(() => {
    if (!openPluginKey) return;
    pluginWrapRef.current?.querySelector<HTMLButtonElement>(".plugin-popover-close")?.focus();
    const onDown = (event: MouseEvent) => { if (!pluginWrapRef.current?.contains(event.target as Node)) closePlugin(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); closePlugin(true); } };
    document.addEventListener("mousedown", onDown); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [closePlugin, openPluginKey]);

  const activeAgentItems = useMemo<Agent[]>(() => {
    const byId = new Map(agents.map((a) => [a.id, a]));
    const seen = new Set<string>();
    const list: Agent[] = [];
    for (const rawId of activeAgents) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const found = byId.get(id);
      if (found) {
        list.push(found);
      } else {
        list.push({
          id,
          displayName: id,
          name: id,
          avatar: "",
          color: "#2383e2",
          adapter: "claude",
          model: "",
          reasoningEffort: "",
          aliases: [],
          available: true,
          createdAt: "",
          updatedAt: "",
        });
      }
    }
    return list;
  }, [activeAgents, agents]);

  useEffect(() => {
    if (activeAgentItems.length <= 1 && stopMenuOpen) {
      setStopMenuOpen(false);
    }
  }, [activeAgentItems.length, stopMenuOpen]);

  useEffect(() => {
    if (!stopMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (stopMenuRef.current && !stopMenuRef.current.contains(e.target as Node)) {
        setStopMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setStopMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [stopMenuOpen]);

  const handleRecallDraft = useCallback(
    (recalled: { content: string; attachments?: Attachment[] }) => {
      const restoredAtts: DraftAttachment[] = (recalled.attachments ?? []).map((att) => ({
        localId: makeLocalId(),
        name: att.name,
        size: att.size,
        mimeType: att.mimeType,
        isImage: Boolean(att.isImage),
        isText: Boolean(att.isText),
        lines: att.lines,
        status: "ready",
        previewUrl: att.isImage ? att.url : undefined,
        server: att,
      }));
      onDraftChange((prev) => ({
        text: prev.text ? `${prev.text}\n${recalled.content}` : recalled.content,
        attachments: [...prev.attachments, ...restoredAtts],
      }));
      window.setTimeout(() => editorRef.current?.focus(), 0);
    },
    [onDraftChange],
  );

  const previewSeqRef = useRef(0);
  const lastPreviewTopicRef = useRef<string | undefined>(undefined);
  const lastPreviewRefreshKeyRef = useRef<string>("");

  const editorRef = useRef<RichComposerHandle>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteCounterRef = useRef(0);
  const pickingFilesRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;

  const composingRef = useRef(false);
  const justEndedCompositionRef = useRef(false);
  const pendingCaretRef = useRef<{ expectedText: string; caret: number } | null>(null);
  const pendingComposeCommitRef = useRef<{
    kind: CompletionKind;
    triggerStart: number;
    needsLeadingSpace: boolean;
    replacement: string;
    matchStrings: string[];
  } | null>(null);
  const pendingComposeTimerRef = useRef<number | null>(null);

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  useEffect(() => {
    if (variant !== "chat" || !topicId) {
      lastPreviewTopicRef.current = undefined;
      setRemoteRoutingPreview(null);
      return;
    }
    const topicChanged = lastPreviewTopicRef.current !== topicId;
    const keyChanged = lastPreviewRefreshKeyRef.current !== routingRefreshKey;
    lastPreviewTopicRef.current = topicId;
    lastPreviewRefreshKeyRef.current = routingRefreshKey;

    const seq = ++previewSeqRef.current;
    const draftSnapshot = draft.text;
    const refreshSnapshot = routingRefreshKey;
    const delayMs = topicChanged || keyChanged || draftSnapshot.trim() === "" ? 0 : 150;
    const timer = window.setTimeout(() => {
      void api
        .previewRouting(topicId, draftSnapshot)
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          setCached(
            `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
            { draftText: draftSnapshot, leadAgentId, decision: res },
            { bucketPrefix: VIEW_CACHE_KEYS.topicRoutingPreviewPrefix, maxBucketEntries: 24 },
          );
          setRemoteRoutingPreview((prev) => {
            if (
              prev &&
              prev.topicId === topicId &&
              prev.draftText === draftSnapshot &&
              prev.refreshKey === refreshSnapshot &&
              sameRoutingDecision(prev.decision, res)
            ) {
              return prev;
            }
            return {
              topicId,
              draftText: draftSnapshot,
              refreshKey: refreshSnapshot,
              decision: res,
            };
          });
        })
        .catch(() => {
          // Keep last preview silently on transient error.
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [variant, topicId, draft.text, leadAgentId, routingRefreshKey]);

  const draftRoutingPreview = useMemo(
    () =>
      variant === "draft"
        ? computeDraftRoutingPreview(draft.text, availAgents, leadAgentId, presets)
        : null,
    [variant, draft.text, availAgents, leadAgentId, presets],
  );
  const localTopicRoutingPreview = useMemo(
    () =>
      variant === "chat"
        ? computeTopicRoutingPreview({
            text: draft.text,
            agents: availAgents,
            leadAgentId,
            preferredAgentIds,
            participantAgentIds,
            messages,
            activeAgents,
            presets,
          })
        : null,
    [
      variant,
      draft.text,
      availAgents,
      leadAgentId,
      preferredAgentIds,
      participantAgentIds,
      messages,
      activeAgents,
      presets,
    ],
  );
  const cachedTopicRoutingPreview =
    variant === "chat" && topicId
      ? getCached<{ draftText: string; leadAgentId: string; decision: RoutingDecision }>(
          `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
        )
      : undefined;
  const matchedRemoteRoutingPreview =
    remoteRoutingPreview &&
    remoteRoutingPreview.topicId === topicId &&
    remoteRoutingPreview.draftText === draft.text &&
    remoteRoutingPreview.refreshKey === routingRefreshKey
      ? remoteRoutingPreview.decision
      : null;
  const effectiveRoutingPreview =
    variant === "draft"
      ? draftRoutingPreview
      : matchedRemoteRoutingPreview ??
        (activeAgents.length === 0 &&
        draft.text.trim() === "" &&
        messages.length === 0 &&
        cachedTopicRoutingPreview &&
        cachedTopicRoutingPreview.draftText === draft.text &&
        cachedTopicRoutingPreview.leadAgentId === leadAgentId &&
        cachedTopicRoutingPreview.decision.layer !== "layer1_steer"
          ? cachedTopicRoutingPreview.decision
          : localTopicRoutingPreview);

  useEffect(() => {
    return () => {
      if (pendingComposeTimerRef.current !== null) {
        window.clearTimeout(pendingComposeTimerRef.current);
      }
    };
  }, []);

  // Restore caret synchronously right after React commits a completion replacement.
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const el = editorRef.current;
    if (!el || el.value !== pending.expectedText) return;
    const clamped = Math.max(0, Math.min(pending.caret, el.value.length));
    el.setSelectionRange(clamped, clamped, { focus: true });
    setSelection({ start: clamped, end: clamped });
    setIsFocused(true);
  }, [draft.text]);

  useEffect(() => {
    setSendError("");
  }, [topicId]);

  const setText = useCallback(
    (nextText: string) => {
      setSendError("");
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange],
  );

  const enqueueFiles = useCallback(
    (rawFiles: File[], pastedTextMap?: Map<File, string>) => {
      if (rawFiles.length === 0) return;
      setSendError("");
      onClearNotice?.();

      const existingCount = draftRef.current.attachments.length;
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MSG - existingCount);
      if (room === 0) {
        setSendError(
          L(
            `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MSG} 个文件`,
            `Up to ${MAX_ATTACHMENTS_PER_MSG} files per message`,
          ),
        );
        return;
      }

      const accepted = rawFiles.slice(0, room);
      if (rawFiles.length > room) {
        setSendError(
          L(
            `已截取前 ${room} 个文件（单条消息上限 ${MAX_ATTACHMENTS_PER_MSG} 个）`,
            `Kept first ${room} files (limit ${MAX_ATTACHMENTS_PER_MSG} per message)`,
          ),
        );
      }

      for (const rawFile of accepted) {
        const pastedText = pastedTextMap?.get(rawFile);
        const file = pastedText ? rawFile : normalizePastedFile(rawFile);
        const localId = makeLocalId();
        const isImage = file.type.startsWith("image/");
        const isText = Boolean(pastedText) || file.type.startsWith("text/");
        const lines = pastedText ? pastedText.split(/\r?\n/).length : undefined;

        if (file.size > MAX_ATTACHMENT_BYTES) {
          onDraftChange((prev) => ({
            ...prev,
            attachments: [
              ...prev.attachments,
              {
                localId,
                name: file.name || L("文件", "File"),
                size: file.size,
                mimeType: file.type || "application/octet-stream",
                isImage,
                isText,
                lines,
                status: "error",
                error: L(
                  "超过 32 MB（本地文件请复制后粘贴或点回形针选取路径，无需上传）",
                  "Exceeds 32 MB (for local files, paste their path or use the paperclip button instead of uploading)",
                ),
                pastedText,
              },
            ],
          }));
          continue;
        }

        const localPreviewUrl = isImage ? URL.createObjectURL(file) : undefined;
        onDraftChange((prev) => ({
          ...prev,
          attachments: [
            ...prev.attachments,
            {
              localId,
              name: file.name || L("文件", "File"),
              size: file.size,
              mimeType: file.type || "application/octet-stream",
              isImage,
              isText,
              lines,
              status: "uploading",
              previewUrl: localPreviewUrl,
              pastedText,
            },
          ],
        }));

        void api
          .uploadAttachment(file, topicId)
          .then((serverAtt) => {
            onDraftChange((prev) => ({
              ...prev,
              attachments: prev.attachments.map((item) => {
                if (item.localId !== localId) return item;
                if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
                return {
                  ...item,
                  name: serverAtt.name,
                  size: serverAtt.size,
                  mimeType: serverAtt.mimeType,
                  isImage: Boolean(serverAtt.isImage),
                  isText: Boolean(serverAtt.isText),
                  lines: serverAtt.lines || item.lines,
                  status: "ready",
                  previewUrl: serverAtt.isImage ? serverAtt.url : undefined,
                  server: serverAtt,
                };
              }),
            }));
          })
          .catch((e) => {
            const msg = e instanceof Error ? e.message : String(e);
            onDraftChange((prev) => ({
              ...prev,
              attachments: prev.attachments.map((item) =>
                item.localId === localId ? { ...item, status: "error", error: msg } : item,
              ),
            }));
          });
      }
    },
    [topicId, onDraftChange, onClearNotice],
  );

  const insertFormattedAtRange = useCallback(
    (
      buildInserted: (beforeText: string, afterText: string) => string,
      explicitRange?: { start: number; end: number },
    ) => {
      setSendError("");
      onClearNotice?.();

      const cur = draftRef.current.text;
      let start = cur.length;
      let end = cur.length;
      if (explicitRange) {
        start = Math.max(0, Math.min(explicitRange.start, cur.length));
        end = Math.max(start, Math.min(explicitRange.end, cur.length));
      } else if (editorRef.current) {
        const liveSel = editorRef.current.getSelection();
        if (isFocusedRef.current || liveSel.start > 0 || liveSel.end > 0 || cur.length === 0) {
          start = Math.max(0, Math.min(liveSel.start, cur.length));
          end = Math.max(start, Math.min(liveSel.end, cur.length));
        }
      }

      const inserted = buildInserted(cur.slice(0, start), cur.slice(end));
      if (!inserted) return;

      if (editorRef.current) {
        editorRef.current.insertTextAtSelection(inserted, { start, end });
      } else {
        onDraftChange((prev) => ({
          ...prev,
          text: `${prev.text.slice(0, start)}${inserted}${prev.text.slice(end)}`,
        }));
      }
    },
    [onClearNotice, onDraftChange],
  );

  const insertInlineTokensAtRange = useCallback(
    (tokens: readonly string[], explicitRange?: { start: number; end: number }) => {
      if (tokens.length === 0) return;
      insertFormattedAtRange(
        (before, after) => formatInlineTokensInsertText(tokens, before, after),
        explicitRange,
      );
    },
    [insertFormattedAtRange],
  );

  const insertLocalPathsAtRange = useCallback(
    (
      items: readonly (string | LocalPathInsertInput)[],
      explicitRange?: { start: number; end: number },
    ) => {
      if (items.length === 0) return;
      insertFormattedAtRange(
        (before, after) => formatLocalPathInsertText(items, before, after),
        explicitRange,
      );
    },
    [insertFormattedAtRange],
  );

  useEffect(() => {
    return registerDraftInlineInserter(draftKey, (tokens) => {
      insertInlineTokensAtRange(tokens);
    });
  }, [draftKey, insertInlineTokensAtRange]);

  const handlePickFilesClick = useCallback(() => {
    if (pickingFilesRef.current) return;
    pickingFilesRef.current = true;
    void api
      .pickFiles()
      .then((res) => {
        if (res.paths && res.paths.length > 0) {
          insertLocalPathsAtRange(res.paths);
          return;
        }
        if (res.canceled) return;
        if (res.unsupported) {
          fileInputRef.current?.click();
        }
      })
      .catch(() => {
        fileInputRef.current?.click();
      })
      .finally(() => {
        pickingFilesRef.current = false;
      });
  }, [insertLocalPathsAtRange]);

  useImperativeHandle(
    ref,
    () => ({
      addFiles: (files: File[]) => enqueueFiles(files),
      insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) =>
        insertLocalPathsAtRange(items),
      insertInlineTokens: (tokens: readonly string[]) => insertInlineTokensAtRange(tokens),
      focus: () => editorRef.current?.focus(),
    }),
    [enqueueFiles, insertLocalPathsAtRange, insertInlineTokensAtRange],
  );

  const removeAttachment = useCallback(
    (att: DraftAttachment) => {
      if (att.previewUrl?.startsWith("blob:")) {
        URL.revokeObjectURL(att.previewUrl);
      }
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.filter((x) => x.localId !== att.localId),
      }));
      if (att.server?.id) {
        void api.deleteAttachment(att.server.id, topicId).catch(() => {
          // ignore cleanup failure
        });
      }
    },
    [onDraftChange, topicId],
  );

  const expandPastedAttachment = useCallback(
    (att: DraftAttachment) => {
      if (!att.pastedText) return;
      const textToInsert = att.pastedText;
      onDraftChange((prev) => {
        const sep = prev.text && !prev.text.endsWith("\n") ? "\n" : "";
        return {
          text: `${prev.text}${sep}${textToInsert}`,
          attachments: prev.attachments.filter((x) => x.localId !== att.localId),
        };
      });
      if (att.server?.id) {
        void api.deleteAttachment(att.server.id, topicId).catch(() => {
          // ignore
        });
      }
      editorRef.current?.focus();
    },
    [onDraftChange, topicId],
  );

  const handlePasteFilesOrLongText = (e: React.ClipboardEvent<HTMLDivElement>): boolean => {
    const dt = e.clipboardData;
    if (!dt) return false;

    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i];
        if (f) files.push(f);
      }
    } else if (dt.items && dt.items.length > 0) {
      for (let i = 0; i < dt.items.length; i++) {
        if (dt.items[i].kind === "file") {
          const f = dt.items[i].getAsFile();
          if (f) files.push(f);
        }
      }
    }

    const hasFileItems =
      files.length > 0 ||
      Array.from(dt.items ?? []).some((item) => item.kind === "file") ||
      Array.from(dt.types ?? []).includes("Files");

    const plain = dt.getData("text/plain");

    if (hasFileItems) {
      e.preventDefault();
      const savedSel = editorRef.current?.getSelection();
      const fallbackToFilesOrText = () => {
        if (files.length > 0) {
          enqueueFiles(files);
          return;
        }
        if (plain) {
          const normalized = plain.replace(/\r\n/g, "\n");
          editorRef.current?.insertTextAtSelection(normalized, savedSel);
        }
      };

      void api
        .readClipboardPaths()
        .then((res) => {
          if (res.paths && res.paths.length > 0) {
            insertLocalPathsAtRange(res.paths, savedSel);
            return;
          }
          fallbackToFilesOrText();
        })
        .catch(() => {
          fallbackToFilesOrText();
        });
      return true;
    }

    if (plain) {
      const pastedTopicLinks = extractPastedTopicLinks(plain);
      if (pastedTopicLinks && pastedTopicLinks.length > 0) {
        e.preventDefault();
        const savedSel = editorRef.current?.getSelection();
        insertInlineTokensAtRange(pastedTopicLinks, savedSel);
        return true;
      }
      const pastedLoopLinks = extractPastedLoopLinks(plain);
      if (pastedLoopLinks && pastedLoopLinks.length > 0) {
        e.preventDefault();
        const savedSel = editorRef.current?.getSelection();
        insertInlineTokensAtRange(pastedLoopLinks, savedSel);
        return true;
      }
      const lineCount = plain.split(/\r?\n/).length;
      if (lineCount >= LONG_PASTE_LINE_THRESHOLD || plain.length >= LONG_PASTE_CHAR_THRESHOLD) {
        e.preventDefault();
        pasteCounterRef.current += 1;
        const f = new File([plain], `pasted-${pasteCounterRef.current}.txt`, {
          type: "text/plain",
        });
        const map = new Map<File, string>([[f, plain]]);
        enqueueFiles([f], map);
        return true;
      }
    }
    return false;
  };

  // --- Unified caret-aware @ / # completion ---
  const handleSelectionChange = useCallback((nextSel: { start: number; end: number }) => {
    setSelection((prev) =>
      prev.start === nextSel.start && prev.end === nextSel.end ? prev : nextSel,
    );
  }, []);

  const activeTrigger = useMemo(() => {
    if (!isFocused) return null;
    return detectCompletionTrigger(draft.text, selection.start, selection.end);
  }, [isFocused, draft.text, selection.start, selection.end]);

  const triggerKey = activeTrigger ? `${activeTrigger.kind}:${activeTrigger.start}` : null;
  const effectiveTrigger =
    activeTrigger && triggerKey !== dismissedKey ? activeTrigger : null;

  useEffect(() => {
    if (triggerKey === null || (dismissedKey !== null && dismissedKey !== triggerKey)) {
      setDismissedKey(null);
    }
  }, [triggerKey, dismissedKey]);

  const mentionQuery = effectiveTrigger?.kind === "mention" ? effectiveTrigger.query : null;
  const hashQuery = effectiveTrigger?.kind === "hash" ? effectiveTrigger.query : null;

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const specials =
      variant === "chat"
        ? [
            { id: "__all__", handle: "all", label: L("全体可用成员", "All available members"), sub: L("并行响应", "Parallel reply"), agent: undefined as Agent | undefined },
            { id: "__topic__", handle: "topic", label: L("本话题参与者", "Topic participants"), sub: L("帖内协作", "In-topic collaboration"), agent: undefined as Agent | undefined },
          ]
        : [
            { id: "__all__", handle: "all", label: L("全体可用成员", "All available members"), sub: L("并行响应", "Parallel reply"), agent: undefined as Agent | undefined },
          ];
    const items = [
      ...availAgents.map((a) => {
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
        const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? []), ...extraAliases],
          sub: spec.fullText,
          subModel: spec.shortModelPart,
          subEffort: spec.effortPart,
          subEffortTier: spec.effortTier,
          subEffortOverridden: spec.effortSource === "topic",
          agent: a as Agent | undefined,
        };
      }),
      ...specials.map((s) => ({
        ...s,
        aliases: [] as string[],
        subModel: s.sub,
        subEffort: "",
        subEffortTier: null,
        subEffortOverridden: false,
      })),
    ];
    return filterAndRankMentions(items, mentionQuery);
  }, [mentionQuery, availAgents, variant, presets, harnesses, agentEfforts]);

  useEffect(() => {
    if (hashQuery === null || !topicId || !hasProjects) {
      setFileHits([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFiles(topicId, hashQuery, 14)
        .then((hits) => {
          if (!cancelled) setFileHits(hits);
        })
        .catch(() => {
          if (!cancelled) setFileHits([]);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [hashQuery, topicId, hasProjects]);

  type HashCandidate =
    | { kind: "work"; id: string; work: Work }
    | { kind: "file"; id: string; hit: TopicFileSearchHit }
    | { kind: "tag"; id: string; tag: string; label: string; sub: string };

  const hashCandidates = useMemo<HashCandidate[]>(() => {
    if (hashQuery === null) return [];
    const qLower = hashQuery.trim().toLowerCase();
    const out: HashCandidate[] = [];

    if (works.length > 0) {
      const topicWorks = topicId ? works.filter((w) => w.topicId === topicId) : [];
      const otherWorks = topicId ? works.filter((w) => w.topicId !== topicId) : works;
      const ordered = [
        ...pickRecentWorks(topicWorks, topicWorks.length),
        ...pickRecentWorks(otherWorks, otherWorks.length),
      ];
      const matchedWorks = qLower
        ? ordered
            .filter(
              (w) =>
                w.title.toLowerCase().includes(qLower) ||
                w.slug.toLowerCase().includes(qLower) ||
                (w.latest?.fileName ?? "").toLowerCase().includes(qLower),
            )
            .slice(0, 6)
        : (topicWorks.length > 0 ? pickRecentWorks(topicWorks, 4) : pickRecentWorks(ordered, 3));
      for (const work of matchedWorks) {
        out.push({ kind: "work", id: `w:${work.id}`, work });
      }
    }

    for (const hit of fileHits) {
      out.push({ kind: "file", id: `f:${hit.path}`, hit });
    }
    for (const t of getModeTags(L)) {
      if (!qLower || t.tag.includes(qLower) || t.label.toLowerCase().includes(qLower)) {
        out.push({ kind: "tag", id: `t:${t.tag}`, ...t });
      }
    }
    return out;
  }, [hashQuery, fileHits, works, topicId, L]);

  const activeKind: CompletionKind | null =
    mentionCandidates.length > 0
      ? "mention"
      : hashCandidates.length > 0
        ? "hash"
        : null;
  const activeCount =
    activeKind === "mention"
      ? mentionCandidates.length
      : activeKind === "hash"
        ? hashCandidates.length
        : 0;
  const safeActiveIdx = activeCount > 0 ? Math.min(activeIdx, activeCount - 1) : 0;
  const showUnmatchedMentionHint =
    effectiveTrigger?.kind === "mention" &&
    mentionQuery !== null &&
    mentionQuery.trim().length > 0 &&
    mentionCandidates.length === 0;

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
    const missing = effectiveTopicTitles
      ? ids.filter((id) => !effectiveTopicTitles.has(id))
      : ids;
    if (missing.length > 0) {
      effectiveEnsureTopicTitles(missing);
    }
  }, [draft.text, effectiveTopicTitles, effectiveEnsureTopicTitles]);

  useEffect(() => {
    setActiveIdx(0);
  }, [effectiveTrigger?.kind, effectiveTrigger?.start, effectiveTrigger?.query]);

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop || !activeKind) return;
    const selected = pop.querySelector<HTMLElement>(".mention-item.is-selected");
    selected?.scrollIntoView({ block: "nearest" });
  }, [safeActiveIdx, activeKind]);

  const applyReplacementToText = useCallback(
    (
      liveText: string,
      liveStart: number,
      liveEnd: number,
      opts: {
        kind: CompletionKind;
        triggerStart: number;
        needsLeadingSpace: boolean;
        replacement: string;
        matchStrings: string[];
      },
    ) => {
      let trig = detectCompletionTrigger(liveText, liveStart, liveEnd);
      if (!trig || trig.kind !== opts.kind) {
        const triggerChar = opts.kind === "mention" ? "@" : "#";
        if (
          opts.triggerStart >= 0 &&
          opts.triggerStart < liveText.length &&
          liveText[opts.triggerStart] === triggerChar &&
          liveStart >= opts.triggerStart + 1
        ) {
          trig = {
            kind: opts.kind,
            start: opts.triggerStart,
            end: liveStart,
            query: liveText.slice(opts.triggerStart + 1, liveStart),
            tail: "",
            needsLeadingSpace: opts.needsLeadingSpace,
          };
        }
      }
      if (!trig) return;

      const { text: nextText, caret: nextCaret } = applyCompletionReplacement(
        liveText,
        trig,
        opts.replacement,
        opts.matchStrings,
      );
      pendingCaretRef.current = { expectedText: nextText, caret: nextCaret };
      setSendError("");
      onDraftChange((prev) => ({ ...prev, text: nextText }));
    },
    [onDraftChange],
  );

  const commitCompletion = useCallback(
    (kind: CompletionKind, replacement: string, matchStrings: string[]) => {
      if (!effectiveTrigger || effectiveTrigger.kind !== kind) return;
      const opts = {
        kind,
        triggerStart: effectiveTrigger.start,
        needsLeadingSpace: effectiveTrigger.needsLeadingSpace,
        replacement,
        matchStrings,
      };
      const el = editorRef.current;

      // If the user clicked a suggestion while an IME composition is still active
      // (e.g. typing `@cla` in Chinese IME), force-end composition via blur() first
      // so the IME cannot flush residual `cla` after we replace the text.
      if (composingRef.current && el) {
        pendingComposeCommitRef.current = opts;
        el.blur();
        if (pendingComposeTimerRef.current !== null) {
          window.clearTimeout(pendingComposeTimerRef.current);
        }
        pendingComposeTimerRef.current = window.setTimeout(() => {
          pendingComposeTimerRef.current = null;
          const pending = pendingComposeCommitRef.current;
          if (!pending) return;
          pendingComposeCommitRef.current = null;
          composingRef.current = false;
          const target = editorRef.current;
          if (!target) return;
          const liveSel = target.getSelection();
          applyReplacementToText(target.value, liveSel.start, liveSel.end, pending);
        }, 0);
        return;
      }

      const liveText = el ? el.value : draftRef.current.text;
      const liveSel = el ? el.getSelection() : selection;
      applyReplacementToText(liveText, liveSel.start, liveSel.end, opts);
    },
    [effectiveTrigger, selection.start, selection.end, applyReplacementToText],
  );

  const applyMentionCandidate = useCallback(
    (item: (typeof mentionCandidates)[number]) => {
      commitCompletion("mention", `@${item.handle}`, [item.handle, item.label, ...item.aliases]);
    },
    [commitCompletion],
  );

  const applyHashCandidate = useCallback(
    (cand: HashCandidate) => {
      if (cand.kind === "work") {
        const token = formatWorkToken(cand.work.slug, cand.work.latestVersion);
        if (!token) return;
        commitCompletion("hash", token, [
          cand.work.slug,
          cand.work.title,
          cand.work.latest?.fileName ?? "",
        ]);
      } else if (cand.kind === "file") {
        const parts = cand.hit.relPath.split("/");
        const fileName = parts[parts.length - 1] ?? cand.hit.relPath;
        commitCompletion(
          "hash",
          `\`${cand.hit.projectName}/${cand.hit.relPath}\``,
          [cand.hit.relPath, fileName, `${cand.hit.projectName}/${cand.hit.relPath}`],
        );
      } else {
        commitCompletion("hash", `#${cand.tag}`, [cand.tag, cand.label]);
      }
    },
    [commitCompletion],
  );

  // --- Submit ---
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
      // Clear draft only after server confirms success so failed sends never lose content.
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

  const popClass = "mention-pop";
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
      {showUnmatchedMentionHint && (
        <div ref={popoverRef} className={`${popClass} is-empty-hint`} role="status">
          {L("未匹配到可用成员，将作为普通文本发送", "No matching available member; will be sent as plain text")}
        </div>
      )}

      {activeKind === "mention" && (
        <div ref={popoverRef} className={popClass}>
          {mentionCandidates.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={`mention-item${item.agent ? " is-member" : ""}${idx === safeActiveIdx ? " is-selected" : ""}`}
              title={item.sub || undefined}
              onMouseEnter={() => setActiveIdx(idx)}
              onMouseDown={(e) => {
                e.preventDefault();
                applyMentionCandidate(item);
              }}
            >
              {item.agent ? (
                <>
                  <span className="mention-member-left">
                    <AgentAvatar agent={item.agent} size={AVATAR_SIZE.control} showHarnessCorner />
                    <span className="mention-member-stack">
                      <span className="mention-member-top">
                        <strong className="mention-item-handle">@{item.handle}</strong>
                        {item.label !== item.handle && (
                          <span className="mention-item-label">{item.label}</span>
                        )}
                      </span>
                      {item.subModel && (
                        <span className="mention-member-model">{item.subModel}</span>
                      )}
                    </span>
                  </span>
                  {item.subEffort && (
                    <span
                      className={`runtime-effort-kbd is-compact${item.subEffortOverridden ? " is-overridden" : ""}`}
                      data-effort-tier={item.subEffortTier ?? undefined}
                    >
                      {item.subEffort}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="mention-item-main">
                    <span className="dot" style={{ background: "var(--blue)" }} />
                    <strong className="mention-item-handle">@{item.handle}</strong>
                    {item.label !== item.handle && (
                      <span className="mention-item-label">{item.label}</span>
                    )}
                  </span>
                  {item.sub && (
                    <span className="mention-item-sub" title={item.sub}>
                      <span className="mention-item-sub-model">{item.subModel}</span>
                    </span>
                  )}
                </>
              )}
            </button>
          ))}
        </div>
      )}

      {activeKind === "hash" && (
        <div ref={popoverRef} className={`${popClass} is-wide`}>
          {hashCandidates.map((cand, idx) => {
            if (cand.kind === "work") {
              const WorkIco =
                cand.work.kind === "html"
                  ? Globe
                  : cand.work.kind === "image"
                    ? ImageIcon
                    : cand.work.kind === "doc"
                      ? FileText
                      : cand.work.kind === "media"
                        ? cand.work.latest?.mimeType.startsWith("audio/")
                          ? Music
                          : Film
                        : Layers;
              return (
                <button
                  key={cand.id}
                  type="button"
                  className={`mention-item${idx === safeActiveIdx ? " is-selected" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyHashCandidate(cand);
                  }}
                >
                  <span className="hash-file-left">
                    <WorkIco size={13} style={{ color: "var(--green)", flexShrink: 0 }} />
                    <span className="hash-file-text">
                      <span className="hash-file-name">{cand.work.title}</span>
                      <span className="hash-file-dir">{cand.work.slug}</span>
                    </span>
                  </span>
                  <span className="hash-work-badge">
                    {L(`作品 · v${cand.work.latestVersion}`, `Work · v${cand.work.latestVersion}`)}
                  </span>
                </button>
              );
            }
            if (cand.kind === "file") {
              const parts = cand.hit.relPath.split("/");
              const fileName = parts[parts.length - 1] ?? cand.hit.relPath;
              const dirPart = parts.length > 1 ? parts.slice(0, -1).join("/") : cand.hit.projectName;
              return (
                <button
                  key={cand.id}
                  type="button"
                  className={`mention-item${idx === safeActiveIdx ? " is-selected" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyHashCandidate(cand);
                  }}
                >
                  <span className="hash-file-left">
                    <FileCode2 size={13} style={{ color: "var(--ink-3)", flexShrink: 0 }} />
                    <span className="hash-file-text">
                      <span className="hash-file-name">{fileName}</span>
                      <span className="hash-file-dir">{dirPart}</span>
                    </span>
                  </span>
                  <span className="hash-file-proj">{cand.hit.projectName}</span>
                </button>
              );
            }
            return (
              <button
                key={cand.id}
                type="button"
                className={`mention-item${idx === safeActiveIdx ? " is-selected" : ""}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyHashCandidate(cand);
                }}
              >
                <span className="mention-item-main">
                  <Hash size={13} style={{ color: "var(--blue)", flexShrink: 0 }} />
                  <strong className="mention-item-handle">#{cand.tag}</strong>
                  <span className="mention-item-label">{cand.label}</span>
                </span>
                {cand.sub && (
                  <span className="mention-item-sub is-hash" title={cand.sub}>
                    {cand.sub}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {draft.attachments.length > 0 && (
        <div className="composer-attachments">
          {draft.attachments.map((att) =>
            att.isImage ? (
              <div
                key={att.localId}
                className={`att-thumb${att.status === "error" ? " is-error" : ""}`}
                title={att.error ? `${att.name}：${att.error}` : `${att.name} (${formatSizeShort(att.size)})`}
              >
                {att.previewUrl ? (
                  <button
                    type="button"
                    className="att-thumb-btn"
                    onClick={() => {
                      const imgItems = draft.attachments
                        .filter((a) => a.isImage && a.previewUrl)
                        .map((a) => ({ src: a.previewUrl!, alt: a.name }));
                      const idx = Math.max(
                        0,
                        imgItems.findIndex((it) => it.src === att.previewUrl),
                      );
                      setLightboxImg({
                        src: att.previewUrl!,
                        alt: att.name,
                        items: imgItems,
                        initialIndex: idx,
                      });
                    }}
                  >
                    <img src={att.previewUrl} alt={att.name} />
                  </button>
                ) : (
                  <div className="att-thumb-fallback">IMG</div>
                )}
                {att.status === "uploading" && (
                  <span className="att-thumb-busy">
                    <WorkingIndicator tone="inherit" size={14} />
                  </span>
                )}
                <button
                  type="button"
                  className="att-remove-btn"
                  title={L("移除图片", "Remove image")}
                  onClick={() => removeAttachment(att)}
                >
                  <X size={11} />
                </button>
              </div>
            ) : (
              <div
                key={att.localId}
                className={`att-chip${att.status === "error" ? " is-error" : ""}`}
                title={att.error ? `${att.name}: ${att.error}` : `${att.name} (${formatSizeShort(att.size)})`}
              >
                {att.status === "uploading" ? (
                  <WorkingIndicator tone="inherit" size={13} className="att-chip-ico" />
                ) : (
                  <FileText size={13} className="att-chip-ico" />
                )}
                <span className="att-chip-name">{att.name}</span>
                <span className="att-chip-meta">
                  {att.error
                    ? att.error
                    : att.lines && att.lines > 0
                      ? L(`${att.lines} 行`, `${att.lines} lines`)
                      : formatSizeShort(att.size)}
                </span>
                {att.pastedText && (
                  <button
                    type="button"
                    className="att-chip-act"
                    title={L("展开为正文", "Expand to text")}
                    onClick={() => expandPastedAttachment(att)}
                  >
                    <Maximize2 size={11} />
                  </button>
                )}
                <button
                  type="button"
                  className="att-chip-act"
                  title={L("移除附件", "Remove attachment")}
                  onClick={() => removeAttachment(att)}
                >
                  <X size={11} />
                </button>
              </div>
            ),
          )}
        </div>
      )}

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
        onPasteFilesOrLongText={handlePasteFilesOrLongText}
        onKeyDown={(e) => {
          if (isImeComposing(e, composingRef.current, justEndedCompositionRef.current)) {
            return;
          }
          if (activeKind && activeCount > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIdx((i) => (i + 1) % activeCount);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIdx((i) => (i - 1 + activeCount) % activeCount);
              return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              if (activeKind === "mention") {
                const picked = mentionCandidates[safeActiveIdx];
                if (picked) applyMentionCandidate(picked);
              } else {
                const picked = hashCandidates[safeActiveIdx];
                if (picked) applyHashCandidate(picked);
              }
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              if (triggerKey) setDismissedKey(triggerKey);
              return;
            }
          } else if (showUnmatchedMentionHint && e.key === "Escape") {
            e.preventDefault();
            if (triggerKey) setDismissedKey(triggerKey);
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
          if (picked.length > 0) enqueueFiles(picked);
          e.target.value = "";
        }}
      />

      <div className="composer-bar">
        <div className="composer-left-tools">
          {leftSlot}
          <MemberMentionPicker
            agents={availAgents}
            harnesses={harnesses}
            agentEfforts={agentEfforts}
            draft={draft.text}
            onDraftChange={setText}
            onFocusInput={() => editorRef.current?.focus()}
            placement="up"
            routingPreview={effectiveRoutingPreview}
          />
          {onChangeAgentEfforts && (
            <TopicEffortPicker
              agents={availAgents}
              harnesses={harnesses}
              agentEfforts={agentEfforts ?? {}}
              onChangeAgentEfforts={onChangeAgentEfforts}
              routingPreview={effectiveRoutingPreview}
              onFocusInput={() => editorRef.current?.focus()}
            />
          )}
          <button
            type="button"
            className="composer-tool-btn"
            title={L(
              "引用本地文件或添加图片（支持直接粘贴文件路径、截图或拖拽）",
              "Reference local files or attach images (paste paths, screenshots, or drag & drop)",
            )}
            aria-label={L("引用本地文件或添加图片", "Reference local files or attach images")}
            onClick={handlePickFilesClick}
          >
            <Paperclip size={14} />
          </button>
        </div>

        <div className="composer-right-tools">
          {pluginSlots.length > 0 && (
            <div ref={pluginWrapRef} className="plugin-tool-wrap" style={{ display: "contents" }}>
              {pluginSlots.map((slot) => (
                <button key={slot.key} type="button" className="composer-tool-btn plugin-tool-btn" title={slot.title} aria-label={slot.title} aria-haspopup="dialog" aria-expanded={openPluginKey === slot.key} onClick={(event) => { pluginBtnRef.current = event.currentTarget; setPluginOpen(openPluginKey === slot.key ? null : { key: slot.key, scope: `${draftKey}\0${topicId ?? ""}` }); }}><Puzzle size={14} /></button>
              ))}
              {pluginSlots.map((slot) => openPluginKey === slot.key ? (
                <div key={slot.key} className="plugin-popover" role="dialog" aria-label={slot.title}>
                  <div className="plugin-popover-head"><span>{slot.title}</span><button type="button" className="plugin-popover-close" aria-label={L("关闭", "Close")} title={L("关闭", "Close")} onClick={() => closePlugin(true)}><X size={13} /></button></div>
                  <PluginViewFrame mode="composer_toolbar" pluginId={slot.pluginId} entry={slot.entry} title={slot.title} className="plugin-popover-frame" onInsertText={(text) => editorRef.current?.insertTextAtSelection(text)} onClose={() => closePlugin(false)} />
                </div>
              ) : null)}
            </div>
          )}
          {(() => {
            const hasRunning =
              variant === "chat" &&
              (activeAgentItems.length > 0 || endlessMode) &&
              Boolean(onCancel);
            const showPluginSep =
              pluginSlots.length > 0 && (hasRunning || (queueAwareBusy && canSend));
            const isMultiRunning = activeAgentItems.length > 1;
            const showOnlyStop = hasRunning && !canSend && !sending && !hasUploading;

            const stopSingleTitle = endlessMode
              ? L("停止并关闭无穷模式（保留待发队列）", "Stop and disable Endless mode (keep queue)")
              : activeAgentItems.length === 1
                ? L(
                    `停止 ${activeAgentItems[0].displayName} 当前回合（保留待发队列）`,
                    `Stop ${activeAgentItems[0].displayName}'s current turn (keep queue)`,
                  )
                : L(
                    `停止当前运行回合 (${activeAgentItems.length})，保留待发队列`,
                    `Stop active turns (${activeAgentItems.length}), keep queue`,
                  );
            const stopSingleAria = endlessMode
              ? L("停止并关闭无穷模式", "Stop and disable Endless mode")
              : activeAgentItems.length === 1
                ? L(`停止 ${activeAgentItems[0].displayName}`, `Stop ${activeAgentItems[0].displayName}`)
                : L(`停止 (${activeAgentItems.length})`, `Stop (${activeAgentItems.length})`);

            const renderStopMenu = () =>
              stopMenuOpen ? (
                <div className="composer-stop-menu" role="menu">
                  <div className="composer-stop-menu-title">{L("正在干活 · 点选单停", "Working · pick one to stop")}</div>
                  {activeAgentItems.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      className="composer-stop-item"
                      role="menuitem"
                      onClick={() => {
                        setStopMenuOpen(false);
                        void onCancel?.(true, ag.id);
                      }}
                    >
                      <span className="composer-stop-item-who">
                        <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                        <span className="composer-stop-item-name">{ag.displayName}</span>
                      </span>
                      <span className="composer-stop-item-act">
                        <Square size={8.5} fill="currentColor" strokeWidth={0} />
                        <span>{L("停止", "Stop")}</span>
                      </span>
                    </button>
                  ))}
                  <div className="composer-stop-divider" />
                  <button
                    type="button"
                    className="composer-stop-item is-all"
                    role="menuitem"
                    onClick={() => {
                      setStopMenuOpen(false);
                      void onCancel?.(true);
                    }}
                  >
                    <span className="composer-stop-item-who">
                      <Square size={10} fill="currentColor" strokeWidth={0} />
                      <span className="composer-stop-item-name">
                        {endlessMode
                          ? L("停止全部并关闭无穷模式", "Stop all & disable Endless mode")
                          : L(`全部停止（${activeAgentItems.length} 位）`, `Stop all (${activeAgentItems.length})`)}
                      </span>
                    </span>
                  </button>
                </div>
              ) : null;

            if (showOnlyStop) {
              if (isMultiRunning) {
                return (
                  <>
                    {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
                    <div ref={stopMenuRef} className="composer-stop-anchor">
                      <button
                        type="button"
                        className="composer-stop-count-btn"
                        aria-label={L(`选择要停止的成员 (${activeAgentItems.length})`, `Choose member to stop (${activeAgentItems.length})`)}
                        aria-expanded={stopMenuOpen}
                        title={L("点选单停或全部停止（保留待发队列）", "Stop one or stop all (keep queue)")}
                        onClick={() => setStopMenuOpen((v) => !v)}
                      >
                        <Square size={10} fill="currentColor" strokeWidth={0} />
                        <span>{activeAgentItems.length}</span>
                      </button>
                      {renderStopMenu()}
                    </div>
                  </>
                );
              }
              return (
                <>
                  {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
                  <button
                    type="button"
                    className="composer-stop-icon-btn"
                    onClick={() => void onCancel?.(true)}
                    title={stopSingleTitle}
                    aria-label={stopSingleAria}
                  >
                    <Square size={10.5} fill="currentColor" strokeWidth={0} />
                  </button>
                </>
              );
            }

            return (
              <>
                {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
                {hasRunning &&
                  (isMultiRunning ? (
                    <div ref={stopMenuRef} className="composer-stop-anchor">
                      <button
                        type="button"
                        className="composer-stop-ghost-btn"
                        aria-label={L(`选择要停止的成员 (${activeAgentItems.length})`, `Choose member to stop (${activeAgentItems.length})`)}
                        aria-expanded={stopMenuOpen}
                        title={L("点选单停或全部停止（保留待发队列）", "Stop one or stop all (keep queue)")}
                        onClick={() => setStopMenuOpen((v) => !v)}
                      >
                        <Square size={10} fill="currentColor" strokeWidth={0} />
                        <span className="composer-stop-badge">{activeAgentItems.length}</span>
                      </button>
                      {renderStopMenu()}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="composer-stop-ghost-btn"
                      onClick={() => void onCancel?.(true)}
                      title={stopSingleTitle}
                      aria-label={stopSingleAria}
                    >
                      <Square size={10} fill="currentColor" strokeWidth={0} />
                    </button>
                  ))}
                {queueAwareBusy && canSend && (
                  <button
                    type="button"
                    className="composer-queue-icon-btn"
                    onClick={() => void handleSubmit("queue")}
                    title={L(`排入队列 (${queueShortcutLabel} · 不打断当前回合)`, `Add to queue (${queueShortcutLabel} · don't interrupt)`)}
                    aria-label={L("排入队列", "Add to queue")}
                  >
                    <ListPlus size={15} />
                  </button>
                )}
                <button
                  type="button"
                  className="btn primary btn-icon"
                  disabled={!canSend}
                  onClick={() => void handleSubmit()}
                  title={
                    hasUploading
                      ? L("附件上传中…", "Uploading attachments…")
                      : queueAwareBusy
                        ? L("立刻插入 (↵)", "Steer now (↵)")
                        : sendLabel
                  }
                  aria-label={hasUploading ? L("附件上传中…", "Uploading attachments…") : sendLabel}
                >
                  {sending || hasUploading ? (
                    <WorkingIndicator tone="inherit" size={14} />
                  ) : (
                    <ArrowUp size={15} strokeWidth={2.2} />
                  )}
                </button>
              </>
            );
          })()}
        </div>
      </div>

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
            onRecallDraft={handleRecallDraft}
            onError={setSendError}
          />
        )}
        {inner}
      </div>
    </div>
  );
});
