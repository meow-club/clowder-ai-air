import type { OpenWork } from "./MessageWorkCard";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ChevronDown,
  FileDiff,
  Folder,
  FolderPlus,
  MessageSquare,
  PanelRight,
  Pin,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  STATUS_META,
  isAgentReady,
  type Agent,
  type Approval,
  type CompanionSnapshot,
  type DeliveryMode,
  type DetectedHarness,
  type Message,
  type Project,
  type ProjectWorktrees,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../lib/api";
import { updateTopicDraft } from "../lib/draftStore";
import {
  subscribeDesktopFilesDropped,
  supportsDesktopFileDrop,
} from "../lib/desktopBridge";
import {
  HISTORY_WINDOW_INITIAL,
  HISTORY_WINDOW_STEP,
  computeExpandedWindowCount,
  computeWindowBounds,
  findTimelineItemIndex,
} from "../lib/historyWindow";
import { isImeComposing } from "../lib/ime";
import {
  copyImageUrlToClipboard,
  fetchAttachmentsAsFiles,
  formatUserMessageCopyText,
  getUserPrimaryCopyMode,
  writeTextToClipboard,
} from "../lib/messageCopy";
import { sortTimelineMessages } from "../lib/topicStream";
import { computeTopicRelations } from "../lib/topicTags";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { collectTimelineWorkRefs } from "../lib/works";
import { isTabPinned } from "../lib/workbenchTabs";
import {
  flushTopicScrollSnapshots,
  getTopicScrollSnapshot,
  setTopicScrollSnapshot,
  type TopicScrollSnapshot,
} from "../lib/scrollMemory";
import { resolveAgentRuntimeDisplay, type EffortTier } from "../lib/topicEffort";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "./AgentAvatar";
import { CenterTabViewer, type TopicCenterTabs } from "./CenterTabViewer";
import {
  TimelineDmGroupRow,
  TimelineMessageRow,
  type TimelineItem,
} from "./ChatTimelineRow";
import {
  CLOWDER_FILE_REF_MIME,
  Composer,
  extractDroppedFiles,
  type ComposerHandle,
} from "./Composer";
import { useFileActions } from "./FileContextMenu";
import { FileTypeIcon } from "./FileTypeIcon";
import { FolderPickerPopover, shortenHomePath } from "./FolderPickerPopover";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import { LeadRoster } from "./LeadRoster";
import { TopicTagPopover } from "./TopicTagPopover";
import { WorktreePopover, type BrowsingWorktree } from "./WorktreePopover";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import "./ChatPane.css";
import "./CompanionPanel.css";

interface ChatPaneProps {
  topic: Topic;
  projects: Project[];
  messages: Message[];
  messagesLoaded: boolean;
  agents: Agent[];
  harnesses?: DetectedHarness[];
  activeAgents: string[];
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  sceneOpen: boolean;
  centerTabs: TopicCenterTabs;
  onSelectCenterTab: (tabId: string) => void;
  onCloseCenterTab: (tabId: string) => void;
  onToggleCenterTabPin: (tabId: string) => void;
  onOpenFileTab: (fileRef: string) => void;
  onToggleScene: () => void;
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  onSetAgentEfforts?: (agentEfforts: Record<string, string>) => Promise<void>;
  onSend: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
  approvalsById?: Map<string, Approval>;
  onResolveApproval?: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onDismissStatus: () => Promise<void>;
  onUnarchiveTopic?: () => Promise<void>;
  onDeleteTopicPermanently?: () => Promise<void>;
  focusMessageId?: string | null;
  onFocusMessageHandled?: () => void;
  onSelectTopic?: (topicId: string) => void;
  works?: Work[];
  onOpenWork: OpenWork;
  focusComposerTick?: number;
  worktreeRepos: ProjectWorktrees[];
  worktreesLoading: boolean;
  onRefreshWorktrees: () => void | Promise<void>;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onRemoveWorktrees: (projectId: string, paths: string[]) => Promise<string | null>;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  allTopics?: Topic[];
  onSetTopicTags?: (tags: string[]) => Promise<void>;
  onSpawnSubtopic?: (opts?: { title?: string; sourceMessageId?: string }) => Promise<void>;
  companionSnapshot?: CompanionSnapshot | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
}

function groupTimelineItems(messages: Message[]) {
  const items: TimelineItem[] = [];
  const { byMessage, redirects } = collectTimelineWorkRefs(messages);
  for (const m of messages) {
    if (m.channel === "dm") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "dm_group") {
        prev.messages.push(m);
      } else {
        items.push({ kind: "dm_group", id: `dm-${m.id}`, messages: [m] });
      }
    } else if (!redirects.has(m.id)) {
      items.push({ kind: "message", message: m, workRefs: byMessage.get(m.id) });
    }
  }
  return { items, redirects };
}

const BOTTOM_PIN_THRESHOLD = 48;
const JUMP_BTN_THRESHOLD = 160;
const ANCHOR_SETTLE_MS = 800;

function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function captureTimelineSnapshot(
  el: HTMLElement,
  inner: HTMLElement | null,
): Omit<TopicScrollSnapshot, "updatedAt"> {
  const atBottom = distanceFromBottom(el) <= BOTTOM_PIN_THRESHOLD;
  const scrollTop = Math.max(0, Math.round(el.scrollTop));
  if (atBottom) {
    return { atBottom: true, scrollTop };
  }
  let anchorId: string | undefined;
  let anchorOffset: number | undefined;
  if (inner) {
    const containerTop = el.getBoundingClientRect().top;
    for (let i = 0; i < inner.children.length; i += 1) {
      const child = inner.children[i] as HTMLElement;
      const id = child.dataset.scrollAnchor;
      if (!id) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom > containerTop + 4) {
        anchorId = id;
        anchorOffset = Math.round(rect.top - containerTop);
        break;
      }
    }
  }
  return { atBottom: false, scrollTop, anchorId, anchorOffset };
}

function applyTimelineAnchor(
  el: HTMLElement,
  inner: HTMLElement | null,
  anchorId: string,
  anchorOffset: number,
): boolean {
  if (!inner) return false;
  let target: HTMLElement | null = null;
  for (let i = 0; i < inner.children.length; i += 1) {
    const child = inner.children[i] as HTMLElement;
    if (child.dataset.scrollAnchor === anchorId) {
      target = child;
      break;
    }
  }
  if (!target) return false;
  const containerTop = el.getBoundingClientRect().top;
  const delta = target.getBoundingClientRect().top - containerTop - anchorOffset;
  if (Math.abs(delta) >= 1) {
    el.scrollTop = Math.max(0, el.scrollTop + delta);
  }
  return true;
}

export function ChatPane({
  topic,
  projects,
  messages,
  messagesLoaded,
  agents,
  harnesses = [],
  activeAgents,
  queue = null,
  onQueueChange,
  sceneOpen,
  centerTabs,
  onSelectCenterTab,
  onCloseCenterTab,
  onToggleCenterTabPin,
  onOpenFileTab,
  onToggleScene,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onSetPrimaryProject,
  onRenameTopic,
  onSetLeadAgent,
  onToggleEndless,
  onSaveEndlessGoal,
  onSetAgentEfforts,
  onSend,
  onResolveDecision,
  approvalsById,
  onResolveApproval,
  onCancel,
  onDismissStatus,
  onUnarchiveTopic,
  onDeleteTopicPermanently,
  focusMessageId,
  onFocusMessageHandled,
  onSelectTopic,
  works = [],
  onOpenWork,
  focusComposerTick,
  worktreeRepos,
  worktreesLoading,
  onRefreshWorktrees,
  onBrowseWorktree,
  onRemoveWorktrees,
  onRequestHarnessLogin,
  allTopics = [],
  onSetTopicTags,
  onSpawnSubtopic,
  companionSnapshot = null,
  onSwitchCompanionMainCat,
}: ChatPaneProps) {
  const isCompanionTopic = Boolean(
    companionSnapshot && companionSnapshot.config.topicId === topic.id,
  );
  const companionMainAgent = useMemo(
    () =>
      isCompanionTopic
        ? agents.find((a) => a.id === companionSnapshot?.config.mainAgentId) ??
          agents.find((a) => a.id === topic.leadAgentId) ??
          agents[0] ??
          null
        : null,
    [isCompanionTopic, agents, companionSnapshot?.config.mainAgentId, topic.leadAgentId],
  );
  const [mainCatPopOpen, setMainCatPopOpen] = useState(false);
  const mainCatPopRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mainCatPopOpen) return;
    const onDown = (e: MouseEvent) => {
      if (mainCatPopRef.current && !mainCatPopRef.current.contains(e.target as Node)) {
        setMainCatPopOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [mainCatPopOpen]);
  const { uiStyle } = useUIStyle();
  const styleCopy = getStyleCopy(uiStyle);
  const fileActions = useFileActions();
  const [titleDraft, setTitleDraft] = useState(topic.title);
  const [editingTitle, setEditingTitle] = useState(false);
  const [repoMenuMode, setRepoMenuMode] = useState<"closed" | "summary" | "picker">("closed");
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [lightboxImg, setLightboxImg] = useState<{
    src: string;
    alt?: string;
    fileRef?: string;
  } | null>(null);
  const centerTabsRef = useRef<HTMLDivElement>(null);
  const chatColRef = useRef<HTMLElement>(null);
  const [sceneOverlayInset, setSceneOverlayInset] = useState(0);
  const [dragMode, setDragMode] = useState<"none" | "files" | "ref">("none");
  const [dropNotice, setDropNotice] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [windowState, setWindowState] = useState<{ topicId: string; count: number }>({
    topicId: topic.id,
    count: HISTORY_WINDOW_INITIAL,
  });
  const dragDepthRef = useRef(0);
  const composerRef = useRef<ComposerHandle>(null);
  useEffect(() => {
    if (focusComposerTick) composerRef.current?.focus();
  }, [focusComposerTick]);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const repoMenuRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const timelineInnerRef = useRef<HTMLDivElement>(null);
  const historyGateRef = useRef<HTMLDivElement>(null);
  const restoredTopicIdRef = useRef<string | null>(null);
  const isPinnedBottomRef = useRef(true);
  const pendingAnchorRef = useRef<{
    topicId: string;
    anchorId: string;
    anchorOffset: number;
    until: number;
  } | null>(null);
  const pendingPrependRef = useRef<{
    topicId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const pendingJumpRef = useRef<{
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
  } | null>(null);
  const ignoreScrollUntilRef = useRef(0);
  const smoothToBottomUntilRef = useRef(0);
  const persistScrollTimerRef = useRef<number | null>(null);
  const prevMessageCountRef = useRef(0);
  const prevTimelineInfoRef = useRef<{ topicId: string; len: number }>({
    topicId: topic.id,
    len: 0,
  });
  const topicIdRef = useRef(topic.id);
  topicIdRef.current = topic.id;
  const hasCenterTabsRef = useRef(false);
  const callbacksRef = useRef({
    onOpenFileTab,
    onSelectCenterTab,
    onSend,
    onResolveDecision,
    onResolveApproval,
    onOpenWork,
    onSelectTopic,
    onRequestHarnessLogin,
  });
  callbacksRef.current = {
    onOpenFileTab,
    onSelectCenterTab,
    onSend,
    onResolveDecision,
    onResolveApproval,
    onOpenWork,
    onSelectTopic,
    onRequestHarnessLogin,
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (persistScrollTimerRef.current !== null) window.clearTimeout(persistScrollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    setEditingTitle(false);
    setRepoMenuMode("closed");
    setDropNotice("");
    setDragMode("none");
    setConfirmDelete(false);
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    dragDepthRef.current = 0;
  }, [topic.id]);

  const hasCenterTabs = centerTabs.tabs.length > 0;
  const activeCenterTab = useMemo(
    () =>
      centerTabs.activeTabId !== "chat"
        ? centerTabs.tabs.find((t) => t.id === centerTabs.activeTabId) ?? null
        : null,
    [centerTabs.activeTabId, centerTabs.tabs],
  );
  hasCenterTabsRef.current = Boolean(activeCenterTab);

  // Keep the active center tab fully visible inside the scrolling strip.
  const revealActiveCenterTab = useCallback(() => {
    const strip = centerTabsRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(".center-tab.is-active");
    if (!activeEl) return;
    const stripRect = strip.getBoundingClientRect();
    const tabRect = activeEl.getBoundingClientRect();
    if (tabRect.right > stripRect.right) {
      strip.scrollLeft += tabRect.right - stripRect.right;
    } else if (tabRect.left < stripRect.left) {
      strip.scrollLeft -= stripRect.left - tabRect.left;
    }
  }, []);

  // Re-reveal the active center tab whenever the strip itself changes width
  // (right panel opened/resized, window resized), not only when the tab changes.
  useEffect(() => {
    if (!hasCenterTabs || !centerTabsRef.current) return;
    revealActiveCenterTab();
    const strip = centerTabsRef.current;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => revealActiveCenterTab());
    ro.observe(strip);
    return () => ro.disconnect();
  }, [
    hasCenterTabs,
    topic.id,
    centerTabs.activeTabId,
    centerTabs.tabs.length,
    revealActiveCenterTab,
  ]);

  // In narrow layouts the right panel overlays the chat column. Measure that overlap
  // from the actual DOM geometry so the topbar and viewer toolbar reserve exactly the
  // covered width and stay fully reachable instead of relying on window-width guesses.
  useEffect(() => {
    const col = chatColRef.current;
    const parent = col?.parentElement;
    if (!col || !parent) return;
    const sceneEl = parent.querySelector<HTMLElement>(":scope > .scene-col");
    let raf = 0;
    const measure = () => {
      raf = 0;
      const colRect = col.getBoundingClientRect();
      let inset = 0;
      if (sceneEl) {
        const sceneRect = sceneEl.getBoundingClientRect();
        const overlap = Math.round(colRect.right - sceneRect.left);
        if (sceneRect.width > 0 && overlap > 0) {
          inset = Math.min(overlap, Math.max(0, Math.round(colRect.width) - 240));
        }
      }
      setSceneOverlayInset((prev) => (prev === inset ? prev : inset));
    };
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(col);
    ro?.observe(parent);
    if (sceneEl) ro?.observe(sceneEl);
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      window.removeEventListener("resize", schedule);
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [sceneOpen, topic.id]);

  const focusCenterTab = (tabId: string) => {
    const nodes = centerTabsRef.current?.querySelectorAll<HTMLElement>("[data-center-tab-id]");
    if (!nodes) return;
    for (const node of nodes) {
      if (node.dataset.centerTabId === tabId) {
        node.focus({ preventScroll: true });
        return;
      }
    }
  };

  const handleCenterTabKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    currentTabId: string,
  ) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectCenterTab(currentTabId);
      return;
    }
    if (
      e.key !== "ArrowLeft" &&
      e.key !== "ArrowRight" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
      return;
    }
    e.preventDefault();
    const ids = ["chat", ...centerTabs.tabs.map((tab) => tab.id)];
    const currentIdx = ids.indexOf(currentTabId);
    if (currentIdx < 0) return;
    let nextIdx = currentIdx;
    if (e.key === "ArrowLeft") nextIdx = (currentIdx - 1 + ids.length) % ids.length;
    else if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % ids.length;
    else if (e.key === "Home") nextIdx = 0;
    else nextIdx = ids.length - 1;
    const nextId = ids[nextIdx];
    onSelectCenterTab(nextId);
    focusCenterTab(nextId);
  };

  // Escape returns from an open file/diff tab back to chat (unless a lightbox or input handles it).
  useEffect(() => {
    if (!activeCenterTab || lightboxImg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (document.querySelector(".modal-backdrop, .md-lightbox-backdrop")) return;
      onSelectCenterTab("chat");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeCenterTab, lightboxImg, onSelectCenterTab]);

  useEffect(() => {
    if (!topic.archived) setConfirmDelete(false);
  }, [topic.archived]);

  const handleOpenFile = useCallback((ref: string) => {
    callbacksRef.current.onOpenFileTab(ref);
  }, []);

  const handleFillComposer = useCallback((text: string) => {
    updateTopicDraft(topicIdRef.current, (prev) => {
      const curr = prev.text;
      const next =
        curr && !curr.endsWith("\n") && !curr.endsWith(" ") ? `${curr}\n${text}` : `${curr}${text}`;
      return { ...prev, text: next };
    });
  }, []);

  const handleQuoteFile = useCallback((refText: string) => {
    updateTopicDraft(topicIdRef.current, (prev) => {
      const curr = prev.text;
      const sep = curr && !curr.endsWith(" ") && !curr.endsWith("\n") ? " " : "";
      return { ...prev, text: `${curr}${sep}${refText} ` };
    });
    if (hasCenterTabsRef.current) {
      callbacksRef.current.onSelectCenterTab("chat");
    }
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  }, []);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "chat") return;
      if (ev.items.length === 0) return;
      dragDepthRef.current = 0;
      setDragMode("none");
      setDropNotice("");
      if (hasCenterTabsRef.current) {
        callbacksRef.current.onSelectCenterTab("chat");
      }
      composerRef.current?.insertLocalPaths(ev.items);
      window.requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    });
  }, []);

  const pinToBottomInstant = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    ignoreScrollUntilRef.current = performance.now() + 80;
    el.scrollTop = el.scrollHeight;
  }, []);

  const handleSendWithScroll = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      const tid = topicIdRef.current;
      pendingAnchorRef.current = null;
      isPinnedBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      pinToBottomInstant();
      setTopicScrollSnapshot(
        tid,
        { atBottom: true, scrollTop: timelineRef.current?.scrollHeight ?? 0 },
        true,
      );
      await callbacksRef.current.onSend(content, attachmentIds, delivery);
    },
    [pinToBottomInstant],
  );

  const handleSendFromVisual = useCallback(
    (text: string) => {
      void handleSendWithScroll(text, []);
    },
    [handleSendWithScroll],
  );

  const handleResolveDecisionStable = useCallback((msgId: string, option: string) => {
    return callbacksRef.current.onResolveDecision(msgId, option);
  }, []);

  const handleResolveApprovalStable = useCallback(
    (
      approvalId: string,
      body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
    ) => {
      return callbacksRef.current.onResolveApproval?.(approvalId, body) ?? Promise.resolve();
    },
    [],
  );

  const handleOpenWorkStable = useCallback<OpenWork>((...args) => {
    callbacksRef.current.onOpenWork(...args);
  }, []);

  const handleSelectTopicStable = useCallback((tid: string) => {
    callbacksRef.current.onSelectTopic?.(tid);
  }, []);

  const handleRequestHarnessLoginStable = useCallback((req: HarnessLoginRequest) => {
    callbacksRef.current.onRequestHarnessLogin?.(req);
  }, []);

  const detectDragMode = (dt: DataTransfer): "none" | "files" | "ref" => {
    const types = Array.from(dt.types);
    if (types.includes(CLOWDER_FILE_REF_MIME)) return "ref";
    if (types.includes("Files")) return "files";
    return "none";
  };

  useEffect(() => {
    if (repoMenuMode !== "summary") return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (repoMenuRef.current && !repoMenuRef.current.contains(target)) {
        setRepoMenuMode("closed");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setRepoMenuMode("closed");
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [repoMenuMode]);

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== topic.title) {
      onRenameTopic(trimmed);
    } else {
      setTitleDraft(topic.title);
    }
    setEditingTitle(false);
  };

  const flashCopiedMsg = useCallback((msgId: string) => {
    setCopiedMsgId(msgId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMsgId((curr) => (curr === msgId ? null : curr));
    }, 1200);
  }, []);

  const handleCopyContent = useCallback(
    (msgId: string, text: string) => {
      void writeTextToClipboard(text).then((ok) => {
        if (ok) flashCopiedMsg(msgId);
      });
    },
    [flashCopiedMsg],
  );

  const handleCopyUserMessage = useCallback(
    (m: Message) => {
      const mode = getUserPrimaryCopyMode(m.content, m.attachments);
      if (mode === "none") return;
      void (async () => {
        let ok = false;
        if (mode === "single-image" && m.attachments?.[0]?.url) {
          try {
            ok = await copyImageUrlToClipboard(m.attachments[0].url);
          } catch {
            ok = false;
          }
        }
        if (!ok) {
          const text = formatUserMessageCopyText(m.content, m.attachments);
          ok = await writeTextToClipboard(text);
        }
        if (ok) flashCopiedMsg(m.id);
      })();
    },
    [flashCopiedMsg],
  );

  const handleReuseUserMessage = useCallback(
    (m: Message) => {
      if (m.content.trim()) {
        handleFillComposer(m.content);
      }
      const atts = m.attachments ?? [];
      if (atts.length > 0) {
        void fetchAttachmentsAsFiles(atts).then(({ files, fallbackPaths }) => {
          if (files.length > 0) {
            composerRef.current?.addFiles(files);
          }
          if (fallbackPaths.length > 0) {
            composerRef.current?.insertLocalPaths(fallbackPaths);
          }
          composerRef.current?.focus();
        });
      } else {
        composerRef.current?.focus();
      }
    },
    [handleFillComposer],
  );

  const orderedMessages = useMemo(() => sortTimelineMessages(messages), [messages]);
  const lastOrderedMessage = orderedMessages[orderedMessages.length - 1];
  const { items: timelineItems, redirects } = useMemo(() => groupTimelineItems(orderedMessages), [orderedMessages]);
  const timelineItemsRef = useRef(timelineItems);
  timelineItemsRef.current = timelineItems;

  const activeWindowCount =
    windowState.topicId === topic.id ? windowState.count : HISTORY_WINDOW_INITIAL;
  const { startIndex: visibleStartIndex, hiddenCount } = computeWindowBounds(
    timelineItems.length,
    activeWindowCount,
  );
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? timelineItems.slice(visibleStartIndex) : timelineItems),
    [timelineItems, hiddenCount, visibleStartIndex],
  );
  const visibleStartIndexRef = useRef(visibleStartIndex);
  visibleStartIndexRef.current = visibleStartIndex;
  const activeWindowCountRef = useRef(activeWindowCount);
  activeWindowCountRef.current = activeWindowCount;

  const executeDomJump = useCallback((targetId: string, behavior: ScrollBehavior) => {
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`msg-${targetId}`);
      if (!el) return;
      const parentDetails = el.closest("details");
      if (parentDetails && !parentDetails.open) {
        parentDetails.open = true;
      }
      pendingAnchorRef.current = null;
      isPinnedBottomRef.current = false;
      el.scrollIntoView({ behavior, block: "center" });
      setHighlightedMsgId(null);
      window.requestAnimationFrame(() => {
        setHighlightedMsgId(targetId);
      });
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedMsgId((curr) => (curr === targetId ? null : curr));
      }, 1600);
    });
  }, []);

  const handleJumpToMessage = useCallback(
    (targetId: string, behavior: ScrollBehavior = "smooth") => {
      if (hasCenterTabsRef.current) {
        callbacksRef.current.onSelectCenterTab("chat");
      }
      const items = timelineItemsRef.current;
      const idx = findTimelineItemIndex(items, targetId);
      const needed = computeExpandedWindowCount(items.length, activeWindowCountRef.current, idx);
      if (needed !== null) {
        pendingJumpRef.current = { topicId: topicIdRef.current, targetId, behavior };
        setWindowState({ topicId: topicIdRef.current, count: needed });
        return;
      }
      executeDomJump(targetId, behavior);
    },
    [executeDomJump],
  );

  const handleLoadEarlier = useCallback(() => {
    const el = timelineRef.current;
    if (!el || pendingPrependRef.current) return;
    const total = timelineItemsRef.current.length;
    const cur = activeWindowCountRef.current;
    if (cur >= total) return;
    pendingPrependRef.current = {
      topicId: topicIdRef.current,
      prevScrollHeight: el.scrollHeight,
      prevScrollTop: el.scrollTop,
    };
    setWindowState({
      topicId: topicIdRef.current,
      count: Math.min(total, cur + HISTORY_WINDOW_STEP),
    });
  }, []);

  const handleJumpToBottom = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    pendingAnchorRef.current = null;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    smoothToBottomUntilRef.current = performance.now() + 1500;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setTopicScrollSnapshot(topic.id, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [topic.id]);

  const handleUserScrollIntent = useCallback(() => {
    pendingAnchorRef.current = null;
    ignoreScrollUntilRef.current = 0;
    smoothToBottomUntilRef.current = 0;
  }, []);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    if (restoredTopicIdRef.current !== topic.id) return;
    const now = performance.now();
    if (now < ignoreScrollUntilRef.current) return;

    const dist = distanceFromBottom(el);
    const nearBottom = dist <= BOTTOM_PIN_THRESHOLD;
    if (smoothToBottomUntilRef.current > 0) {
      if (nearBottom || now >= smoothToBottomUntilRef.current) {
        smoothToBottomUntilRef.current = 0;
      } else {
        return;
      }
    }

    isPinnedBottomRef.current = nearBottom;
    setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    if (nearBottom) {
      setHasUnreadBelow(false);
    }

    const snap = captureTimelineSnapshot(el, timelineInnerRef.current);
    setTopicScrollSnapshot(topic.id, snap, false);
    if (persistScrollTimerRef.current === null) {
      persistScrollTimerRef.current = window.setTimeout(() => {
        persistScrollTimerRef.current = null;
        flushTopicScrollSnapshots();
      }, 150);
    }
  }, [topic.id]);

  useEffect(() => {
    setTitleDraft(topic.title);
  }, [topic.id, topic.title]);

  // Keep the top history boundary stable when new messages arrive while viewing scrolled-up history.
  useLayoutEffect(() => {
    const prev = prevTimelineInfoRef.current;
    if (prev.topicId !== topic.id) {
      prevTimelineInfoRef.current = { topicId: topic.id, len: timelineItems.length };
      return;
    }
    if (messagesLoaded && prev.len > 0 && timelineItems.length > prev.len) {
      const delta = timelineItems.length - prev.len;
      if (activeWindowCountRef.current < prev.len) {
        setWindowState((curr) => {
          const curCount = curr.topicId === topic.id ? curr.count : HISTORY_WINDOW_INITIAL;
          return { topicId: topic.id, count: curCount + delta };
        });
      }
    }
    if (messagesLoaded) {
      prevTimelineInfoRef.current = { topicId: topic.id, len: timelineItems.length };
    }
  }, [topic.id, messagesLoaded, timelineItems.length]);

  // Preserve exact pixel scroll offset right after prepending older history items.
  useLayoutEffect(() => {
    const prepend = pendingPrependRef.current;
    if (!prepend || prepend.topicId !== topic.id) return;
    pendingPrependRef.current = null;
    const el = timelineRef.current;
    if (!el) return;
    const delta = el.scrollHeight - prepend.prevScrollHeight;
    if (delta > 0) {
      ignoreScrollUntilRef.current = performance.now() + 80;
      el.scrollTop = prepend.prevScrollTop + delta;
    }
  }, [topic.id, visibleItems.length]);

  // Complete a deferred jump once the target message has been mounted into the window.
  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || pending.topicId !== topic.id) return;
    if (!document.getElementById(`msg-${pending.targetId}`)) return;
    pendingJumpRef.current = null;
    executeDomJump(pending.targetId, pending.behavior);
  }, [topic.id, visibleItems.length, executeDomJump]);

  // Auto-load earlier history when scrolling near the top gate.
  useEffect(() => {
    const gate = historyGateRef.current;
    const root = timelineRef.current;
    if (!gate || !root || hiddenCount <= 0 || typeof IntersectionObserver === "undefined") {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (restoredTopicIdRef.current !== topic.id) return;
        handleLoadEarlier();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    io.observe(gate);
    return () => io.disconnect();
  }, [topic.id, hiddenCount, handleLoadEarlier]);

  // Flush the outgoing topic's already-captured scroll snapshot (DOM has already committed
  // the incoming topic by the time layout cleanup runs, so never re-read DOM here).
  useLayoutEffect(() => {
    return () => {
      if (persistScrollTimerRef.current !== null) {
        window.clearTimeout(persistScrollTimerRef.current);
        persistScrollTimerRef.current = null;
      }
      flushTopicScrollSnapshots();
      restoredTopicIdRef.current = null;
      pendingAnchorRef.current = null;
      pendingPrependRef.current = null;
      pendingJumpRef.current = null;
      smoothToBottomUntilRef.current = 0;
    };
  }, [topic.id]);

  // Flush the active topic's reading position before reload/tab close/backgrounding.
  useEffect(() => {
    const persistCurrent = () => {
      const el = timelineRef.current;
      if (!el || restoredTopicIdRef.current !== topic.id) return;
      const snap = captureTimelineSnapshot(el, timelineInnerRef.current);
      setTopicScrollSnapshot(topic.id, snap, true);
    };
    const onVisChange = () => {
      if (document.visibilityState === "hidden") persistCurrent();
    };
    window.addEventListener("pagehide", persistCurrent);
    window.addEventListener("beforeunload", persistCurrent);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("pagehide", persistCurrent);
      window.removeEventListener("beforeunload", persistCurrent);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [topic.id]);

  // Restore saved scroll position (or jump straight to bottom on first visit) before paint.
  useLayoutEffect(() => {
    if (!messagesLoaded) return;
    if (restoredTopicIdRef.current === topic.id) return;
    const el = timelineRef.current;
    if (!el) return;

    const saved = getTopicScrollSnapshot(topic.id);
    const neededAnchorId =
      focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (neededAnchorId) {
      const idx = findTimelineItemIndex(timelineItems, neededAnchorId);
      const needed = computeExpandedWindowCount(timelineItems.length, activeWindowCount, idx);
      if (needed !== null) {
        setWindowState({ topicId: topic.id, count: needed });
        return;
      }
    }

    restoredTopicIdRef.current = topic.id;
    prevMessageCountRef.current = orderedMessages.length;

    if (focusMessageId) {
      isPinnedBottomRef.current = false;
      pendingAnchorRef.current = null;
      return;
    }

    if (!saved || saved.atBottom) {
      isPinnedBottomRef.current = true;
      pendingAnchorRef.current = null;
      pinToBottomInstant();
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      return;
    }

    isPinnedBottomRef.current = false;
    ignoreScrollUntilRef.current = performance.now() + 100;
    let anchored = false;
    if (saved.anchorId !== undefined && saved.anchorOffset !== undefined) {
      anchored = applyTimelineAnchor(el, timelineInnerRef.current, saved.anchorId, saved.anchorOffset);
      if (anchored) {
        pendingAnchorRef.current = {
          topicId: topic.id,
          anchorId: saved.anchorId,
          anchorOffset: saved.anchorOffset,
          until: performance.now() + ANCHOR_SETTLE_MS,
        };
      }
    }
    if (!anchored) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(saved.scrollTop, maxTop);
      pendingAnchorRef.current = null;
    }

    const dist = distanceFromBottom(el);
    if (dist <= BOTTOM_PIN_THRESHOLD) {
      isPinnedBottomRef.current = true;
      setShowJumpToBottom(false);
    } else {
      setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    }
    setHasUnreadBelow(false);
  }, [
    topic.id,
    messagesLoaded,
    focusMessageId,
    orderedMessages.length,
    timelineItems,
    visibleStartIndex,
    pinToBottomInstant,
  ]);

  // Keep pinned to bottom (or stabilize restored anchor during async media/diagram layout).
  useEffect(() => {
    const inner = timelineInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = timelineRef.current;
      if (!el || restoredTopicIdRef.current !== topic.id) return;

      if (isPinnedBottomRef.current) {
        pinToBottomInstant();
        return;
      }

      const anchor = pendingAnchorRef.current;
      if (anchor && anchor.topicId === topic.id) {
        if (performance.now() <= anchor.until) {
          ignoreScrollUntilRef.current = performance.now() + 80;
          applyTimelineAnchor(el, inner, anchor.anchorId, anchor.anchorOffset);
        } else {
          pendingAnchorRef.current = null;
        }
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [topic.id, pinToBottomInstant]);

  // Handle explicit search/work jump target.
  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (!orderedMessages.some((m) => m.id === focusMessageId)) return;
    const raf = window.requestAnimationFrame(() => {
      handleJumpToMessage(redirects.get(focusMessageId) ?? focusMessageId, "auto");
      onFocusMessageHandled?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusMessageId, messagesLoaded, orderedMessages, redirects, handleJumpToMessage, onFocusMessageHandled]);

  // Follow newly arriving messages only when already pinned to bottom; otherwise surface a quiet indicator.
  useEffect(() => {
    if (!messagesLoaded || restoredTopicIdRef.current !== topic.id) return;
    if (orderedMessages.length > prevMessageCountRef.current) {
      if (isPinnedBottomRef.current) {
        pinToBottomInstant();
      } else if (lastOrderedMessage && lastOrderedMessage.channel !== "dm") {
        setHasUnreadBelow(true);
      }
    }
    prevMessageCountRef.current = orderedMessages.length;
  }, [
    orderedMessages.length,
    lastOrderedMessage?.id,
    lastOrderedMessage?.channel,
    topic.id,
    messagesLoaded,
    pinToBottomInstant,
  ]);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentRuntimeMetaById = useMemo(() => {
    const map = new Map<
      string,
      {
        line: string;
        modelBadge: string;
        effortBadge: string;
        effortTier: EffortTier | null;
        effortOverridden: boolean;
      }
    >();
    for (const a of agents) {
      const ov = topic.agentEfforts?.[a.id];
      const display = resolveAgentRuntimeDisplay(a, harnesses, ov);
      const formatted = resolveFormattedAgentRuntime(a, harnesses, ov);
      map.set(a.id, {
        line: formatted.fullText,
        modelBadge: display.modelShortLabel,
        effortBadge: display.effortLabel,
        effortTier: display.effortTier,
        effortOverridden: display.effortSource === "topic",
      });
    }
    return map;
  }, [agents, harnesses, topic.agentEfforts]);
  const worksById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const messageById = useMemo(
    () => new Map(orderedMessages.map((m) => [m.id, m])),
    [orderedMessages],
  );
  const st = STATUS_META[topic.status] ?? STATUS_META.idle;
  const statusDismissible = topic.status === "needs_reply" || topic.status === "error";
  const workingAgents = useMemo<Agent[]>(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (id: string | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    };
    for (const id of activeAgents) add(id);
    for (const m of orderedMessages) {
      if (m.status === "streaming" && m.agentId) add(m.agentId);
    }
    return ids.map((id) => {
      const found = agentMap.get(id);
      if (found) return found;
      const streamMsg = orderedMessages.find((m) => m.status === "streaming" && m.agentId === id);
      return {
        id,
        displayName: streamMsg?.senderName ?? id,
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
      };
    });
  }, [activeAgents, orderedMessages, agentMap]);
  const lastStreamingPublicMsg = useMemo(() => {
    for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
      const m = orderedMessages[i];
      if (m.status === "streaming" && m.channel !== "dm") return m;
    }
    return null;
  }, [orderedMessages]);
  const endlessRetrying = Boolean(
    topic.endlessMode &&
      lastStreamingPublicMsg?.toolEvents?.some(
        (ev) => ev.type === "tool_use" && ev.status === "pending" && ev.toolName === "自动重试",
      ),
  );
  const hasGitWorktrees = useMemo(
    () => worktreeRepos.some((r) => r.isGitRepo && r.worktrees.length > 0),
    [worktreeRepos],
  );
  const showLiveCapsule = hasGitWorktrees || topic.status === "working" || workingAgents.length > 0;
  const topicRelations = useMemo(
    () => computeTopicRelations(topic, allTopics),
    [topic, allTopics],
  );
  const parentRelation = useMemo(
    () => topicRelations.find((r) => r.role === "parent") ?? null,
    [topicRelations],
  );
  const spawnedByMessage = useMemo(() => {
    const map = new Map<string, Topic[]>();
    for (const t of allTopics) {
      if (t.archived) continue;
      if (t.sourceTopicId === topic.id && t.sourceMessageId) {
        const arr = map.get(t.sourceMessageId);
        if (arr) arr.push(t);
        else map.set(t.sourceMessageId, [t]);
      }
    }
    return map;
  }, [allTopics, topic.id]);

  const handleSpawnFromMessage = useCallback(
    (msg: Message) => {
      if (!onSpawnSubtopic) return;
      const snippet = msg.content
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`[\]()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      const title = snippet ? snippet : `${topic.title.slice(0, 10)} · 子话题`;
      void onSpawnSubtopic({ title, sourceMessageId: msg.id });
    },
    [onSpawnSubtopic, topic.title],
  );

  const primaryProject = topic.projects[0] ?? null;
  const extraRepoCount = Math.max(0, topic.projects.length - 1);
  const attachedPaths = useMemo(() => topic.projects.map((p) => p.path), [topic.projects]);
  const chatRightInset = sceneOpen ? sceneOverlayInset : 0;

  return (
    <section
      ref={chatColRef}
      className="chat-col"
      style={
        chatRightInset > 0
          ? ({ "--scene-overlay-inset": `${chatRightInset}px` } as CSSProperties)
          : undefined
      }
      data-file-drop-target="chat"
      onDragEnter={(e) => {
        const mode = detectDragMode(e.dataTransfer);
        if (mode === "none") return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragMode(mode);
      }}
      onDragOver={(e) => {
        const mode = detectDragMode(e.dataTransfer);
        if (mode === "none") return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        const mode = detectDragMode(e.dataTransfer);
        if (mode === "none") return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragMode("none");
      }}
      onDrop={(e) => {
        const mode = detectDragMode(e.dataTransfer);
        if (mode === "none") return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragMode("none");
        if (mode === "ref") {
          const refText = e.dataTransfer.getData(CLOWDER_FILE_REF_MIME);
          if (refText) handleQuoteFile(refText);
          return;
        }
        // In the native desktop app, Wails delivers real local paths via WindowFilesDropped.
        if (supportsDesktopFileDrop()) {
          return;
        }
        const { files, skippedDirs } = extractDroppedFiles(e.dataTransfer);
        if (skippedDirs > 0) {
          setDropNotice("浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入");
        }
        if (files.length > 0) {
          composerRef.current?.addFiles(files);
        }
      }}
    >
      <header
        className={`chat-topbar${!sceneOpen ? " is-scene-closed" : ""}`}
        style={chatRightInset > 0 ? { paddingRight: `${18 + chatRightInset}px` } : undefined}
      >
        <div className="chat-topbar-left">
          {hasCenterTabs ? (
            <div
              className="center-tabs"
              ref={centerTabsRef}
              role="tablist"
              aria-label="主区视图标签"
              onWheel={(e) => {
                const strip = centerTabsRef.current;
                if (!strip || strip.scrollWidth <= strip.clientWidth) return;
                if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                  strip.scrollLeft += e.deltaY;
                }
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={centerTabs.activeTabId === "chat"}
                tabIndex={centerTabs.activeTabId === "chat" ? 0 : -1}
                data-center-tab-id="chat"
                className={`center-tab${centerTabs.activeTabId === "chat" ? " is-active" : ""}`}
                title={
                  primaryProject
                    ? `${primaryProject.name} / ${topic.title}`
                    : topic.title
                }
                onClick={() => onSelectCenterTab("chat")}
                onKeyDown={(e) => handleCenterTabKeyDown(e, "chat")}
              >
                <MessageSquare size={13.5} strokeWidth={1.85} className="center-tab-ico" />
                <span className="center-tab-name">对话</span>
              </button>

              {centerTabs.tabs.map((tab) => {
                const isActive = centerTabs.activeTabId === tab.id;
                const pinned = isTabPinned(tab);
                const fullTooltip =
                  tab.kind === "diff"
                    ? `${tab.repoName}/${tab.relPath}（Git 更改）`
                    : tab.fileRef;
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    tabIndex={isActive ? 0 : -1}
                    aria-selected={isActive}
                    data-center-tab-id={tab.id}
                    className={`center-tab${isActive ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}
                    title={fullTooltip}
                    onClick={() => onSelectCenterTab(tab.id)}
                    onContextMenu={(e) => {
                      const targetRef =
                        tab.kind === "diff"
                          ? `${tab.repoPath.replace(/[\\/]+$/, "")}/${tab.relPath}`
                          : tab.fileRef;
                      fileActions?.openContextMenu(e, {
                        fileRef: targetRef,
                        label: tab.title,
                        hideOpenInTab: isActive && tab.kind === "file",
                      });
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        if (!pinned) onCloseCenterTab(tab.id);
                      }
                    }}
                    onKeyDown={(e) => handleCenterTabKeyDown(e, tab.id)}
                  >
                    {tab.kind === "diff" ? (
                      <FileDiff size={13.5} strokeWidth={1.85} className="center-tab-ico is-diff" />
                    ) : (
                      <FileTypeIcon name={tab.title} size={14} />
                    )}
                    <span className="center-tab-name">{tab.title}</span>
                    <button
                      type="button"
                      className="center-tab-close"
                      style={{
                        marginRight: pinned ? -4 : -2,
                        color: pinned ? "var(--amber)" : undefined,
                      }}
                      title={pinned ? "取消固定" : "固定标签"}
                      aria-label={pinned ? `取消固定 ${tab.title}` : `固定 ${tab.title}`}
                      aria-pressed={pinned}
                      onAuxClick={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleCenterTabPin(tab.id);
                      }}
                    >
                      <Pin size={11} fill={pinned ? "currentColor" : "none"} />
                    </button>
                    {!pinned && (
                      <button
                        type="button"
                        className="center-tab-close"
                        title="关闭标签"
                        aria-label={`关闭 ${tab.title}`}
                        onAuxClick={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseCenterTab(tab.id);
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : isCompanionTopic && companionMainAgent ? (
            <div className="comp-topbar-left" ref={mainCatPopRef}>
              <button
                type="button"
                className="comp-maincat-btn"
                title="点击切换日常主猫"
                onClick={() => setMainCatPopOpen((v) => !v)}
              >
                <AgentAvatar agent={companionMainAgent} size={AVATAR_SIZE.control} />
                <span className="comp-maincat-title">
                  {companionMainAgent.displayName} · 日常
                </span>
                <ChevronDown size={13} />
              </button>
              <span className="comp-topbar-status">
                <span
                  className={`comp-topbar-dot${companionSnapshot?.organizing ? " is-busy" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {companionSnapshot?.organizing
                    ? "正在整理…"
                    : companionSnapshot?.config.lastOrganizedAt
                      ? `已整理`
                      : "自动整理已开启"}
                </span>
              </span>
              {mainCatPopOpen && onSwitchCompanionMainCat && (
                <div className="comp-maincat-pop" role="menu" aria-label="选择日常主猫">
                  <div className="comp-maincat-pop-title">选择日常主猫</div>
                  {agents.map((ag) => {
                    const active = ag.id === companionMainAgent.id;
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        className={`comp-maincat-pop-row${active ? " is-active" : ""}`}
                        onClick={() => {
                          setMainCatPopOpen(false);
                          if (!active) void onSwitchCompanionMainCat(ag.id);
                        }}
                      >
                        <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                        <span>{ag.displayName}</span>
                        <span className="comp-maincat-pop-role">
                          {active ? "当前主猫" : ag.adapter}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="crumb-wrap">
            <div className="crumb-repo-wrap" ref={repoMenuRef}>
              <button
                type="button"
                className={`crumb-repo-btn${repoMenuMode !== "closed" ? " is-open" : ""}`}
                title={
                  primaryProject
                    ? `主目录：${primaryProject.path}（点击查看或附挂参考目录）`
                    : "当前未关联目录（点击挂载工作目录）"
                }
                onClick={() => {
                  setRepoMenuMode((m) => (m === "closed" ? "summary" : "closed"));
                }}
              >
                <Folder
                  size={13}
                  color={primaryProject ? "var(--blue)" : "var(--ink-3)"}
                  style={{ flexShrink: 0 }}
                />
                {primaryProject ? (
                  <>
                    <span className="crumb-repo-name">{primaryProject.name}</span>
                    {extraRepoCount > 0 && (
                      <span className="crumb-extra">+{extraRepoCount}</span>
                    )}
                  </>
                ) : (
                  <span className="crumb-extra">纯讨论</span>
                )}
              </button>

              {repoMenuMode === "summary" && (
                <div className="crumb-popover">
                  <div className="crumb-pop-head">
                    <span>工作目录 ({topic.projects.length})</span>
                    <button
                      type="button"
                      className="crumb-pop-link"
                      onClick={() => {
                        setRepoMenuMode("closed");
                        onOpenFilesPanel(false);
                      }}
                    >
                      打开文件树
                    </button>
                  </div>

                  {topic.projects.length === 0 ? (
                    <div className="crumb-pop-empty">
                      当前为纯讨论话题，尚未关联本地目录
                    </div>
                  ) : (
                    topic.projects.map((repo, idx) => {
                      const isPrimary = idx === 0;
                      return (
                        <div
                          key={repo.id}
                          className="crumb-pop-row"
                          onClick={() => {
                            setRepoMenuMode("closed");
                            onOpenFilesPanel(false);
                          }}
                        >
                          <Folder
                            size={14}
                            style={{
                              color: isPrimary ? "var(--blue)" : "var(--ink-2)",
                              flexShrink: 0,
                            }}
                          />
                          <div className="crumb-pop-main">
                            <span className="crumb-pop-name">{repo.name}</span>
                            <span className="crumb-pop-path" title={repo.path}>
                              {shortenHomePath(repo.path)}
                            </span>
                          </div>
                          {isPrimary ? (
                            <span
                              className="repo-role-badge is-primary"
                              title="主工作目录（Agent 默认在此目录运行）"
                            >
                              主目录
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="repo-role-badge is-ref is-clickable"
                              title="点击设为主目录"
                              onClick={(e) => {
                                e.stopPropagation();
                                void onSetPrimaryProject(repo.id);
                              }}
                            >
                              参考
                            </button>
                          )}
                          {!isPrimary && (
                            <button
                              type="button"
                              className="crumb-pop-rm"
                              title="卸载此参考目录"
                              onClick={(e) => {
                                e.stopPropagation();
                                void onRemoveProject(repo.id);
                              }}
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}

                  <div className="crumb-pop-divider" />
                  <button
                    type="button"
                    className="crumb-pop-action"
                    onClick={() => setRepoMenuMode("picker")}
                  >
                    <FolderPlus size={14} />
                    <span>{topic.projects.length === 0 ? "挂载工作目录…" : "附挂参考目录…"}</span>
                  </button>
                </div>
              )}

              {repoMenuMode === "picker" && (
                <FolderPickerPopover
                  projects={projects}
                  selectedPaths={attachedPaths}
                  disabledPaths={attachedPaths}
                  onSelectProject={async (p) => {
                    await onAttachRefProject(p.id);
                  }}
                  onSelectPath={async (dirPath) => {
                    await onAttachRefPath(dirPath);
                  }}
                  onClose={() => setRepoMenuMode("closed")}
                />
              )}
            </div>

            <span className="crumb-sep" aria-hidden="true">/</span>

            {parentRelation && onSelectTopic && (
              <>
                <button
                  type="button"
                  className="crumb-parent-btn"
                  title={`回到上级话题「${parentRelation.topic.title}」`}
                  onClick={() => onSelectTopic(parentRelation.topic.id)}
                >
                  {parentRelation.topic.title}
                </button>
                <span className="crumb-sep" aria-hidden="true">/</span>
              </>
            )}

            {editingTitle ? (
              <input
                ref={titleInputRef}
                className="title-input is-editing"
                value={titleDraft}
                aria-label="话题标题"
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitTitle}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitTitle();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setTitleDraft(topic.title);
                    setEditingTitle(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="title-btn"
                title="点击重命名话题"
                onClick={() => {
                  setTitleDraft(topic.title);
                  setEditingTitle(true);
                }}
              >
                {topic.title}
              </button>
            )}
          </div>
          )}
        </div>

        <div className="chat-topbar-right">
          {isCompanionTopic ? (
            <button
              type="button"
              className={`icon-btn${sceneOpen ? " is-active" : ""}`}
              title={sceneOpen ? "收起右侧记忆与挂念" : "展开右侧记忆与挂念"}
              aria-label={sceneOpen ? "收起右侧记忆与挂念" : "展开右侧记忆与挂念"}
              onClick={onToggleScene}
            >
              <PanelRight size={15} strokeWidth={1.7} />
            </button>
          ) : (
            <>
          <LeadRoster
            topicId={topic.id}
            agents={agents}
            harnesses={harnesses}
            agentEfforts={topic.agentEfforts}
            leadAgentId={topic.leadAgentId}
            endlessMode={Boolean(topic.endlessMode)}
            endlessRounds={topic.endlessRounds ?? 0}
            endlessRetrying={endlessRetrying}
            endlessGoal={topic.endlessGoal ?? ""}
            endlessGoalSource={topic.endlessGoalSource ?? ""}
            placement="topbar"
            onSelect={onSetLeadAgent}
            onToggleEndless={onToggleEndless}
            onSaveEndlessGoal={onSaveEndlessGoal}
          />
          {(agents.some((a) => isAgentReady(a)) || Boolean(topic.leadAgentId)) &&
            (statusDismissible || showLiveCapsule || !sceneOpen) && (
              <span className="topbar-divider" aria-hidden="true" />
            )}
          {statusDismissible && (
            <button
              type="button"
              className="status-tag is-dismissible"
              style={{ background: st.tint, color: st.ink }}
              title={`${topic.needsReplyNote || topic.statusNote || st.label}（点击标记已知晓，移出待我回复）`}
              onClick={() => void onDismissStatus()}
            >
              <span className="dot" style={{ background: st.color }} />
              <span>{st.label}</span>
              <X size={11} className="status-tag-dismiss" />
            </button>
          )}
          {onSetTopicTags && onSpawnSubtopic && onSelectTopic && (
            <TopicTagPopover
              topic={topic}
              allTopics={allTopics}
              relations={topicRelations}
              onSetTags={onSetTopicTags}
              onSelectTopic={onSelectTopic}
              onSpawnSubtopic={onSpawnSubtopic}
            />
          )}
          <WorktreePopover
            topic={topic}
            agents={agents}
            workingAgents={workingAgents}
            isRouting={topic.status === "working" && workingAgents.length === 0}
            repos={worktreeRepos}
            loading={worktreesLoading}
            onRefresh={onRefreshWorktrees}
            onSelectTopic={(tid) => onSelectTopic?.(tid)}
            onBrowseWorktree={onBrowseWorktree}
            onQuotePath={handleQuoteFile}
            onRemoveWorktrees={onRemoveWorktrees}
            onJumpStreaming={
              lastStreamingPublicMsg
                ? () => handleJumpToMessage(lastStreamingPublicMsg.id)
                : undefined
            }
          />
          {!sceneOpen && (
            <button
              type="button"
              className="icon-btn"
              title="展开文件面板"
              aria-label="展开文件面板"
              onClick={onToggleScene}
            >
              <PanelRight size={15} strokeWidth={1.7} />
            </button>
          )}
            </>
          )}
        </div>
      </header>

      {activeCenterTab && (
        <CenterTabViewer
          key={activeCenterTab.id}
          topicId={topic.id}
          tab={activeCenterTab}
          agents={agents}
          onOpenFile={handleOpenFile}
          onQuoteFile={handleQuoteFile}
          onOpenWork={onOpenWork}
        />
      )}

      {topic.archived && (
        <div className={`archived-banner${activeCenterTab ? " is-hidden-by-tab" : ""}`} role="status">
          <div className="archived-banner-text">
            <Archive size={13} className="archived-banner-icon" />
            <span>此话题已归档，仅隐藏于侧边栏；发送消息会自动恢复</span>
          </div>
          <div className="archived-banner-actions">
            {confirmDelete ? (
              <>
                <span className="archived-delete-warn">彻底删除后无法恢复？</span>
                <button
                  type="button"
                  className="archived-banner-btn is-danger"
                  onClick={() => void onDeleteTopicPermanently?.()}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  className="archived-banner-btn"
                  onClick={() => setConfirmDelete(false)}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="archived-banner-btn is-primary"
                  onClick={() => void onUnarchiveTopic?.()}
                >
                  <ArchiveRestore size={12.5} />
                  <span>恢复到列表</span>
                </button>
                <button
                  type="button"
                  className="archived-banner-btn is-muted-danger"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={12} />
                  <span>彻底删除</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      <div className={`timeline-stage${activeCenterTab ? " is-hidden-by-tab" : ""}`}>
        <div
          className="timeline"
          ref={timelineRef}
          onScroll={handleTimelineScroll}
          onWheel={handleUserScrollIntent}
          onTouchStart={handleUserScrollIntent}
          onPointerDown={handleUserScrollIntent}
          onKeyDown={handleUserScrollIntent}
        >
          <div className="timeline-inner" ref={timelineInnerRef}>
            {messagesLoaded && messages.length === 0 && (
              <div className="empty-state">
              <h2>{styleCopy.emptyTopicTitle}</h2>
              <p>
                直接描述需求，或用{" "}
                {agents
                  .filter((a) => isAgentReady(a))
                  .slice(0, 3)
                  .map((a, idx) => (
                    <span key={a.id}>
                      {idx > 0 ? " / " : ""}
                      <code>@{a.name}</code>
                    </span>
                  ))}{" "}
                {styleCopy.emptyTopicHintSuffix}
              </p>
            </div>
          )}

          {hiddenCount > 0 && (
            <div className="timeline-history-gate" ref={historyGateRef}>
              <button
                type="button"
                className="timeline-history-btn"
                onClick={handleLoadEarlier}
              >
                还有 {hiddenCount} 条更早记录 · 点击或向上滚动加载
              </button>
            </div>
          )}

          {visibleItems.map((item, itemIdx) => {
            if (item.kind === "dm_group") {
              const highlightedDmId =
                highlightedMsgId && item.messages.some((dm) => dm.id === highlightedMsgId)
                  ? highlightedMsgId
                  : null;
              return (
                <TimelineDmGroupRow
                  key={item.id}
                  groupId={item.id}
                  messages={item.messages}
                  topicId={topic.id}
                  agents={agents}
                  agentMap={agentMap}
                  highlightedDmId={highlightedDmId}
                  onOpenFile={handleOpenFile}
                  onFillComposer={handleFillComposer}
                  onSelectTopic={onSelectTopic ? handleSelectTopicStable : undefined}
                />
              );
            }

            const m = item.message;
            const triggerMsg = m.triggerMessageId ? messageById.get(m.triggerMessageId) : undefined;
            const absIdx = visibleStartIndex + itemIdx;
            const prevTimelineItem = absIdx > 0 ? timelineItems[absIdx - 1] : undefined;
            const directlyFollowsTrigger = Boolean(
              triggerMsg &&
                prevTimelineItem &&
                prevTimelineItem.kind === "message" &&
                prevTimelineItem.message.id === triggerMsg.id,
            );
            const isLead = Boolean(m.agentId && topic.leadAgentId && m.agentId === topic.leadAgentId);
            return (
              <TimelineMessageRow
                key={m.id}
                message={m}
                topicId={topic.id}
                agents={agents}
                agentMap={agentMap}
                runtimeModelLine={m.agentId ? agentRuntimeMetaById.get(m.agentId)?.line : undefined}
                runtimeModelBadge={m.agentId ? agentRuntimeMetaById.get(m.agentId)?.modelBadge : undefined}
                runtimeEffortBadge={m.agentId ? agentRuntimeMetaById.get(m.agentId)?.effortBadge : undefined}
                runtimeEffortTier={m.agentId ? agentRuntimeMetaById.get(m.agentId)?.effortTier : null}
                runtimeEffortOverridden={
                  m.agentId ? agentRuntimeMetaById.get(m.agentId)?.effortOverridden : false
                }
                workRefs={item.workRefs}
                worksById={item.workRefs ? worksById : undefined}
                triggerMsg={triggerMsg}
                directlyFollowsTrigger={directlyFollowsTrigger}
                isLead={isLead}
                isHighlighted={highlightedMsgId === m.id}
                isCopied={copiedMsgId === m.id}
                canRequestLogin={Boolean(onRequestHarnessLogin)}
                onOpenFile={handleOpenFile}
                onFillComposer={handleFillComposer}
                onSendFromVisual={handleSendFromVisual}
                onCopyContent={handleCopyContent}
                onCopyUserMessage={handleCopyUserMessage}
                onReuseUserMessage={handleReuseUserMessage}
                onJumpToMessage={handleJumpToMessage}
                onResolveDecision={handleResolveDecisionStable}
                approval={m.approvalId ? approvalsById?.get(m.approvalId) : undefined}
                onResolveApproval={onResolveApproval ? handleResolveApprovalStable : undefined}
                onOpenWork={handleOpenWorkStable}
                onOpenLightbox={setLightboxImg}
                onRequestHarnessLogin={onRequestHarnessLogin ? handleRequestHarnessLoginStable : undefined}
                spawnedTopics={spawnedByMessage.get(m.id)}
                onSpawnFromMessage={onSpawnSubtopic ? handleSpawnFromMessage : undefined}
                onSelectTopic={onSelectTopic}
              />
            );
          })}
        </div>
      </div>

      {(showJumpToBottom || hasUnreadBelow) && (
        <button
          type="button"
          className={`jump-bottom-btn${hasUnreadBelow ? " has-new" : ""}`}
          title="回到底部"
          aria-label={hasUnreadBelow ? "有新消息，点击回到底部" : "回到底部"}
          onClick={handleJumpToBottom}
        >
          {hasUnreadBelow && <span className="jump-bottom-dot" aria-hidden="true" />}
          <ArrowDown size={14} strokeWidth={2} />
          {hasUnreadBelow && <span>新消息</span>}
        </button>
      )}
      </div>

      <div className={activeCenterTab ? "is-hidden-by-tab" : undefined}>
        <Composer
          ref={composerRef}
          variant="chat"
          draftKey={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          routingRefreshKey={`${topic.leadAgentId}|${(topic.preferredAgentIds ?? []).join(",")}|${activeAgents.join(",")}|${(() => {
            for (let i = messages.length - 1; i >= 0; i--) {
              const m = messages[i];
              if (m.channel !== "dm") return `${m.id}:${m.status}:${messages.length}`;
            }
            return `0:${messages.length}`;
          })()}|${agents.map((a) => `${a.id}:${isAgentReady(a) ? 1 : 0}:${a.name}`).join(",")}`}
          hasProjects={topic.projects.length > 0}
          agents={agents}
          harnesses={harnesses}
          agentEfforts={topic.agentEfforts ?? {}}
          onChangeAgentEfforts={onSetAgentEfforts}
          activeAgents={activeAgents}
          endlessMode={Boolean(topic.endlessMode && topic.status === "working")}
          queue={queue}
          onQueueChange={onQueueChange}
          onSend={handleSendWithScroll}
          onCancel={onCancel}
          notice={dropNotice}
          onClearNotice={() => setDropNotice("")}
        />
      </div>

      {dragMode !== "none" && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">
            <Upload size={22} />
            <span>
              {dragMode === "ref" || supportsDesktopFileDrop()
                ? "松手插入文件路径到输入框"
                : "松手添加图片或文件到消息"}
            </span>
          </div>
        </div>
      )}

      {lightboxImg && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          fileRef={lightboxImg.fileRef}
          onOpenFile={handleOpenFile}
          onClose={() => setLightboxImg(null)}
        />
      )}
    </section>
  );
}
