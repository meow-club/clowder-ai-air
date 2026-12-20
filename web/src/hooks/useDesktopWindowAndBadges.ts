import { useEffect, useMemo, useRef, useState } from "react";
import type { Approval, Locale, Topic, UIStyle } from "../lib/api";
import {
  fetchDesktopWindowState,
  isDesktopApp,
  setDesktopBadgeCount,
  subscribeDesktopWindowState,
  supportsDesktopQuickBrowser,
} from "../lib/desktopBridge";
import {
  buildInboxPendingEntries,
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "../lib/inbox";
import { updateBrowserAttentionBadge, type NotificationPrefs } from "../lib/notifications";
import { openQuickBrowserLink } from "../lib/openRouter";
import { getStyleCopy } from "../lib/uiStyle";

export interface UseDesktopWindowAndBadgesOptions {
  topics: Topic[];
  pendingApprovals: Approval[];
  activeTopicId: string | null;
  viewingActiveChat: boolean;
  notificationPrefs: NotificationPrefs;
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  onToggleSearch: () => void;
}

export function useDesktopWindowAndBadges({
  topics,
  pendingApprovals,
  activeTopicId,
  viewingActiveChat,
  notificationPrefs,
  uiStyle,
  resolvedLocale,
  onToggleSearch,
}: UseDesktopWindowAndBadgesOptions) {
  const [windowFixed, setWindowFixed] = useState(false);
  const [windowFocused, setWindowFocused] = useState<boolean>(() => {
    if (typeof document === "undefined") return true;
    if (isDesktopApp()) return document.visibilityState === "visible";
    return document.visibilityState === "visible" && document.hasFocus();
  });
  const windowFocusedRef = useRef<boolean>(windowFocused);
  windowFocusedRef.current = windowFocused;

  const [badgeFailed, setBadgeFailed] = useState(false);
  const [badgeRetry, setBadgeRetry] = useState(0);

  const onToggleSearchRef = useRef(onToggleSearch);
  onToggleSearchRef.current = onToggleSearch;

  useEffect(() => {
    if (isDesktopApp()) {
      let nativeFocused = true;
      const sync = () => {
        setWindowFocused(nativeFocused && document.visibilityState === "visible");
      };
      void fetchDesktopWindowState().then((st) => {
        if (!st) return;
        setWindowFixed(st.maximised || st.fullscreen);
        nativeFocused = st.focused;
        sync();
      });
      const unsub = subscribeDesktopWindowState((st) => {
        setWindowFixed(st.maximised || st.fullscreen);
        nativeFocused = st.focused;
        sync();
      });
      const onVis = () => sync();
      document.addEventListener("visibilitychange", onVis);
      return () => {
        unsub();
        document.removeEventListener("visibilitychange", onVis);
      };
    }
    const sync = () => {
      setWindowFocused(document.visibilityState === "visible" && document.hasFocus());
    };
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onToggleSearchRef.current();
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "b" &&
        supportsDesktopQuickBrowser()
      ) {
        e.preventDefault();
        void openQuickBrowserLink();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const inboxPendingCount = useMemo(
    () => buildInboxPendingEntries(pendingApprovals, topics).length,
    [pendingApprovals, topics],
  );

  const activeViewedTopicId = windowFocused && viewingActiveChat ? activeTopicId : null;

  const unreadBadgeCount = useMemo(
    () => countUnreadBadgeTopics(pendingApprovals, topics, { activeViewedTopicId }),
    [pendingApprovals, topics, activeViewedTopicId],
  );

  const desktopBadgeCount = notificationPrefs.desktopBadgeEnabled ? unreadBadgeCount : 0;

  useEffect(() => {
    if (!isDesktopApp()) return;
    let current = true;
    void setDesktopBadgeCount(desktopBadgeCount).then((ok) => {
      if (current) setBadgeFailed(!ok);
    });
    return () => {
      current = false;
    };
  }, [desktopBadgeCount, badgeRetry]);

  useEffect(() => {
    document.title = formatDocumentTitleWithBadge(unreadBadgeCount);
    if (isDesktopApp()) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (unreadBadgeCount > 0) {
      void nav.setAppBadge?.(unreadBadgeCount)?.catch(() => {});
    } else {
      void nav.clearAppBadge?.()?.catch(() => {});
    }
  }, [unreadBadgeCount]);

  useEffect(() => {
    let urgentCount = 0;
    let hasError = false;
    for (const t of topics) {
      if (t.archived) continue;
      if (t.status === "needs_reply" || t.status === "error") {
        urgentCount++;
        if (t.status === "error") hasError = true;
      }
    }
    updateBrowserAttentionBadge(
      urgentCount,
      hasError,
      getStyleCopy(uiStyle, resolvedLocale).brandTitle,
    );
  }, [topics, uiStyle, resolvedLocale]);

  const topicPendingCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      if (a.status === "pending") {
        map.set(a.topicId, (map.get(a.topicId) ?? 0) + 1);
      }
    }
    return map;
  }, [pendingApprovals]);

  return {
    windowFixed,
    windowFocused,
    windowFocusedRef,
    activeViewedTopicId,
    inboxPendingCount,
    unreadBadgeCount,
    topicPendingCounts,
    badgeFailed,
    retryBadge: () => setBadgeRetry((value) => value + 1),
  };
}
