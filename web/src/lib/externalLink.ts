import {
  isDesktopApp,
  openDesktopQuickBrowser,
  supportsDesktopQuickBrowser,
} from "./desktopBridge.ts";
import { openExternalLink, parseSafeExternalURL } from "./openRouter.ts";

export { openExternalLink, parseSafeExternalURL, supportsDesktopQuickBrowser };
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
 * Opens an http(s) URL inside the desktop Quick Browser preview window, falling back
 * to the OS default browser when unavailable. Passing an empty URL opens or reveals
 * the preview window on its last page (or built-in start page).
 */
export async function openQuickBrowserLink(rawHref?: string): Promise<boolean> {
  const trimmed = typeof rawHref === "string" ? rawHref.trim() : "";
  if (!trimmed) {
    return supportsDesktopQuickBrowser() ? openDesktopQuickBrowser("") : false;
  }
  const parsed = parseSafeExternalURL(trimmed);
  if (!parsed) return false;
  if (
    supportsDesktopQuickBrowser() &&
    (parsed.scheme === "http" || parsed.scheme === "https")
  ) {
    const opened = await openDesktopQuickBrowser(parsed.url);
    if (opened) return true;
  }
  return openExternalLink(parsed.url);
}

/**
 * Formats a Markdown citation token when inserting a page link from Quick Browser
 * back into the active topic composer.
 */
export function formatQuickBrowserQuote(url: string, title?: string): string {
  const cleanURL = url.trim();
  if (!cleanURL) return "";
  const cleanTitle = (title ?? "").replace(/[\r\n]+/g, " ").replace(/[\[\]]/g, "").trim();
  if (!cleanTitle) return cleanURL;
  return `[${cleanTitle}](${cleanURL})`;
}

/**
 * Determines whether a desktop anchor click should route to the built-in Quick Browser
 * preview window (default left-click on http/https) instead of the OS default browser
 * (Cmd/Ctrl+click, mailto/tel, or non-desktop).
 */
export function shouldRouteClickToQuickBrowser(
  rawHref: string | undefined,
  opts: { metaKey?: boolean; ctrlKey?: boolean; quickBrowserSupported?: boolean },
): boolean {
  if (!opts.quickBrowserSupported) return false;
  if (opts.metaKey || opts.ctrlKey) return false;
  const parsed = parseSafeExternalURL(rawHref);
  return Boolean(parsed && (parsed.scheme === "http" || parsed.scheme === "https"));
}

/**
 * Installs a document-level click interceptor inside the Wails desktop webview so every
 * external link (`https://`, `http://`, `mailto:`, `tel:`) opens cleanly: http(s) links
 * default to the lightweight Quick Browser preview window, while Cmd/Ctrl+click or
 * non-web schemes go straight to the OS default browser/app.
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
    if (
      shouldRouteClickToQuickBrowser(rawHref, {
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        quickBrowserSupported: supportsDesktopQuickBrowser(),
      })
    ) {
      void openQuickBrowserLink(rawHref);
      return;
    }
    void openExternalLink(rawHref);
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
