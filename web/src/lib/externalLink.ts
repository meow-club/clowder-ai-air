import { api } from "./api.ts";
import { isDesktopApp, openDesktopExternalURL } from "./desktopBridge.ts";

export type SafeExternalScheme = "http" | "https" | "mailto" | "tel";

export interface ParsedExternalURL {
  url: string;
  scheme: SafeExternalScheme;
}

/**
 * Validates and normalizes an external URL that may safely be opened in the OS browser
 * or default handler (`http`, `https`, `mailto`, `tel`). Rejects `javascript:`, `file:`,
 * `data:`, control characters, and malformed URLs.
 */
export function parseSafeExternalURL(raw: string | undefined): ParsedExternalURL | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
    return null;
  }
  try {
    const u = new URL(trimmed);
    const scheme = u.protocol.replace(/:$/, "").toLowerCase();
    if (scheme === "http" || scheme === "https") {
      if (!u.hostname) return null;
      return { url: u.href, scheme };
    }
    if (scheme === "mailto" || scheme === "tel") {
      const target = trimmed.slice(scheme.length + 1).trim();
      if (!target) return null;
      return { url: u.href, scheme };
    }
    return null;
  } catch {
    return null;
  }
}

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
 * Opens an external URL cleanly across both the Wails desktop app (macOS / Windows / Linux)
 * and standard web browsers.
 */
export async function openExternalLink(rawUrl: string): Promise<boolean> {
  const parsed = parseSafeExternalURL(rawUrl);
  if (!parsed) return false;

  if (isDesktopApp()) {
    const openedViaBridge = await openDesktopExternalURL(parsed.url);
    if (openedViaBridge) return true;
    try {
      const res = await api.openExternalURL(parsed.url);
      if (res?.ok) return true;
    } catch {
      // Fall through to window.open as last resort.
    }
  }

  if (typeof window !== "undefined") {
    if (parsed.scheme === "mailto" || parsed.scheme === "tel") {
      const a = document.createElement("a");
      a.href = parsed.url;
      a.rel = "noopener noreferrer";
      a.click();
      return true;
    }
    try {
      // Open a same-origin blank page first: a null return then reliably means
      // the browser blocked the popup. Sever opener and navigate via an anchor
      // carrying a no-referrer policy so the local origin is never sent.
      const win = window.open("about:blank", "_blank");
      if (!win) return false;
      try {
        win.opener = null;
        const link = win.document.createElement("a");
        link.href = parsed.url;
        link.rel = "noopener noreferrer";
        link.referrerPolicy = "no-referrer";
        link.click();
        return true;
      } catch {
        try {
          win.close();
        } catch {
          // Ignore failures while closing the aborted blank window.
        }
        return false;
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
