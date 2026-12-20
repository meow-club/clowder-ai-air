import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { syncDetectedHarnesses } from "../components/AgentAvatar";
import {
  api,
  type CompanionSnapshot,
  type DetectedHarness,
  type FriendsSnapshot,
  type Topic,
} from "../lib/api";
import { VIEW_CACHE_KEYS, fetchCached } from "../lib/viewCache";

export interface UseCompanionAndExtrasOptions {
  activeTopicIdRef: React.RefObject<string | null>;
  topicsRef: React.RefObject<Topic[]>;
  openTopicById: (id: string) => void;
  refreshTopics: () => Promise<void>;
  closeSettings: () => void;
}

export function useCompanionAndExtras({
  activeTopicIdRef,
  topicsRef,
  openTopicById,
  refreshTopics,
  closeSettings,
}: UseCompanionAndExtrasOptions) {
  const [companion, setCompanion] = useState<CompanionSnapshot | null>(null);
  const [companionPanelOpen, setCompanionPanelOpen] = useState<boolean>(true);
  const [focusCompanionLoopId, setFocusCompanionLoopId] = useState<string | null>(null);
  const [focusCompanionRhythm, setFocusCompanionRhythm] = useState<boolean>(false);
  const [friendsSnapshot, setFriendsSnapshot] = useState<FriendsSnapshot | null>(null);
  const [harnessesRefreshTick, setHarnessesRefreshTick] = useState(0);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);
  const [commonsTableCount, setCommonsTableCount] = useState(0);
  const [commonsRevision, setCommonsRevision] = useState(0);
  const [commonsJustUpdated, setCommonsJustUpdated] = useState(false);
  const [memorySettingsTick, setMemorySettingsTick] = useState(0);
  const [memoryFocusTick, setMemoryFocusTick] = useState(0);

  const commonsPulseTimerRef = useRef<number | null>(null);
  const commonsCountReqSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const force = harnessesRefreshTick > 0;
    void fetchCached(VIEW_CACHE_KEYS.harnesses, () => api.listHarnesses(force), { force })
      .then((list) => {
        if (cancelled) return;
        syncDetectedHarnesses(list);
        setHarnesses(list);
      })
      .catch(() => {
        // Fallback options inside ModelPickerPopover/TopicEffortPicker still apply on transient errors.
      });
    return () => {
      cancelled = true;
    };
  }, [harnessesRefreshTick]);

  useEffect(() => {
    return () => {
      if (commonsPulseTimerRef.current !== null) {
        window.clearTimeout(commonsPulseTimerRef.current);
      }
    };
  }, []);

  const refreshCommonsCount = useCallback(async (force = false) => {
    const seq = ++commonsCountReqSeqRef.current;
    try {
      const ov = await fetchCached(
        VIEW_CACHE_KEYS.commonsOverview,
        () => api.getCommonsOverview(),
        { force },
      );
      if (seq !== commonsCountReqSeqRef.current) return;
      setCommonsTableCount(ov.tables.length);
    } catch {
      // ignore transient errors
    }
  }, []);

  const triggerCommonsUpdatedPulse = useCallback(() => {
    setCommonsRevision((n) => n + 1);
    setCommonsJustUpdated(true);
    if (commonsPulseTimerRef.current !== null) {
      window.clearTimeout(commonsPulseTimerRef.current);
    }
    commonsPulseTimerRef.current = window.setTimeout(() => {
      setCommonsJustUpdated(false);
      commonsPulseTimerRef.current = null;
    }, 2600);
  }, []);

  const refreshCompanion = useCallback(async () => {
    try {
      const snap = await api.getCompanion();
      setCompanion(snap);
    } catch {
      // keep previous companion state if unavailable
    }
  }, []);

  const refreshFriends = useCallback(async () => {
    try {
      const snap = await api.getFriends();
      setFriendsSnapshot(snap);
    } catch {
      // keep previous friends state if unavailable
    }
  }, []);

  useEffect(() => {
    void refreshFriends();
  }, [refreshFriends]);

  const loopTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const lp of companion?.loops ?? []) {
      const title = lp.title?.trim();
      if (title) map.set(lp.id, title);
    }
    return map;
  }, [companion?.loops]);

  const handleSelectCompanionLoop = useCallback(
    (loopId: string) => {
      const dailyTopicId = companion?.config.topicId;
      if (dailyTopicId && activeTopicIdRef.current !== dailyTopicId) {
        openTopicById(dailyTopicId);
      }
      setCompanionPanelOpen(true);
      setFocusCompanionLoopId(loopId);
    },
    [companion?.config.topicId, openTopicById, activeTopicIdRef],
  );

  const handleOpenCompanionSettings = useCallback(() => {
    closeSettings();
    setCompanionPanelOpen(true);
    setFocusCompanionRhythm(true);
    void (async () => {
      let snap = companion;
      if (!snap || !snap.config.topicId) {
        try {
          snap = await api.getCompanion();
          setCompanion(snap);
        } catch {
          return;
        }
      }
      const tid = snap.config.topicId;
      if (!tid) return;
      if (!topicsRef.current.some((t) => t.id === tid)) {
        await refreshTopics();
      }
      openTopicById(tid);
    })();
  }, [companion, refreshTopics, openTopicById, closeSettings, topicsRef]);

  const handleOrganizeCompanion = useCallback(async () => {
    if (companion?.organizing) return;
    setCompanion((prev) => (prev ? { ...prev, organizing: true } : prev));
    try {
      await api.organizeCompanion(true);
    } catch (e) {
      api
        .getCompanion()
        .then((next) => setCompanion(next))
        .catch(() => {});
      throw e;
    }
  }, [companion?.organizing]);

  const handleEnableCompanionAutoOrganize = useCallback(async () => {
    const next = await api.updateCompanionConfig({ autoOrganize: true });
    setCompanion(next);
  }, []);

  const friendsOnlineCount = useMemo(
    () => (friendsSnapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [friendsSnapshot],
  );

  const consumeMemoryFocus = useCallback(() => setMemoryFocusTick(0), []);

  return {
    companion,
    setCompanion,
    companionPanelOpen,
    setCompanionPanelOpen,
    focusCompanionLoopId,
    setFocusCompanionLoopId,
    focusCompanionRhythm,
    setFocusCompanionRhythm,
    refreshCompanion,
    loopTitles,
    handleSelectCompanionLoop,
    handleOpenCompanionSettings,
    handleOrganizeCompanion,
    handleEnableCompanionAutoOrganize,
    friendsSnapshot,
    setFriendsSnapshot,
    refreshFriends,
    friendsOnlineCount,
    harnesses,
    setHarnesses,
    harnessesRefreshTick,
    setHarnessesRefreshTick,
    commonsTableCount,
    setCommonsTableCount,
    commonsRevision,
    setCommonsRevision,
    commonsJustUpdated,
    refreshCommonsCount,
    triggerCommonsUpdatedPulse,
    memorySettingsTick,
    setMemorySettingsTick,
    memoryFocusTick,
    setMemoryFocusTick,
    consumeMemoryFocus,
  };
}
