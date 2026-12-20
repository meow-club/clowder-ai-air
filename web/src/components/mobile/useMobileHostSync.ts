import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  type Agent,
  type Approval,
  type CatCafePreset,
  type DetectedHarness,
  type InboxSnapshot,
  type Locale,
  type LocalePref,
  type Project,
  type Topic,
  type UIStyle,
  type UIStyleSnapshot,
} from "../../lib/api";
import {
  createI18nContextValue,
  detectBrowserLocale,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  writeCachedLocale,
} from "../../lib/i18n";
import { buildInboxPendingEntries } from "../../lib/inbox";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../../lib/uiStyle";
import { syncDetectedHarnesses } from "../AgentAvatar";
import {
  THEME_KEY,
  readThemeChoice,
  resolveDocumentTheme,
  syncThemeColorMeta,
  type MultiHostInboxEntry,
  type ThemeChoice,
} from "./mobileTypes";

export interface UseMobileHostSyncOptions {
  onSelectDefaultTopic: (topics: Topic[]) => void;
  onResetEmptyHost: () => void;
}

export function useMobileHostSync({
  onSelectDefaultTopic,
  onResetEmptyHost,
}: UseMobileHostSyncOptions) {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  const [uiStyle, setUiStyle] = useState<UIStyle>(() => readCachedUIStyle());
  const [localePref, setLocalePref] = useState<LocalePref>("auto");
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(() => detectBrowserLocale());
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, detectBrowserLocale()),
  );
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const [viewportStyle, setViewportStyle] = useState<CSSProperties | undefined>(undefined);

  const [agents, setAgents] = useState<Agent[]>([]);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [hostLoadError, setHostLoadError] = useState("");
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);

  const onSelectDefaultTopicRef = useRef(onSelectDefaultTopic);
  onSelectDefaultTopicRef.current = onSelectDefaultTopic;
  const onResetEmptyHostRef = useRef(onResetEmptyHost);
  onResetEmptyHostRef.current = onResetEmptyHost;

  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    writeCachedUIStyle(uiStyle);
    syncThemeColorMeta(resolveDocumentTheme(themeChoice), uiStyle);
  }, [uiStyle, themeChoice]);

  useEffect(() => {
    const apply = () => {
      const resolved = resolveDocumentTheme(themeChoice);
      document.documentElement.dataset.theme = resolved;
      syncThemeColorMeta(resolved, uiStyle);
    };
    apply();
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {
      // ignore
    }
    if (themeChoice !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeChoice, uiStyle]);

  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const syncViewport = () => {
      const height = Math.round(vv.height);
      const top = Math.max(0, Math.round(vv.offsetTop));
      if (height > 0 && (Math.abs(height - window.innerHeight) > 4 || top > 0)) {
        setViewportStyle({ height: `${height}px`, top: `${top}px`, bottom: "auto" });
      } else {
        setViewportStyle(undefined);
      }
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
    };
  }, []);

  const activeHost: RelayHostState | undefined = useMemo(
    () => snap.hosts.find((h) => h.deviceId === snap.activeHostId) ?? snap.hosts[0],
    [snap.hosts, snap.activeHostId],
  );

  const activeHostId = activeHost?.deviceId ?? "";
  const activeHostName = activeHost?.deviceName ?? "";
  const activeHostOnline = Boolean(activeHost?.online);
  const activeHostStatusKnown = Boolean(activeHost?.statusKnown);
  const activeHostSessionReady = Boolean(activeHost?.sessionReady);

  const activeHostIdRef = useRef(activeHostId);
  activeHostIdRef.current = activeHostId;
  const hostLoadSeqRef = useRef(0);

  const applyHostStyleSnapshot = useCallback((styleSnap: UIStyleSnapshot, hostId: string) => {
    if (styleSnap.style) setUiStyle(styleSnap.style);
    const nextPref = normalizeLocalePref(styleSnap.locale);
    const nextResolved = normalizeResolvedLocale(styleSnap.resolvedLocale, detectBrowserLocale());
    setLocalePref(nextPref);
    setResolvedLocale(nextResolved);
    if (hostId) writeCachedLocale(nextPref, nextResolved, hostId);
    if (styleSnap.presets?.length) setCatPresets(styleSnap.presets);
    if (styleSnap.agents) setAgents(styleSnap.agents);
  }, []);

  useEffect(() => {
    syncDocumentLang(resolvedLocale);
  }, [resolvedLocale]);

  useEffect(() => {
    hostLoadSeqRef.current += 1;
    if (!activeHostId) {
      const browserLoc = detectBrowserLocale();
      setLocalePref("auto");
      setResolvedLocale(browserLoc);
      setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, browserLoc));
      return;
    }
    const cached = readCachedLocale(activeHostId);
    setLocalePref(cached.locale);
    setResolvedLocale(cached.resolvedLocale);
    setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, cached.resolvedLocale));
  }, [activeHostId]);

  const refreshAllHostsInbox = useCallback(async () => {
    const onlineHosts = relayClient.getSnapshot().hosts.filter((h) => h.online);
    const nextMap: Record<string, MultiHostInboxEntry[]> = {};
    await Promise.all(
      onlineHosts.map(async (host) => {
        try {
          const res = await relayClient.request("/api/v1/inbox", { method: "GET" }, host.deviceId);
          if (!res.ok) return;
          const inbox = res.json<InboxSnapshot>();
          const topicsRes = await relayClient.request("/api/v1/topics", { method: "GET" }, host.deviceId);
          const hostTopics = topicsRes.ok ? (topicsRes.json<{ topics: Topic[] }>().topics ?? []) : [];
          const entries = buildInboxPendingEntries(inbox.pendingApprovals ?? [], hostTopics);
          nextMap[host.deviceId] = entries.map((e) => ({
            ...e,
            hostId: host.deviceId,
            hostName: host.deviceName,
          }));
          if (host.deviceId === relayClient.getActiveHostId()) {
            setHandledApprovals(inbox.handledApprovals ?? []);
          }
        } catch {
          // ignore offline/transient host errors
        }
      }),
    );
    setPendingByHost(nextMap);
  }, []);

  const loadActiveHostData = useCallback(async () => {
    const reqHostId = activeHostId;
    const reqSeq = ++hostLoadSeqRef.current;
    const isStale = () =>
      reqSeq !== hostLoadSeqRef.current || activeHostIdRef.current !== reqHostId;

    if (!reqHostId) {
      setAgents([]);
      setHarnesses([]);
      setProjects([]);
      setTopics([]);
      onResetEmptyHostRef.current();
      return;
    }
    if (activeHostStatusKnown && !activeHostOnline) {
      return;
    }
    setHostLoadError("");
    try {
      await relayClient.ensureSession(reqHostId);
      if (isStale()) return;
      const [styleSnap, agList, harnessRes, projList, tpList, inboxSnap] = await Promise.all([
        api.getUIStyle().catch(() => null),
        api.listAgents(),
        api.listHarnesses(false).catch(() => null),
        api.listProjects().catch(() => [] as Project[]),
        api.listTopics(),
        api.getInbox().catch(() => null),
      ]);
      if (isStale()) return;
      if (styleSnap) applyHostStyleSnapshot(styleSnap, reqHostId);
      if (!styleSnap?.agents) setAgents(agList);
      if (harnessRes && harnessRes.length > 0) {
        syncDetectedHarnesses(harnessRes);
        setHarnesses(harnessRes);
      }
      setProjects(projList);
      setTopics(tpList);
      if (inboxSnap) {
        setHandledApprovals(inboxSnap.handledApprovals ?? []);
        const entries = buildInboxPendingEntries(inboxSnap.pendingApprovals ?? [], tpList);
        const displayName =
          relayClient.getSnapshot().hosts.find((h) => h.deviceId === reqHostId)?.deviceName ??
          activeHostName;
        setPendingByHost((prev) => ({
          ...prev,
          [reqHostId]: entries.map((e) => ({
            ...e,
            hostId: reqHostId,
            hostName: displayName,
          })),
        }));
      }
      onSelectDefaultTopicRef.current(tpList);
      reconnectGlobalEvents();
    } catch (e) {
      if (isStale()) return;
      setHostLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, applyHostStyleSnapshot]);

  useEffect(() => {
    if (!activeHostId) return;
    if (activeHostStatusKnown && !activeHostOnline) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, activeHostStatusKnown, activeHostSessionReady, loadActiveHostData]);

  useEffect(() => {
    const subscribedHostId = activeHost?.deviceId ?? "";
    if (!subscribedHostId || !activeHost?.sessionReady) return;
    const isCurrentHost = () => activeHostIdRef.current === subscribedHostId;
    return subscribeGlobalEvents({
      onTopicUpdated: (updated) => {
        if (!isCurrentHost()) return;
        setTopics((prev) => {
          const idx = prev.findIndex((t) => t.id === updated.id);
          if (idx < 0) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
      },
      onTopicDeleted: ({ topicId }) => {
        if (!isCurrentHost()) return;
        setTopics((prev) => prev.filter((t) => t.id !== topicId));
      },
      onApprovalUpdated: () => {
        if (!isCurrentHost()) return;
        void refreshAllHostsInbox();
      },
      onAgentsChanged: ({ agents: next }) => {
        if (!isCurrentHost()) return;
        if (next) setAgents(next);
        void api
          .listHarnesses(false)
          .then((res) => {
            if (!isCurrentHost()) return;
            if (res && res.length > 0) {
              syncDetectedHarnesses(res);
              setHarnesses(res);
            }
          })
          .catch(() => {});
      },
      onUIStyleChanged: (styleSnap) => {
        if (!isCurrentHost()) return;
        applyHostStyleSnapshot(styleSnap, subscribedHostId);
      },
      onPluginsUpdated: ({ presets }) => {
        if (!isCurrentHost()) return;
        if (presets && presets.length > 0) setCatPresets(presets);
      },
    });
  }, [activeHost?.deviceId, activeHost?.sessionReady, applyHostStyleSnapshot, refreshAllHostsInbox]);

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );
  const styleCtxVal = useMemo(() => ({ uiStyle, presets: catPresets }), [uiStyle, catPresets]);
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);
  const totalPendingCount = useMemo(
    () => Object.values(pendingByHost).reduce((acc, arr) => acc + arr.length, 0),
    [pendingByHost],
  );

  return {
    snap,
    activeHost,
    activeHostId,
    activeHostSessionReady,
    themeChoice,
    setThemeChoice,
    viewportStyle,
    resolvedLocale,
    i18nCtxValue,
    styleCtxVal,
    agents,
    readyAgents,
    agentById,
    harnesses,
    projects,
    topics,
    setTopics,
    hostLoadError,
    pendingByHost,
    handledApprovals,
    totalPendingCount,
    refreshAllHostsInbox,
    loadActiveHostData,
  };
}
