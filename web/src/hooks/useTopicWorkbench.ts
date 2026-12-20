import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InboxFeedback } from "../components/ApprovalWorks";
import { makeWorkCenterTab } from "../components/CenterTabViewer";
import type { OpenWork } from "../components/MessageWorkCard";
import type { Approval, CompanionSnapshot, Topic, Work } from "../lib/api";
import {
  browserCommand,
  subscribeBrowser,
  subscribeDesktopQuickBrowserQuote,
  supportsEmbeddedBrowser,
} from "../lib/desktopBridge";
import { insertDraftInlineTokens, updateTopicDraft } from "../lib/draftStore";
import { formatQuickBrowserQuote } from "../lib/externalLink";
import { tr } from "../lib/i18n";
import { registerEmbeddedBrowser } from "../lib/openRouter";
import {
  SCENE_OVERLAY_BREAKPOINT_PX,
  SCENE_WIDTH_SPEC,
  clampPaneWidth,
} from "../lib/paneWidth";
import {
  EMPTY_TOPIC_WORKBENCH,
  closeTab,
  readWorkbenchStore,
  removeTopicWorkbench,
  returnToApproval,
  sceneWidthFromRatio,
  selectTab,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
  toggleTabPinned,
  upsertTab,
  writeTopicWorkbench,
  type PreviewTab,
  type TopicWorkbench,
  type WorkbenchTab,
} from "../lib/workbenchTabs";

export interface UseTopicWorkbenchOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  works: Work[];
  approvalsById: Map<string, Approval>;
  companion: CompanionSnapshot | null;
  viewportWidth: number;
  sceneMaxWidth: number;
  comfortableReaderWidth: number;
  defaultSceneWidthPref: number;
  onOpenSearch: () => void;
}

export function useTopicWorkbench({
  activeTopic,
  activeTopicId,
  works,
  approvalsById,
  companion,
  viewportWidth,
  sceneMaxWidth,
  comfortableReaderWidth,
  defaultSceneWidthPref,
  onOpenSearch,
}: UseTopicWorkbenchOptions) {
  const [workbenchByTopic, setWorkbenchByTopic] = useState<Record<string, TopicWorkbench>>(
    () => readWorkbenchStore(),
  );
  const workbenchByTopicRef = useRef<Record<string, TopicWorkbench>>(workbenchByTopic);
  workbenchByTopicRef.current = workbenchByTopic;

  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [revealTreeTarget, setRevealTreeTarget] = useState<{ path: string; seq: number } | null>(
    null,
  );
  const [sceneExpanded, setSceneExpanded] = useState(false);
  const [focusComposerTick, setFocusComposerTick] = useState(0);
  const [feedback, setFeedback] = useState<React.ContextType<typeof InboxFeedback>>(null);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);

  const onOpenSearchRef = useRef(onOpenSearch);
  onOpenSearchRef.current = onOpenSearch;

  const applyTopicWorkbench = useCallback(
    (
      topicId: string,
      updater: (curr: TopicWorkbench) => TopicWorkbench,
      persist = true,
    ) => {
      const existed = topicId in workbenchByTopicRef.current;
      const curr = workbenchByTopicRef.current[topicId] ?? EMPTY_TOPIC_WORKBENCH;
      const next = updater(curr);
      if (next !== curr) {
        const merged = { ...workbenchByTopicRef.current, [topicId]: next };
        workbenchByTopicRef.current = merged;
        setWorkbenchByTopic(merged);
      }
      if (persist && (next !== curr || existed)) writeTopicWorkbench(topicId, next);
    },
    [],
  );

  const selectWorkbenchTab = useCallback(
    (topicId: string, tabId?: string) => {
      applyTopicWorkbench(topicId, (curr) => selectTab(curr, tabId));
    },
    [applyTopicWorkbench],
  );

  const closeWorkbenchTab = useCallback(
    (topicId: string, tabId: string) => {
      const tab = workbenchByTopicRef.current[topicId]?.tabs.find((t) => t.id === tabId);
      if (tab?.kind === "browser" && !tab.pinned) {
        void browserCommand("destroy", tabId).catch(console.error);
      }
      applyTopicWorkbench(topicId, (curr) => closeTab(curr, tabId));
    },
    [applyTopicWorkbench],
  );

  const toggleWorkbenchTabPin = useCallback(
    (topicId: string, tabId: string) => {
      applyTopicWorkbench(topicId, (curr) => toggleTabPinned(curr, tabId));
      const tab = workbenchByTopicRef.current[topicId]?.tabs.find((t) => t.id === tabId);
      if (tab?.kind === "browser") {
        void browserCommand("state", tabId, { pinned: tab.pinned }).catch(console.error);
      }
    },
    [applyTopicWorkbench],
  );

  const removeTopicWorkbenchState = useCallback((topicId: string) => {
    if (topicId in workbenchByTopicRef.current) {
      const merged = { ...workbenchByTopicRef.current };
      for (const tab of merged[topicId].tabs) {
        if (tab.kind === "browser") {
          void browserCommand("destroy", tab.id).catch(console.error);
        }
      }
      delete merged[topicId];
      workbenchByTopicRef.current = merged;
      setWorkbenchByTopic(merged);
    }
    removeTopicWorkbench(topicId);
  }, []);

  const activeWorkbench =
    (activeTopic ? workbenchByTopic[activeTopic.id] : undefined) ??
    (activeTopicId ? workbenchByTopic[activeTopicId] : undefined) ??
    EMPTY_TOPIC_WORKBENCH;
  const sceneOpen = activeWorkbench.sceneOpen;
  const workbenchTabs = activeWorkbench.tabs;
  const activeWorkbenchTab = useMemo(
    () =>
      activeWorkbench.activeTabId
        ? workbenchTabs.find((t) => t.id === activeWorkbench.activeTabId) ?? null
        : null,
    [workbenchTabs, activeWorkbench.activeTabId],
  );

  useEffect(() => {
    setSceneExpanded(false);
  }, [activeTopicId]);

  useEffect(() => {
    if (!sceneOpen || !activeWorkbenchTab) {
      setSceneExpanded(false);
    }
  }, [sceneOpen, activeWorkbenchTab]);

  useEffect(() => {
    if (!sceneExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(".modal-backdrop, .md-lightbox-backdrop")) return;
      setSceneExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sceneExpanded]);

  const openWorkbenchTab = useCallback(
    (topicId: string, tab: WorkbenchTab) => {
      setRefPickerOpen(false);
      applyTopicWorkbench(topicId, (curr) => {
        const next = upsertTab(curr, tab);
        const vp = Math.max(1, viewportWidth);
        const comfortable = Math.min(sceneMaxWidth, Math.max(480, vp * 0.44));
        const currReaderPx = curr.sceneWidthRatio !== undefined ? curr.sceneWidthRatio * vp : 0;
        const shouldEnsureComfortable = !curr.activeTabId && currReaderPx < 400;
        const ratio =
          curr.sceneWidthRatio === undefined || shouldEnsureComfortable
            ? Math.max(curr.sceneWidthRatio ?? 0, comfortable / vp)
            : curr.sceneWidthRatio;
        return setSceneWidthRatio(next, ratio);
      });
    },
    [applyTopicWorkbench, sceneMaxWidth, viewportWidth],
  );

  const openVisualTab = useCallback(
    (tab: Extract<PreviewTab, { kind: "visual" }>) => {
      if (!activeTopicId) return;
      openWorkbenchTab(activeTopicId, tab);
    },
    [activeTopicId, openWorkbenchTab],
  );

  const openWorkView: OpenWork = (workId, version, ref, approvalId) => {
    if (!activeTopicId) return;
    const work =
      works.find((w) => w.id === workId || w.slug === workId) ??
      (ref && { ...ref, id: workId, latestVersion: ref.version });
    openWorkbenchTab(
      activeTopicId,
      makeWorkCenterTab(work ?? workId, version, approvalId && ref ? { approvalId, ref } : undefined),
    );
  };

  const approvalPin =
    activeWorkbenchTab?.kind === "work" ? activeWorkbenchTab.approvalPin : undefined;
  const sourceApproval = approvalPin && approvalsById.get(approvalPin.approvalId);

  const focusApproval = (withNote: boolean) => {
    if (!sourceApproval || !approvalPin) return;
    if (withNote) {
      setFeedback({
        approvalId: sourceApproval.id,
        item: approvalPin.ref,
        consume: () => setFeedback(null),
      });
    }
    setSceneExpanded(false);
    applyTopicWorkbench(sourceApproval.topicId, (curr) =>
      returnToApproval(
        curr,
        viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX,
        withNote ? undefined : activeWorkbenchTab?.id,
      ),
    );
    setFocusMessageId(sourceApproval.cardMessageId || sourceApproval.sourceMessageId || null);
  };

  const finishQuoteToChat = (topicId: string) => {
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(topicId, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    setFocusComposerTick((t) => t + 1);
  };

  const quoteInlineInChat = (token: string) => {
    if (!activeTopic || !token.trim()) return;
    const handledLive = insertDraftInlineTokens(activeTopic.id, [token]);
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    if (!handledLive) {
      setFocusComposerTick((t) => t + 1);
    }
  };

  const quoteInlineInChatRef = useRef(quoteInlineInChat);
  quoteInlineInChatRef.current = quoteInlineInChat;

  useEffect(() => {
    return subscribeDesktopQuickBrowserQuote((ev) => {
      const token = formatQuickBrowserQuote(ev.url, ev.title);
      if (token) {
        quoteInlineInChatRef.current(token);
      }
    });
  }, []);

  const openBrowserTab = useCallback(
    (url: string) => {
      if (!activeTopic) return false;
      const existing =
        url &&
        workbenchByTopicRef.current[activeTopic.id]?.tabs.find(
          (t) => t.kind === "browser" && t.url === url,
        );
      openWorkbenchTab(
        activeTopic.id,
        existing || {
          id: "browser:" + crypto.randomUUID(),
          kind: "browser",
          url,
          title: url || tr("新标签页", "New tab"),
        },
      );
      return true;
    },
    [activeTopic, openWorkbenchTab],
  );

  useEffect(() => registerEmbeddedBrowser(openBrowserTab), [openBrowserTab]);

  useEffect(() => {
    if (!supportsEmbeddedBrowser()) return;
    return subscribeBrowser({
      browser_state: ({ tabId, title, url }) => {
        for (const [id, state] of Object.entries(workbenchByTopicRef.current)) {
          const tab = state.tabs.find((t) => t.id === tabId);
          if (tab?.kind !== "browser" || !url || (tab.url === url && tab.title === (title || url))) {
            continue;
          }
          applyTopicWorkbench(
            id,
            (curr) => ({
              ...curr,
              tabs: curr.tabs.map((t) => (t.id === tabId ? { ...tab, url, title: title || url } : t)),
            }),
            false,
          );
        }
      },
      browser_open: ({ tabId, url }) => {
        if (tabId === activeWorkbenchTab?.id) openBrowserTab(url);
      },
      browser_key: ({ tabId, key }) => {
        if (!activeTopic || tabId !== activeWorkbenchTab?.id) return;
        if (key === "W") closeWorkbenchTab(activeTopic.id, tabId);
        if (key === "K") onOpenSearchRef.current();
      },
    });
  }, [activeTopic, activeWorkbenchTab?.id, openBrowserTab, closeWorkbenchTab, applyTopicWorkbench]);

  const quoteInChat = (text: string) => {
    if (!activeTopic) return;
    updateTopicDraft(activeTopic.id, (prev) => ({
      ...prev,
      text: prev.text ? `${prev.text}\n${text}` : text,
    }));
    finishQuoteToChat(activeTopic.id);
  };

  const showCompanion = Boolean(
    companion && companion.config.topicId === activeTopic?.id && !(sceneOpen && workbenchTabs.length > 0),
  );
  const isViewingWorkbenchTab = !showCompanion && Boolean(activeWorkbenchTab);
  const effectiveSceneWidth = isViewingWorkbenchTab
    ? activeWorkbench.sceneWidthRatio !== undefined
      ? sceneWidthFromRatio(activeWorkbench.sceneWidthRatio, viewportWidth, sceneMaxWidth)
      : clampPaneWidth(comfortableReaderWidth, SCENE_WIDTH_SPEC, sceneMaxWidth)
    : activeWorkbench.browseWidthRatio !== undefined
      ? sceneWidthFromRatio(activeWorkbench.browseWidthRatio, viewportWidth, sceneMaxWidth)
      : clampPaneWidth(defaultSceneWidthPref, SCENE_WIDTH_SPEC, sceneMaxWidth);

  return {
    workbenchByTopicRef,
    applyTopicWorkbench,
    selectWorkbenchTab,
    closeWorkbenchTab,
    toggleWorkbenchTabPin,
    removeTopicWorkbenchState,
    activeWorkbench,
    sceneOpen,
    workbenchTabs,
    activeWorkbenchTab,
    refPickerOpen,
    setRefPickerOpen,
    revealTreeTarget,
    setRevealTreeTarget,
    sceneExpanded,
    setSceneExpanded,
    focusComposerTick,
    setFocusComposerTick,
    feedback,
    focusMessageId,
    setFocusMessageId,
    openWorkbenchTab,
    openVisualTab,
    openWorkView,
    approvalPin,
    sourceApproval,
    focusApproval,
    quoteInlineInChat,
    quoteInlineInChatRef,
    quoteInChat,
    openBrowserTab,
    showCompanion,
    isViewingWorkbenchTab,
    effectiveSceneWidth,
  };
}
