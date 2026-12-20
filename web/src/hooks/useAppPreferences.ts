import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ThemePref } from "../components/SettingsModal";
import {
  api,
  type Agent,
  type CatCafePreset,
  type Locale,
  type LocalePref,
  type UIStyle,
  type UIStyleSnapshot,
} from "../lib/api";
import { syncDesktopWindowAppearance } from "../lib/desktopBridge";
import { installDesktopExternalLinkInterceptor } from "../lib/externalLink";
import {
  createI18nContextValue,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  writeCachedLocale,
} from "../lib/i18n";
import {
  clearSessionFoldOverrides,
  readReplyFoldMode,
  writeReplyFoldMode,
  type ReplyFoldMode,
} from "../lib/messageFold";
import {
  readNewTopicButtonPosition,
  writeNewTopicButtonPosition,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import {
  NOTIFICATION_PREFS_KEY,
  installAudioUnlocker,
  loadNotificationPrefs,
  normalizeNotificationPrefs,
  saveNotificationPrefs,
  type NotificationPrefs,
} from "../lib/notifications";
import { tryQuickBrowser } from "../lib/openRouter";
import {
  CHAT_WIDTH_SPEC,
  SCENE_WIDTH_SPEC,
  SIDEBAR_WIDTH_SPEC,
  clampPaneWidth,
  getEffectiveSceneMaxWidth,
  getEffectiveSidebarMaxWidth,
  readSavedPaneWidth,
} from "../lib/paneWidth";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../lib/uiStyle";

function readInitialTheme(): ThemePref {
  const saved = localStorage.getItem("clowder-theme");
  if (saved === "dark" || saved === "system" || saved === "light") return saved;
  return "light";
}

export interface UseAppPreferencesOptions {
  onAgentsSnapshot: (agents: Agent[]) => void;
}

export function useAppPreferences({ onAgentsSnapshot }: UseAppPreferencesOptions) {
  const [themePref, setThemePref] = useState<ThemePref>(readInitialTheme);
  const [newTopicButtonPosition, setNewTopicButtonPosition] = useState<NewTopicButtonPosition>(
    () => readNewTopicButtonPosition(),
  );
  const [replyFoldMode, setReplyFoldMode] = useState<ReplyFoldMode>(() => readReplyFoldMode());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [sidebarWidthPref, setSidebarWidthPref] = useState<number>(() =>
    readSavedPaneWidth(SIDEBAR_WIDTH_SPEC),
  );
  const [defaultSceneWidthPref] = useState<number>(() =>
    readSavedPaneWidth(SCENE_WIDTH_SPEC),
  );
  const [readingWidth, setReadingWidth] = useState(() => readSavedPaneWidth(CHAT_WIDTH_SPEC));
  const [hostOS, setHostOS] = useState<string>("");

  const initialLocaleCache = useMemo(() => readCachedLocale("local"), []);
  const [uiStyle, setUIStyle] = useState<UIStyle>(readCachedUIStyle);
  const [localePref, setLocalePref] = useState<LocalePref>(initialLocaleCache.locale);
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(initialLocaleCache.resolvedLocale);
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, initialLocaleCache.resolvedLocale),
  );
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPrefs>(loadNotificationPrefs);
  const notificationPrefsRef = useRef<NotificationPrefs>(notificationPrefs);
  notificationPrefsRef.current = notificationPrefs;

  const onAgentsSnapshotRef = useRef(onAgentsSnapshot);
  onAgentsSnapshotRef.current = onAgentsSnapshot;

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    localStorage.setItem("clowder-theme", themePref);
    const apply = () => {
      const resolved =
        themePref === "system"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light"
          : themePref;
      document.documentElement.dataset.theme = resolved;
      const shellHex = getComputedStyle(document.documentElement).getPropertyValue("--shell").trim();
      void syncDesktopWindowAppearance(resolved === "dark", shellHex);
    };
    apply();
    if (themePref !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themePref, uiStyle]);

  useEffect(() => {
    writeCachedUIStyle(uiStyle);
    document.documentElement.dataset.uiStyle = uiStyle;
  }, [uiStyle]);

  useEffect(() => {
    writeCachedLocale(localePref, resolvedLocale, "local");
    syncDocumentLang(resolvedLocale);
  }, [localePref, resolvedLocale]);

  useEffect(() => {
    saveNotificationPrefs(notificationPrefs);
  }, [notificationPrefs]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== NOTIFICATION_PREFS_KEY || !e.newValue) return;
      try {
        setNotificationPrefs(normalizeNotificationPrefs(JSON.parse(e.newValue)));
      } catch {
        // ignore malformed storage sync
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => installAudioUnlocker(), []);
  useEffect(() => installDesktopExternalLinkInterceptor(tryQuickBrowser), []);

  useEffect(() => {
    void api
      .getHealth()
      .then((h) => {
        if (h.os) setHostOS(h.os);
      })
      .catch(() => {
        // fallback to client navigator platform
      });
  }, []);

  const applyUIStyleSnapshot = useCallback((snap: UIStyleSnapshot) => {
    if (snap.style) {
      setUIStyle(snap.style);
    }
    if (snap.locale !== undefined) {
      setLocalePref(normalizeLocalePref(snap.locale));
    }
    if (snap.resolvedLocale !== undefined) {
      setResolvedLocale(normalizeResolvedLocale(snap.resolvedLocale));
    }
    if (snap.presets?.length) {
      setCatPresets(snap.presets);
    }
    if (snap.agents) {
      onAgentsSnapshotRef.current(snap.agents);
    }
  }, []);

  const refreshUIStyle = useCallback(async () => {
    try {
      const snap = await api.getUIStyle();
      applyUIStyleSnapshot(snap);
    } catch {
      // keep cached fallback
    }
  }, [applyUIStyleSnapshot]);

  const handleChangeUIStyle = useCallback(
    async (next: UIStyle) => {
      const snap = await api.setUIStyle(next);
      applyUIStyleSnapshot(snap);
    },
    [applyUIStyleSnapshot],
  );

  const handleChangeLocale = useCallback(
    async (next: LocalePref) => {
      const snap = await api.setLocale(next);
      applyUIStyleSnapshot(snap);
    },
    [applyUIStyleSnapshot],
  );

  const handleChangeNewTopicButtonPosition = useCallback((next: NewTopicButtonPosition) => {
    setNewTopicButtonPosition(next);
    writeNewTopicButtonPosition(next);
  }, []);

  const handleChangeReplyFoldMode = useCallback(
    (next: ReplyFoldMode) => {
      if (next === replyFoldMode) return;
      clearSessionFoldOverrides();
      setReplyFoldMode(next);
      writeReplyFoldMode(next);
    },
    [replyFoldMode],
  );

  const uiStyleCtxValue = useMemo(
    () => ({ uiStyle, presets: catPresets }),
    [uiStyle, catPresets],
  );

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );

  const sidebarMaxWidth = getEffectiveSidebarMaxWidth(viewportWidth);
  const effectiveSidebarWidth = clampPaneWidth(
    sidebarWidthPref,
    SIDEBAR_WIDTH_SPEC,
    sidebarMaxWidth,
  );
  const sceneMaxWidth = getEffectiveSceneMaxWidth(viewportWidth, effectiveSidebarWidth);
  const comfortableReaderWidth = Math.min(
    sceneMaxWidth,
    Math.max(480, Math.round(viewportWidth * 0.44)),
  );

  return {
    themePref,
    setThemePref,
    newTopicButtonPosition,
    handleChangeNewTopicButtonPosition,
    replyFoldMode,
    handleChangeReplyFoldMode,
    viewportWidth,
    sidebarWidthPref,
    setSidebarWidthPref,
    defaultSceneWidthPref,
    readingWidth,
    setReadingWidth,
    hostOS,
    uiStyle,
    localePref,
    resolvedLocale,
    catPresets,
    setCatPresets,
    notificationPrefs,
    setNotificationPrefs,
    notificationPrefsRef,
    applyUIStyleSnapshot,
    refreshUIStyle,
    handleChangeUIStyle,
    handleChangeLocale,
    uiStyleCtxValue,
    i18nCtxValue,
    sidebarMaxWidth,
    effectiveSidebarWidth,
    sceneMaxWidth,
    comfortableReaderWidth,
  };
}
