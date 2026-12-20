import { useEffect, useRef } from "react";
import type { useAppPreferences } from "./useAppPreferences";
import type { useCompanionAndExtras } from "./useCompanionAndExtras";
import type { useTopicWorktrees } from "./useTopicWorktrees";
import type { useWorkspaceData } from "./useWorkspaceData";
import { subscribeGlobalEvents } from "../lib/api";
import { deleteTopicDraft } from "../lib/draftStore";
import {
  NotificationDispatcher,
  detectTopicAlert,
  detectWorkAlert,
  refreshDesktopPermissionState,
  type FocusContext,
} from "../lib/notifications";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import { upsertActiveTopic } from "../lib/topicFilter";
import { VIEW_CACHE_KEYS, deleteCachedByPrefix } from "../lib/viewCache";

export interface UseGlobalEventStreamOptions {
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  openTopicById: (id: string) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  setSceneExpanded: (v: boolean) => void;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  onCommonsChanged: () => void;
}

export function useGlobalEventStream({
  activeTopicId,
  viewingActiveChat,
  openTopicById,
  openWorkLibrary,
  setSceneExpanded,
  setActiveTopicId,
  getCurrentFocusContext,
  workspace,
  prefs,
  extras,
  worktrees,
  onCommonsChanged,
}: UseGlobalEventStreamOptions) {
  const dispatcherRef = useRef<NotificationDispatcher | null>(null);
  const onCommonsChangedRef = useRef(onCommonsChanged);
  onCommonsChangedRef.current = onCommonsChanged;

  const {
    knownTopicsRef,
    initialTopicsSeededRef,
    suppressedStopUntilRef,
    lastPingNoteByTopicRef,
    refreshAgents,
    refreshProjects,
    refreshTopics,
    refreshWorks,
    refreshSchedules,
    refreshInbox,
    applyGroups,
    setAgents,
    setTopics,
    setArchivedTopics,
    setExternalTopic,
    setSchedulesRevision,
    upsertWork,
    removeWork,
    upsertApproval,
  } = workspace;
  const { applyUIStyleSnapshot, refreshUIStyle, setCatPresets, notificationPrefsRef } = prefs;
  const {
    refreshCommonsCount,
    refreshCompanion,
    setCompanion,
    setFriendsSnapshot,
    setHarnessesRefreshTick,
    setCommonsRevision,
  } = extras;
  const { worktreeTopicRef, scheduleWorktreeRefresh } = worktrees;

  useEffect(() => {
    void refreshUIStyle();
    void refreshAgents();
    void refreshProjects();
    void refreshTopics();
    void refreshWorks();
    void refreshCommonsCount();
    void refreshSchedules();
    void refreshInbox();
    void refreshCompanion();
  }, [
    refreshUIStyle,
    refreshAgents,
    refreshProjects,
    refreshTopics,
    refreshWorks,
    refreshCommonsCount,
    refreshSchedules,
    refreshInbox,
    refreshCompanion,
  ]);

  useEffect(() => {
    const dispatcher = new NotificationDispatcher((alert) => {
      if (alert.kind === "work" && alert.workId) {
        openWorkLibrary(alert.workId, alert.workVersion ?? null);
        return;
      }
      if (alert.topicId) {
        openTopicById(alert.topicId);
        setSceneExpanded(false);
      }
    });
    dispatcherRef.current = dispatcher;
    return () => {
      dispatcher.destroy();
      if (dispatcherRef.current === dispatcher) {
        dispatcherRef.current = null;
      }
    };
  }, [openTopicById, openWorkLibrary, setSceneExpanded]);

  useEffect(() => {
    const syncNativePerm = () => {
      if (document.visibilityState === "visible") {
        void refreshDesktopPermissionState();
      }
    };
    window.addEventListener("focus", syncNativePerm);
    document.addEventListener("visibilitychange", syncNativePerm);
    return () => {
      window.removeEventListener("focus", syncNativePerm);
      document.removeEventListener("visibilitychange", syncNativePerm);
    };
  }, []);

  useEffect(() => {
    if (!activeTopicId || !viewingActiveChat) return;
    dispatcherRef.current?.clearTopicPopup(activeTopicId);
    const onFocus = () => {
      if (document.visibilityState === "visible") {
        dispatcherRef.current?.clearTopicPopup(activeTopicId);
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [activeTopicId, viewingActiveChat]);

  useEffect(() => {
    let sawDisconnectBeforeFirstReady = false;
    const syncAfterReconnect = () => {
      void refreshUIStyle();
      void refreshAgents();
      void refreshProjects();
      void refreshTopics();
      void refreshWorks();
      deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
      void refreshCommonsCount(true);
      void refreshSchedules();
      void refreshInbox();
      void refreshCompanion();
      setCommonsRevision((n) => n + 1);
    };
    return subscribeGlobalEvents({
      onReady: () => {
        if (sawDisconnectBeforeFirstReady) {
          sawDisconnectBeforeFirstReady = false;
          syncAfterReconnect();
        }
      },
      onDisconnect: () => {
        sawDisconnectBeforeFirstReady = true;
      },
      onReconnect: () => {
        sawDisconnectBeforeFirstReady = false;
        syncAfterReconnect();
      },
      onUIStyleChanged: (snap) => {
        applyUIStyleSnapshot(snap);
        if (!snap.agents) void refreshAgents();
        if (!snap.presets?.length) void refreshUIStyle();
      },
      onCompanionUpdated: (snap) => setCompanion(snap),
      onFriendsUpdated: (snap) => setFriendsSnapshot(snap),
      onGroupsChanged: applyGroups,
      onAgentsChanged: ({ agents: nextAgents }) => {
        if (nextAgents) setAgents(nextAgents);
        else void refreshAgents();
      },
      onPluginsUpdated: ({ presets }) => {
        if (presets && presets.length > 0) setCatPresets(presets);
        else void refreshUIStyle();
        setHarnessesRefreshTick((n) => n + 1);
        void refreshAgents();
      },
      onTopicUpdated: (updated) => {
        if (initialTopicsSeededRef.current) {
          const prev = knownTopicsRef.current.get(updated.id);
          const stopUntil = suppressedStopUntilRef.current.get(updated.id) ?? 0;
          const suppressedStop = stopUntil > Date.now();
          if (!suppressedStop && stopUntil > 0) {
            suppressedStopUntilRef.current.delete(updated.id);
          }
          const alert = detectTopicAlert(prev, updated, {
            suppressedStop,
            lastPingNote: lastPingNoteByTopicRef.current.get(updated.id),
          });
          const trimmedPingNote = (updated.needsReplyNote ?? "").trim();
          if (trimmedPingNote) {
            lastPingNoteByTopicRef.current.set(updated.id, trimmedPingNote);
          } else {
            lastPingNoteByTopicRef.current.delete(updated.id);
          }
          if (alert) {
            dispatcherRef.current?.dispatch(
              alert,
              notificationPrefsRef.current,
              getCurrentFocusContext(),
            );
          }
        }
        knownTopicsRef.current.set(updated.id, updated);

        if (updated.archived) {
          setTopics((prev) => prev.filter((t) => t.id !== updated.id));
          setArchivedTopics((prev) => {
            const exists = prev.some((t) => t.id === updated.id);
            if (!exists) return [updated, ...prev];
            return prev.map((t) => (t.id === updated.id ? updated : t));
          });
          setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
        } else {
          setArchivedTopics((prev) => prev.filter((t) => t.id !== updated.id));
          setTopics((prev) => upsertActiveTopic(prev, updated));
          setExternalTopic((prev) => (prev?.id === updated.id ? null : prev));
        }
        if (worktreeTopicRef.current) {
          scheduleWorktreeRefresh(worktreeTopicRef.current);
        }
      },
      onTopicsReordered: ({ topics: reordered }) => {
        if (!Array.isArray(reordered)) return;
        for (const t of reordered) {
          knownTopicsRef.current.set(t.id, t);
        }
        setTopics(reordered);
      },
      onTopicDeleted: ({ topicId }) => {
        knownTopicsRef.current.delete(topicId);
        lastPingNoteByTopicRef.current.delete(topicId);
        suppressedStopUntilRef.current.delete(topicId);
        deleteTopicScrollSnapshot(topicId);
        deleteTopicDraft(topicId);
        setTopics((prev) => {
          const next = prev.filter((t) => t.id !== topicId);
          setActiveTopicId((curr) => (curr === topicId ? next[0]?.id ?? null : curr));
          return next;
        });
        setArchivedTopics((prev) => prev.filter((t) => t.id !== topicId));
        setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
      },
      onWorkPublished: (work) => {
        upsertWork(work);
        if (initialTopicsSeededRef.current) {
          const topicTitle = work.topicId
            ? knownTopicsRef.current.get(work.topicId)?.title
            : undefined;
          const alert = detectWorkAlert(work, topicTitle);
          dispatcherRef.current?.dispatch(
            alert,
            notificationPrefsRef.current,
            getCurrentFocusContext(),
          );
        }
      },
      onWorkUpdated: (work) => upsertWork(work),
      onWorkDeleted: ({ id }) => removeWork(id),
      onCommonsChanged: () => onCommonsChangedRef.current(),
      onSchedulesChanged: () => {
        setSchedulesRevision((n) => n + 1);
        void refreshSchedules();
      },
      onApprovalUpdated: (a) => upsertApproval(a),
    });
  }, [
    applyUIStyleSnapshot,
    applyGroups,
    refreshUIStyle,
    refreshAgents,
    refreshProjects,
    refreshTopics,
    refreshWorks,
    refreshCommonsCount,
    refreshSchedules,
    refreshInbox,
    refreshCompanion,
    upsertWork,
    removeWork,
    upsertApproval,
    scheduleWorktreeRefresh,
    getCurrentFocusContext,
    notificationPrefsRef,
    knownTopicsRef,
    initialTopicsSeededRef,
    suppressedStopUntilRef,
    lastPingNoteByTopicRef,
    worktreeTopicRef,
    setAgents,
    setCatPresets,
    setCompanion,
    setFriendsSnapshot,
    setTopics,
    setArchivedTopics,
    setExternalTopic,
    setActiveTopicId,
    setHarnessesRefreshTick,
    setCommonsRevision,
    setSchedulesRevision,
  ]);
}
