import { isDesktopApp } from "./desktopBridge.ts";
import { openExternalLink, parseSafeExternalURL } from "./openRouter.ts";

export { openExternalLink, parseSafeExternalURL };
export type { ParsedExternalURL, SafeExternalScheme } from "./openRouter.ts";

/**
 * Formats a concise human-readable label for link context menu headers.
 */
export function formatLinkHeaderLabel(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") {
      const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
      return `${u.host}${path}`;
    }
    if (u.protocol === "mailto:") {
      return trimmed.slice("mailto:".length).split("?")[0] || trimmed;
    }
    if (u.protocol === "tel:") {
      return trimmed.slice("tel:".length) || trimmed;
    }
  } catch {
    // fall back to raw
  }
  return trimmed;
}

/**
 * Determines whether clicking an `<a href>` inside the Wails desktop webview should be
 * intercepted and routed to the OS default browser / external app.
 */
export function shouldInterceptDesktopAnchorClick(
  rawHref: string | undefined,
  opts: { hasDownload?: boolean; target?: string | null; currentOrigin?: string },
): boolean {
  if (opts.hasDownload) return false;
  const parsed = parseSafeExternalURL(rawHref);
  if (!parsed) return false;
  if (parsed.scheme === "mailto" || parsed.scheme === "tel") {
    return true;
  }
  if (opts.target === "_blank") {
    return true;
  }
  if (opts.currentOrigin) {
    try {
      const u = new URL(parsed.url);
      if (u.origin !== opts.currentOrigin) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Installs a document-level click interceptor inside the Wails desktop webview so every
 * external link (`https://`, `http://`, `mailto:`, `tel:`) opens in the user's system browser
 * instead of being silently swallowed by WKWebView / WebKitGTK.
 */
export function installDesktopExternalLinkInterceptor(): () => void {
  if (typeof document === "undefined" || !isDesktopApp()) {
    return () => {};
  }
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const target = e.target as Element | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href") ?? "";
    if (
      !shouldInterceptDesktopAnchorClick(rawHref, {
        hasDownload: anchor.hasAttribute("download"),
        target: anchor.getAttribute("target"),
        currentOrigin: window.location.origin,
      })
    ) {
      return;
    }
    e.preventDefault();
    void openExternalLink(rawHref);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
