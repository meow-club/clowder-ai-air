import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Infinity as InfinityIcon,
  ListPlus,
  Loader2,
  Paperclip,
  Pause,
  Play,
  RotateCcw,
  Square,
  Undo2,
  Users,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
} from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type Attachment,
  type CatCafePreset,
  type DeliveryMode,
  type DetectedHarness,
  type QueueEntry,
  type RoutingDecision,
  type TopicQueueSnapshot,
} from "../lib/api";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
} from "../lib/composerCompletion";
import {
  EMPTY_DRAFT,
  useTopicDraft,
  type DraftAttachment,
} from "../lib/draftStore";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import { isStalePostSendEcho, isUncertainSendError } from "../lib/mobileSheet";
import {
  computeDraftRoutingPreview,
  summarizeRoutingPreview,
} from "../lib/routingPreview";
import {
  computeNextAgentEfforts,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveEffortTier,
} from "../lib/topicEffort";
import { findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
} from "./AgentAvatar";
import { MobileBottomSheet } from "./MobileBottomSheet";
import type { LightboxOpenRequest } from "../lib/topicImages";
import { RelayImage } from "./RelayImage";
import "./MobileComposer.css";

const MAX_ATTACHMENTS_PER_MSG = 16;
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

function makeLocalId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripNonMentionSegments(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
}

function mentionRegex(token: string, global = false): RegExp {
  const escaped = escapeRegExp(token.trim().replace(/^@+/, ""));
  return new RegExp(
    `(?<![\\p{L}\\p{N}_.])@${escaped}(?![\\p{L}\\p{N}_-])`,
    global ? "giu" : "iu",
  );
}

function agentTokens(agent: Agent, presets: CatCafePreset[]): string[] {
  const raw = [agent.name, agent.displayName, ...(agent.aliases ?? [])];
  if (!agent.customName) {
    const preset = findCatCafePreset(presets, agent.adapter);
    if (preset) {
      raw.push(
        preset.nickname,
        preset.nicknameZh ?? "",
        preset.nicknameEn ?? "",
        preset.minimalName,
        preset.adapter,
      );
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.trim().replace(/^@+/, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function hasTokenMention(draft: string, token: string): boolean {
  if (!token.trim()) return false;
  return mentionRegex(token).test(stripNonMentionSegments(draft));
}

function isAgentMentioned(draft: string, agent: Agent, presets: CatCafePreset[]): boolean {
  const cleaned = stripNonMentionSegments(draft);
  return agentTokens(agent, presets).some((tok) => mentionRegex(tok).test(cleaned));
}

function removeTokensFromDraft(draft: string, tokens: string[]): string {
  let next = draft;
  for (const tok of tokens) {
    if (!tok.trim()) continue;
    next = next.replace(mentionRegex(tok, true), "");
  }
  return next.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+/, "");
}

function insertHandleIntoDraft(draft: string, handle: string): string {
  const cleanHandle = handle.trim().replace(/^@+/, "");
  if (!cleanHandle) return draft;
  if (!draft.trim()) return `@${cleanHandle} `;
  const leading = draft.match(/^((?:@[^\s]+\s*)+)([\s\S]*)$/);
  if (leading) {
    const prefix = leading[1].trimEnd();
    const rest = leading[2].replace(/^[ \t]+/, "");
    return rest ? `${prefix} @${cleanHandle} ${rest}` : `${prefix} @${cleanHandle} `;
  }
  return `@${cleanHandle} ${draft.replace(/^[ \t]+/, "")}`;
}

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
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [queueBusy, setQueueBusy] = useState(false);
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

  // Apply external fill requests (e.g. from visual HTML cards or "reuse user message")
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

  // Clear recover banner and stale IME state when switching topics/hosts
  useEffect(() => {
    composingRef.current = false;
    justEndedComposeRef.current = false;
    lastSentGuardRef.current = { raw: "", guardUntil: 0 };
    setFailedRecoverDraft(null);
    setQueueExpanded(false);
    setActiveSheet("none");
  }, [topicId, draftKey]);

  useEffect(() => {
    return () => {
      if (justEndedTimerRef.current !== null) {
        window.clearTimeout(justEndedTimerRef.current);
      }
    };
  }, []);

  // Auto-resize textarea smoothly
  useEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(132, Math.max(24, ta.scrollHeight))}px`;
  }, [draft.text, topicId, inputEpoch]);

  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const activeAgentItems = useMemo<Agent[]>(() => {
    const byId = new Map(agents.map((a) => [a.id, a]));
    const seen = new Set<string>();
    const out: Agent[] = [];
    for (const rawId of activeAgents) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const found = byId.get(id);
      if (found) out.push(found);
    }
    return out;
  }, [activeAgents, agents]);

  const draftRouting = useMemo<RoutingDecision>(
    () =>
      computeDraftRoutingPreview(
        draft.text,
        readyAgents,
        leadAgentId || fallbackAgentId,
        presets,
      ),
    [draft.text, readyAgents, leadAgentId, fallbackAgentId, presets],
  );

  const routingSummary = useMemo(
    () => summarizeRoutingPreview(draftRouting, readyAgents),
    [draftRouting, readyAgents],
  );

  const mentionedAll = useMemo(
    () => hasTokenMention(draft.text, "all") || hasTokenMention(draft.text, "全体"),
    [draft.text],
  );
  const explicitMentionedAgents = useMemo(
    () => readyAgents.filter((a) => isAgentMentioned(draft.text, a, presets)),
    [readyAgents, draft.text, presets],
  );
  const hasExplicitMention = mentionedAll || explicitMentionedAgents.length > 0;

  const displayTargetAgents = useMemo(() => {
    if (mentionedAll) return readyAgents;
    if (explicitMentionedAgents.length > 0) return explicitMentionedAgents;
    if (isWorking && activeAgentItems.length > 0) return activeAgentItems;
    if (routingSummary.targets.length > 0) return routingSummary.targets;
    return readyAgents.slice(0, 1);
  }, [mentionedAll, explicitMentionedAgents, isWorking, activeAgentItems, routingSummary.targets, readyAgents]);

  // Effort meta for target agents
  const effortMetaById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveAgentEffortMeta>>();
    for (const a of readyAgents) {
      map.set(a.id, resolveAgentEffortMeta(a, harnesses));
    }
    return map;
  }, [readyAgents, harnesses]);

  const effortCapableAgents = useMemo(() => {
    const ordered: Agent[] = [];
    const seen = new Set<string>();
    const addIfEligible = (a: Agent) => {
      if (seen.has(a.id)) return;
      const meta = effortMetaById.get(a.id);
      const hasOverride = Boolean((agentEfforts[a.id] ?? "").trim());
      if ((meta?.efforts.length ?? 0) > 0 || hasOverride) {
        seen.add(a.id);
        ordered.push(a);
      }
    };
    for (const a of displayTargetAgents) addIfEligible(a);
    for (const a of readyAgents) addIfEligible(a);
    return ordered;
  }, [displayTargetAgents, readyAgents, effortMetaById, agentEfforts]);

  const primaryEffortAgent = effortCapableAgents[0] ?? null;
  const primaryEffortDisplay = useMemo(() => {
    if (!primaryEffortAgent) return null;
    const ov = (agentEfforts[primaryEffortAgent.id] ?? "").trim();
    const global = (primaryEffortAgent.reasoningEffort ?? "").trim();
    const meta = effortMetaById.get(primaryEffortAgent.id) ?? { efforts: [], defaultEffort: "" };
    const effective = ov || global || meta.defaultEffort;
    const tier = resolveEffortTier(effective, meta.efforts);
    const label = ov
      ? formatEffortShort(ov)
      : global
        ? formatEffortShort(global)
        : effective
          ? formatEffortShort(effective)
          : L("默认", "Default");
    return {
      label,
      overridden: Boolean(ov),
      tier,
      isPersistent: effective === "persistent",
    };
  }, [primaryEffortAgent, agentEfforts, effortMetaById, L]);

  const activeEffortAgent = useMemo(() => {
    if (effortCapableAgents.length === 0) return null;
    return effortCapableAgents.find((a) => a.id === effortTabId) ?? effortCapableAgents[0];
  }, [effortCapableAgents, effortTabId]);

  // Caret-aware inline @ mention completion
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

  const inlineMentionCandidates = useMemo(() => {
    if (!effectiveTrigger) return [];
    const items = [
      ...readyAgents.map((a) => {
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
        const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]);
        return {
          id: a.id,
          handle: a.name,
          label: a.displayName,
          aliases: [...(a.aliases ?? []), ...extraAliases],
          spec,
          agent: a as Agent | undefined,
        };
      }),
      {
        id: "__all__",
        handle: "all",
        label: L("全体成员", "All members"),
        aliases: ["全体"],
        spec: null,
        agent: undefined as Agent | undefined,
      },
    ];
    return filterAndRankMentions(items, effectiveTrigger.query);
  }, [effectiveTrigger, readyAgents, presets, harnesses, agentEfforts, L]);

  const applyInlineMention = useCallback(
    (item: (typeof inlineMentionCandidates)[number]) => {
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

  // Attachment upload helpers
  const uploadFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const currentCount = draftRef.current.attachments.length;
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MSG - currentCount);
      if (room <= 0) {
        onToast(
          L(
            `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MSG} 个文件`,
            `Up to ${MAX_ATTACHMENTS_PER_MSG} attachments per message`,
          ),
        );
        return;
      }
      const picked = files.slice(0, room);
      for (const file of picked) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          onToast(L(`${file.name} 超过 32MB 上限`, `${file.name} exceeds the 32MB limit`));
          continue;
        }
        const localId = makeLocalId();
        const isImage = file.type.startsWith("image/");
        const previewUrl = isImage ? URL.createObjectURL(file) : undefined;
        const placeholder: DraftAttachment = {
          localId,
          name: file.name || (isImage ? "photo.jpg" : "file"),
          size: file.size,
          mimeType: file.type || "application/octet-stream",
          isImage,
          isText: file.type.startsWith("text/"),
          status: "uploading",
          previewUrl,
        };
        onDraftChange((prev) => ({
          ...prev,
          attachments: [...prev.attachments, placeholder],
        }));

        void api
          .uploadAttachment(file, topicId)
          .then((serverAtt) => {
            onDraftChange((prev) => ({
              ...prev,
              attachments: prev.attachments.map((a) =>
                a.localId === localId
                  ? {
                      ...a,
                      name: serverAtt.name,
                      size: serverAtt.size,
                      mimeType: serverAtt.mimeType,
                      isImage: Boolean(serverAtt.isImage),
                      isText: Boolean(serverAtt.isText),
                      lines: serverAtt.lines,
                      status: "ready",
                      previewUrl: previewUrl ?? (serverAtt.isImage ? serverAtt.url : undefined),
                      server: serverAtt,
                    }
                  : a,
              ),
            }));
          })
          .catch((err) => {
            onDraftChange((prev) => ({
              ...prev,
              attachments: prev.attachments.map((a) =>
                a.localId === localId
                  ? {
                      ...a,
                      status: "error",
                      error: err instanceof Error ? err.message : L("上传失败", "Upload failed"),
                    }
                  : a,
              ),
            }));
          });
      }
    },
    [topicId, onDraftChange, onToast, L],
  );

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    if (picked.length > 0) uploadFiles(picked);
    e.target.value = "";
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i += 1) {
        const f = dt.files[i];
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      uploadFiles(files);
    }
  };

  const removeDraftAttachment = (att: DraftAttachment) => {
    if (att.previewUrl?.startsWith("blob:")) {
      URL.revokeObjectURL(att.previewUrl);
    }
    if (att.server?.id) {
      void api.deleteAttachment(att.server.id, topicId).catch(() => {});
    }
    onDraftChange((prev) => ({
      ...prev,
      attachments: prev.attachments.filter((a) => a.localId !== att.localId),
    }));
  };

  const readyAttachments = useMemo(
    () => draft.attachments.filter((a) => a.status === "ready" && a.server?.id),
    [draft.attachments],
  );
  const hasUploading = draft.attachments.some((a) => a.status === "uploading");
  const hasErrorAttachment = draft.attachments.some((a) => a.status === "error");
  const hasContent = draft.text.trim().length > 0 || readyAttachments.length > 0;
  const canSend = !sending && !hasUploading && !hasErrorAttachment && hasContent;

  // IME & voice-dictation safe send:
  // 1. Advance inputEpoch BEFORE blur/clear so any synchronous or queued IME/dictation event
  //    from the retiring <textarea> is ignored, then remount a fresh <textarea> DOM node to
  //    physically sever Android InputConnection / iOS dictation sessions.
  // 2. Synchronously clear both DOM value and draft store, plus guard against 900ms stale echo
  //    (including trailing punctuation finalized after tapping send).
  // 3. On any send error, keep the box clean and expose the one-tap "恢复文字" bar instead of
  //    silently dumping potentially-sent text back into the input box.
  const handleSend = useCallback(
    async (delivery?: DeliveryMode) => {
      if (sending || hasUploading || hasErrorAttachment) return;
      const ta = inputRef.current;
      // Read the freshest DOM value (captures uncommitted dictation/IME text right before flush)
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

  // Mention sheet toggles (multi-select + @all + clear, synchronized with draft text)
  const toggleMentionAgent = (agent: Agent) => {
    const cur = draftRef.current.text;
    if (isAgentMentioned(cur, agent, presets)) {
      onDraftChange((prev) => ({
        ...prev,
        text: removeTokensFromDraft(prev.text, agentTokens(agent, presets)),
      }));
    } else {
      const base = mentionedAll ? removeTokensFromDraft(cur, ["all", "全体"]) : cur;
      onDraftChange((prev) => ({
        ...prev,
        text: insertHandleIntoDraft(base, agent.name),
      }));
    }
  };

  const toggleMentionAll = () => {
    const cur = draftRef.current.text;
    if (mentionedAll) {
      onDraftChange((prev) => ({
        ...prev,
        text: removeTokensFromDraft(prev.text, ["all", "全体"]),
      }));
    } else {
      const allTokens = readyAgents.flatMap((a) => agentTokens(a, presets));
      const base = removeTokensFromDraft(cur, allTokens);
      onDraftChange((prev) => ({
        ...prev,
        text: insertHandleIntoDraft(base, "all"),
      }));
    }
  };

  const clearAllMentions = () => {
    const allTokens = [
      "all",
      "全体",
      "topic",
      "thread",
      "本帖",
      "本话题",
      ...readyAgents.flatMap((a) => agentTokens(a, presets)),
    ];
    onDraftChange((prev) => ({
      ...prev,
      text: removeTokensFromDraft(prev.text, allTokens),
    }));
  };

  // Queue actions
  const queueItems = queue?.items ?? [];
  const queuePaused = Boolean(queue?.paused);
  const showQueueBar = queueItems.length > 0 || queuePaused;
  const queueAwareBusy = isWorking || activeAgentItems.length > 0 || queuePaused;

  const handleToggleQueuePause = async () => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      const updated = await api.setTopicQueuePaused(
        topicId,
        !queuePaused,
        !queuePaused ? L("已从手机端暂停队列", "Queue paused from mobile") : "",
      );
      onQueueChange(updated);
    } catch (e) {
      onToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setQueueBusy(false);
    }
  };

  const handleClearQueue = async () => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      const updated = await api.clearTopicQueue(topicId);
      onQueueChange(updated);
      onToast(L("已清空待发队列", "Queue cleared"));
    } catch (e) {
      onToast(e instanceof Error ? e.message : L("清空失败", "Failed to clear"));
    } finally {
      setQueueBusy(false);
    }
  };

  const handleDeleteOrRecallQueueItem = async (entry: QueueEntry, recall: boolean) => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      const res = await api.deleteTopicQueueEntry(topicId, entry.id, recall);
      onQueueChange(res.queue);
      if (recall && res.recalled) {
        const recalledAtts: DraftAttachment[] = (res.recalled.attachments ?? []).map(
          (att: Attachment) => ({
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
          }),
        );
        onDraftChange((prev) => ({
          text: prev.text ? `${prev.text}\n${res.recalled!.content}` : res.recalled!.content,
          attachments: [...prev.attachments, ...recalledAtts],
        }));
        onToast(L("已撤回到输入框", "Recalled to composer"));
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setQueueBusy(false);
    }
  };

  const handleStopClick = () => {
    if (activeAgentItems.length > 1) {
      setActiveSheet("stop");
    } else {
      void onCancel(true);
    }
  };

  const stackAgents = displayTargetAgents.slice(0, 3);
  const stackOverflow = Math.max(0, displayTargetAgents.length - 3);
  const routingShortLabel = mentionedAll
    ? L("全员", "All")
    : explicitMentionedAgents.length === 1
      ? `@${explicitMentionedAgents[0].displayName}`
      : explicitMentionedAgents.length > 1
        ? L(`${explicitMentionedAgents.length} 位`, `${explicitMentionedAgents.length}`)
        : isWorking && activeAgentItems.length > 0
          ? L("插话", "Steer")
          : routingSummary.shortTag || "";

  return (
    <div className="m-composer-wrap">
      {/* Failed / uncertain send recovery banner */}
      {failedRecoverDraft && (
        <div className="m-recover-bar">
          <span className="m-recover-txt">{failedRecoverDraft.reason}</span>
          <button
            type="button"
            className="m-recover-btn"
            onClick={() => {
              onDraftChange({
                text: failedRecoverDraft.text,
                attachments: failedRecoverDraft.attachments,
              });
              setFailedRecoverDraft(null);
              window.setTimeout(() => inputRef.current?.focus(), 20);
            }}
          >
            <RotateCcw size={12} />
            <span>{L("恢复文字", "Restore")}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={L("关闭提示", "Dismiss")}
            onClick={() => setFailedRecoverDraft(null)}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Compact Mobile Queue Dock */}
      {showQueueBar && (
        <div className="m-queue-dock">
          <div className="m-queue-head">
            <button
              type="button"
              className="m-queue-toggle"
              onClick={() => setQueueExpanded((v) => !v)}
              aria-expanded={queueExpanded}
            >
              {queueExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="m-queue-title">
                {queuePaused
                  ? L("队列已暂停", "Queue paused")
                  : L(`待发队列 · ${queueItems.length}`, `Queue · ${queueItems.length}`)}
              </span>
              {queuePaused && queueItems.length > 0 && (
                <span className="m-queue-cnt">{queueItems.length}</span>
              )}
            </button>
            <div className="m-queue-head-acts">
              <button
                type="button"
                className="m-queue-mini-btn"
                disabled={queueBusy}
                onClick={() => void handleToggleQueuePause()}
              >
                {queuePaused ? <Play size={11} /> : <Pause size={11} />}
                <span>{queuePaused ? L("继续", "Resume") : L("暂停", "Pause")}</span>
              </button>
              {queueItems.length > 0 && (
                <button
                  type="button"
                  className="m-queue-mini-btn is-danger"
                  disabled={queueBusy}
                  onClick={() => void handleClearQueue()}
                >
                  {L("清空", "Clear")}
                </button>
              )}
            </div>
          </div>

          {queueExpanded && queueItems.length > 0 && (
            <div className="m-queue-list">
              {queueItems.map((entry, idx) => (
                <div key={entry.id} className="m-queue-item">
                  <span className="m-queue-idx">{idx + 1}</span>
                  <span className="m-queue-txt">
                    {entry.content || L("[附件消息]", "[Attachment]")}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={queueBusy}
                    title={L("撤回编辑", "Recall to edit")}
                    aria-label={L("撤回编辑", "Recall to edit")}
                    onClick={() => void handleDeleteOrRecallQueueItem(entry, true)}
                  >
                    <Undo2 size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={queueBusy}
                    title={L("移除", "Remove")}
                    aria-label={L("移除", "Remove")}
                    onClick={() => void handleDeleteOrRecallQueueItem(entry, false)}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Inline @ mention completion bar right above composer */}
      {effectiveTrigger && inlineMentionCandidates.length > 0 && (
        <div className="m-inline-mentions" role="listbox" aria-label={L("快速点名", "Quick mention")}>
          {inlineMentionCandidates.map((item) => (
            <button
              key={item.id}
              type="button"
              className="m-inline-mention-item"
              onClick={() => applyInlineMention(item)}
            >
              {item.agent ? (
                <AgentAvatar agent={item.agent} size={AVATAR_SIZE.compact} showHarnessCorner />
              ) : (
                <span className="m-inline-all-ico">
                  <Users size={12} />
                </span>
              )}
              <span className="m-inline-mention-name">{item.label}</span>
              {item.spec?.modelShortLabel && (
                <span className="runtime-model-kbd">{item.spec.modelShortLabel}</span>
              )}
              {item.spec?.effortPart && (
                <span
                  className={`runtime-effort-kbd is-compact${item.spec.effortSource === "topic" ? " is-overridden" : ""}`}
                  data-effort-tier={item.spec.effortTier ?? undefined}
                >
                  {item.spec.effortPart}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Paper-Card Composer Box */}
      <div className="m-composer-box">
        {/* Draft attachment strip */}
        {draft.attachments.length > 0 && (
          <div className="m-att-strip">
            {draft.attachments.map((att) => (
              <div
                key={att.localId}
                className={`m-att-item${att.status === "error" ? " is-err" : ""}`}
              >
                {att.isImage && (att.previewUrl || att.server?.url) ? (
                  <button
                    type="button"
                    className="m-att-thumb-btn"
                    onClick={() => {
                      const src = att.previewUrl || att.server?.url;
                      if (src) {
                        const imgItems = draft.attachments
                          .filter((a) => a.isImage && (a.previewUrl || a.server?.url))
                          .map((a) => ({
                            src: (a.previewUrl || a.server?.url)!,
                            alt: a.name,
                          }));
                        const idx = Math.max(
                          0,
                          imgItems.findIndex((it) => it.src === src),
                        );
                        onOpenLightbox({
                          src,
                          alt: att.name,
                          items: imgItems,
                          initialIndex: idx,
                        });
                      }
                    }}
                  >
                    <RelayImage
                      src={att.previewUrl || att.server?.url}
                      alt={att.name}
                      className="m-att-thumb"
                    />
                  </button>
                ) : (
                  <span className="m-att-file-chip">
                    <FileText size={13} />
                    <span className="m-att-file-name">{att.name}</span>
                  </span>
                )}
                {att.status === "uploading" && (
                  <span className="m-att-state">
                    <Loader2 size={12} className="spin" />
                  </span>
                )}
                <button
                  type="button"
                  className="m-att-rm"
                  aria-label={L(`移除 ${att.name}`, `Remove ${att.name}`)}
                  onClick={() => removeDraftAttachment(att)}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
        )}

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
            setSelection({
              start: el.selectionStart ?? 0,
              end: el.selectionEnd ?? 0,
            });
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

        <div className="m-composer-bar">
          <div className="m-composer-left">
            {/* Avatar-based member mention & routing preview trigger */}
            <button
              type="button"
              className={`m-mention-trigger${hasExplicitMention ? " is-explicit" : ""}`}
              onClick={() => setActiveSheet("mention")}
              title={L("选择呼叫成员", "Choose members to call")}
              aria-label={L("选择呼叫成员", "Choose members to call")}
            >
              {hasExplicitMention && (
                mentionedAll ? (
                  <Users size={12} className="m-mention-ico" />
                ) : (
                  <AtSign size={12} className="m-mention-ico" />
                )
              )}
              <span className="m-av-stack">
                {stackAgents.map((a) => (
                  <span key={a.id} className="m-av-stack-item">
                    <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                  </span>
                ))}
                {stackOverflow > 0 && (
                  <span className="m-av-stack-more">+{stackOverflow}</span>
                )}
              </span>
              {routingShortLabel && (
                <span className={`m-mention-tag${hasExplicitMention ? " is-explicit" : ""}`}>
                  {routingShortLabel}
                </span>
              )}
            </button>

            {/* Per-topic reasoning effort trigger */}
            {primaryEffortDisplay && (
              <button
                type="button"
                className={`m-effort-trigger${primaryEffortDisplay.overridden ? " is-overridden" : ""}`}
                data-effort-tier={primaryEffortDisplay.tier ?? undefined}
                onClick={() => {
                  setEffortTabId(primaryEffortAgent?.id ?? "");
                  setActiveSheet("effort");
                }}
                title={L("调整本话题思考强度", "Adjust reasoning effort for this topic")}
                aria-label={L(
                  `本话题思考强度：${primaryEffortDisplay.label}`,
                  `Topic reasoning effort: ${primaryEffortDisplay.label}`,
                )}
              >
                {primaryEffortDisplay.isPersistent && <InfinityIcon size={12} />}
                <span>{primaryEffortDisplay.label}</span>
                {primaryEffortDisplay.overridden && <span className="m-effort-dot" />}
                <ChevronDown size={10.5} className="m-effort-chev" />
              </button>
            )}

            {/* Attachment / photo upload button */}
            <button
              type="button"
              className="m-tool-btn"
              onClick={() => fileInputRef.current?.click()}
              title={L("上传图片或文件", "Upload image or file")}
              aria-label={L("上传图片或文件", "Upload image or file")}
            >
              <Paperclip size={15} />
            </button>
          </div>

          <div className="m-composer-right">
            {queueAwareBusy ? (
              hasContent ? (
                <>
                  <button
                    type="button"
                    className={`m-stop-btn is-ghost${activeAgentItems.length > 1 ? " is-multi" : ""}`}
                    onClick={handleStopClick}
                    title={
                      activeAgentItems.length > 1
                        ? L("选择停止成员", "Choose member to stop")
                        : L("停止当前运行（保留队列）", "Stop current run (keep queue)")
                    }
                    aria-label={L("停止当前运行", "Stop current run")}
                  >
                    <Square size={10} fill="currentColor" />
                    {activeAgentItems.length > 1 && (
                      <span className="m-stop-cnt">{activeAgentItems.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="m-queue-btn"
                    disabled={!canSend}
                    onClick={() => void handleSend("queue")}
                    title={L("排入队列", "Add to queue")}
                    aria-label={L("排入队列", "Add to queue")}
                  >
                    <ListPlus size={15} />
                  </button>
                  <button
                    type="button"
                    className="m-send-btn"
                    disabled={!canSend}
                    onClick={() => void handleSend("steer")}
                    title={L("立刻插话发送", "Steer immediately")}
                    aria-label={L("立刻插话发送", "Steer immediately")}
                  >
                    {sending || hasUploading ? (
                      <Loader2 size={14} className="spin" />
                    ) : (
                      <ArrowUp size={16} />
                    )}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={`m-stop-btn${activeAgentItems.length > 1 ? " is-multi" : ""}`}
                  onClick={handleStopClick}
                  title={
                    endlessMode
                      ? L("停止并关闭无穷模式（保留队列）", "Stop & disable endless mode (keep queue)")
                      : activeAgentItems.length > 1
                        ? L("点选单停或全部停止", "Stop one or all members")
                        : L("停止当前运行（保留队列）", "Stop current run (keep queue)")
                  }
                  aria-label={L("停止当前运行", "Stop current run")}
                >
                  <Square size={11} fill="currentColor" />
                  {activeAgentItems.length > 1 && (
                    <span className="m-stop-cnt">{activeAgentItems.length}</span>
                  )}
                </button>
              )
            ) : (
              <button
                type="button"
                className="m-send-btn"
                disabled={!canSend}
                onClick={() => void handleSend()}
                title={L("发送", "Send")}
                aria-label={L("发送", "Send")}
              >
                {sending || hasUploading ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <ArrowUp size={16} />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ================= Bottom Sheet: Multi-Select Mentions (with Model & Effort) ================= */}
      <MobileBottomSheet
        open={activeSheet === "mention"}
        onClose={() => setActiveSheet("none")}
        ariaLabel={L("选择呼叫成员", "Choose members to call")}
        header={
          <>
            <h3>{L("选择呼叫成员", "Choose members to call")}</h3>
            <div className="m-bs-head-right">
              {hasExplicitMention && (
                <button
                  type="button"
                  className="btn subtle btn-sm"
                  onClick={clearAllMentions}
                >
                  {L("恢复自动", "Auto")}
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                onClick={() => setActiveSheet("none")}
                aria-label={L("关闭", "Close")}
              >
                <X size={16} />
              </button>
            </div>
          </>
        }
      >
        <div className="m-bs-group">
          <button
            type="button"
            className={`m-bs-row${!hasExplicitMention ? " is-selected" : ""}`}
            onClick={() => {
              clearAllMentions();
              setActiveSheet("none");
            }}
          >
            <span className="m-bs-row-ico">
              <AtSign size={14} />
            </span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">{L("自动路由（默认）", "Auto routing (default)")}</span>
              <span className="m-bs-row-sub">
                {routingSummary.targets.length > 0 && !hasExplicitMention
                  ? L(
                      `当前将由 ${routingSummary.targets.map((a) => a.displayName).join("、")} 响应`,
                      `Will route to ${routingSummary.targets.map((a) => a.displayName).join(", ")}`,
                    )
                  : L(
                      "按话题统筹或最近对话成员自动响应",
                      "Routes automatically to the topic lead or recent responder",
                    )}
              </span>
            </span>
            {!hasExplicitMention && <Check size={14} className="m-check-ico" />}
          </button>

          {readyAgents.length > 1 && (
            <>
              <div className="m-bs-div" />
              <button
                type="button"
                className={`m-bs-row${mentionedAll ? " is-selected" : ""}`}
                onClick={toggleMentionAll}
              >
                <span className="m-bs-row-ico">
                  <Users size={14} />
                </span>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">
                    {L("@all 全体可用成员", "@all All available members")}
                  </span>
                  <span className="m-bs-row-sub">
                    {L(
                      `并行呼叫全部 ${readyAgents.length} 位成员`,
                      `Call all ${readyAgents.length} members in parallel`,
                    )}
                  </span>
                </span>
                {mentionedAll && <Check size={14} className="m-check-ico" />}
              </button>
            </>
          )}
        </div>

        <div className="m-bs-sec">
          <span>{L("点选成员（支持多选）", "Select members (multi-select)")}</span>
          <span>{L(`${readyAgents.length} 位就绪`, `${readyAgents.length} ready`)}</span>
        </div>

        <div className="m-bs-group">
          {readyAgents.map((a, idx) => {
            const selected = mentionedAll || isAgentMentioned(draft.text, a, presets);
            const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts[a.id]);
            return (
              <div key={a.id}>
                {idx > 0 && <div className="m-bs-div" />}
                <button
                  type="button"
                  className={`m-bs-row${selected ? " is-selected" : ""}`}
                  onClick={() => toggleMentionAgent(a)}
                >
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title-line">
                      <span className="m-bs-row-title">{a.displayName}</span>
                      {spec.effortPart && (
                        <span
                          className={`runtime-effort-kbd is-compact${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                          data-effort-tier={spec.effortTier ?? undefined}
                        >
                          {spec.effortPart}
                        </span>
                      )}
                    </span>
                    <span className="m-bs-row-sub">
                      {spec.shortModelPart || spec.harnessLabel}
                    </span>
                  </span>
                  {selected && <Check size={14} className="m-check-ico" />}
                </button>
              </div>
            );
          })}
        </div>
      </MobileBottomSheet>

      {/* ================= Bottom Sheet: Per-Topic Reasoning Effort ================= */}
      <MobileBottomSheet
        open={activeSheet === "effort" && Boolean(activeEffortAgent)}
        onClose={() => setActiveSheet("none")}
        expandable={false}
        ariaLabel={L("本话题思考强度", "Topic reasoning effort")}
        header={
          <>
            <h3>{L("本话题思考强度", "Topic reasoning effort")}</h3>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setActiveSheet("none")}
              aria-label={L("关闭", "Close")}
            >
              <X size={16} />
            </button>
          </>
        }
      >
        {activeEffortAgent && (() => {
          const meta = effortMetaById.get(activeEffortAgent.id) ?? {
            efforts: [],
            defaultEffort: "",
          };
          const activeOverride = (agentEfforts[activeEffortAgent.id] ?? "").trim();
          const activeGlobal = (activeEffortAgent.reasoningEffort ?? "").trim();
          const activeBase = activeGlobal || meta.defaultEffort;
          const activeSelected = activeOverride || activeGlobal;
          const spec = resolveFormattedAgentRuntime(
            activeEffortAgent,
            harnesses,
            activeOverride || undefined,
          );
          const baseLabel = activeGlobal
            ? formatEffortShort(activeGlobal)
            : activeBase
              ? L(`CLI默认·${formatEffortShort(activeBase)}`, `CLI default · ${formatEffortShort(activeBase)}`)
              : L("CLI默认", "CLI default");
          const pickEffort = (nextEffort: string) => {
            void onChangeAgentEfforts(
              computeNextAgentEfforts(agentEfforts, activeEffortAgent, nextEffort),
            );
          };
          return (
            <>
              {/* Avatar tabs for switching agent (strictly avatar-based, zero text-only pills) */}
              {effortCapableAgents.length > 1 && (
                <div className="m-effort-agent-tabs" role="tablist" aria-label={L("切换成员", "Switch member")}>
                  {effortCapableAgents.map((a) => {
                    const isAct = a.id === activeEffortAgent.id;
                    const ov = (agentEfforts[a.id] ?? "").trim();
                    const base =
                      ov ||
                      (a.reasoningEffort ?? "").trim() ||
                      (effortMetaById.get(a.id)?.defaultEffort ?? "");
                    const tier = resolveEffortTier(base, effortMetaById.get(a.id)?.efforts);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        role="tab"
                        aria-selected={isAct}
                        className={`m-effort-agent-tab${isAct ? " is-active" : ""}`}
                        onClick={() => setEffortTabId(a.id)}
                      >
                        <AgentAvatar agent={a} size={AVATAR_SIZE.compact} showHarnessCorner />
                        <span className="m-effort-agent-name">{a.displayName}</span>
                        {base && (
                          <span
                            className={`runtime-effort-kbd is-compact${ov ? " is-overridden" : ""}`}
                            data-effort-tier={tier ?? undefined}
                          >
                            {ov === "persistent" ? "∞" : formatEffortShort(base)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="m-bs-group m-effort-card">
                <div className="m-effort-card-head">
                  <div className="m-effort-card-who">
                    <AgentAvatar
                      agent={activeEffortAgent}
                      size={AVATAR_SIZE.control}
                      showHarnessCorner
                    />
                    <div className="m-bs-row-main">
                      <span className="m-bs-row-title">{activeEffortAgent.displayName}</span>
                      <span className="m-bs-row-sub">
                        {spec.shortModelPart || spec.harnessLabel}
                      </span>
                    </div>
                  </div>
                  {activeOverride ? (
                    <button
                      type="button"
                      className="btn subtle btn-sm"
                      onClick={() => pickEffort("")}
                    >
                      {L(`恢复默认 (${baseLabel})`, `Reset (${baseLabel})`)}
                    </button>
                  ) : (
                    <span className="m-effort-base-hint">
                      {L(`默认 · ${baseLabel}`, `Default · ${baseLabel}`)}
                    </span>
                  )}
                </div>

                <div className="m-effort-grid" role="radiogroup" aria-label={L("选择思考强度", "Choose reasoning effort")}>
                  {meta.efforts.map((lv) => {
                    const isSelected = activeSelected === lv;
                    const tier = resolveEffortTier(lv, meta.efforts);
                    return (
                      <button
                        key={lv}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        className={`m-effort-pill${isSelected ? " is-active" : ""}`}
                        data-effort-tier={tier ?? undefined}
                        onClick={() => pickEffort(activeOverride === lv ? "" : lv)}
                      >
                        {lv === "persistent" && <InfinityIcon size={12} />}
                        <span>{formatEffortShort(lv)}</span>
                      </button>
                    );
                  })}
                </div>
                <p className="m-effort-footnote">
                  {L(
                    "仅对当前话题生效，不改动电脑端全局成员设置。",
                    "Applies to this topic only and does not change global desktop settings.",
                  )}
                </p>
              </div>
            </>
          );
        })()}
      </MobileBottomSheet>

      {/* ================= Bottom Sheet: Stop Running Agents (Multi-Agent Selective Stop) ================= */}
      <MobileBottomSheet
        open={activeSheet === "stop"}
        onClose={() => setActiveSheet("none")}
        expandable={false}
        ariaLabel={L("停止运行中的成员", "Stop running members")}
        header={
          <>
            <h3>{L("正在干活 · 点选单停", "Working · Tap to stop")}</h3>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setActiveSheet("none")}
              aria-label={L("关闭", "Close")}
            >
              <X size={16} />
            </button>
          </>
        }
      >
        <div className="m-bs-group">
          {activeAgentItems.map((ag, idx) => {
            const spec = resolveFormattedAgentRuntime(ag, harnesses, agentEfforts[ag.id]);
            return (
              <div key={ag.id}>
                {idx > 0 && <div className="m-bs-div" />}
                <button
                  type="button"
                  className="m-bs-row"
                  onClick={() => {
                    setActiveSheet("none");
                    void onCancel(true, ag.id);
                  }}
                >
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.control} showHarnessCorner />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{ag.displayName}</span>
                    <span className="m-bs-row-sub">
                      {spec.shortModelPart || spec.harnessLabel}
                    </span>
                  </span>
                  <span className="m-stop-row-pill">
                    <Square size={9} fill="currentColor" />
                    <span>{L("停止", "Stop")}</span>
                  </span>
                </button>
              </div>
            );
          })}
          <div className="m-bs-div" />
          <button
            type="button"
            className="m-bs-row m-stop-all-row"
            onClick={() => {
              setActiveSheet("none");
              void onCancel(true);
            }}
          >
            <span className="m-bs-row-ico is-danger">
              <Square size={11} fill="currentColor" />
            </span>
            <span className="m-bs-row-main">
              <span className="m-bs-row-title">
                {endlessMode
                  ? L("停止全部并关闭无穷模式", "Stop all & disable endless mode")
                  : L(`全部停止（${activeAgentItems.length} 位）`, `Stop all (${activeAgentItems.length})`)}
              </span>
              <span className="m-bs-row-sub">{L("保留当前待发队列", "Keep queued messages")}</span>
            </span>
          </button>
        </div>
      </MobileBottomSheet>
    </div>
  );
}
