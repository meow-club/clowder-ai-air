import { api, topicFileDownloadUrl } from "./api.ts";
import { isDesktopApp, openDesktopExternalURL } from "./desktopBridge.ts";

export type Intent = "preview" | "external" | "download" | "reveal" | "browser";
type URLTarget = { kind: "url"; url: string };
type FileTarget = { kind: "file"; topicId: string; fileRef: string; downloadUrl?: string; isDir?: boolean };
type WorkTarget = { kind: "work"; workId: string; version?: number };
type VisualTarget = { kind: "visual"; visualId: string };
export type Target = URLTarget | FileTarget | WorkTarget | VisualTarget;

type Handler<T> = (target: T, intent: Intent) => boolean | Promise<boolean>;

// Register view-specific actions per caller, without importing UI components or sharing tab state.
export interface OpenHandlers {
  previewFile?: Handler<FileTarget>;
  work?: Handler<WorkTarget>;
  visual?: Handler<VisualTarget>;
  browser?: Handler<URLTarget>;
}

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
  if (!raw || /\p{Cc}/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) {
    return null;
  }
  try {
    const u = new URL(trimmed);
    if (u.href.length > 4096) return null;
    const scheme = u.protocol.replace(/:$/, "").toLowerCase();
    if (scheme === "http" || scheme === "https") {
      if (!u.hostname) return null;
      return { url: u.href, scheme };
    }
    if (scheme === "mailto" || scheme === "tel") {
      if (!u.pathname.trim()) return null;
      return { url: u.href, scheme };
    }
    return null;
  } catch {
    return null;
  }
}

async function openExternal(parsed: ParsedExternalURL): Promise<boolean> {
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
      // With noopener the browser returns null even when the tab opens, so a
      // normal initiation counts as success and only thrown errors are failures.
      window.open(parsed.url, "_blank", "noopener,noreferrer");
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// Native download links and programmatic downloads use the same URL policy.
export function downloadHrefFor(target: URLTarget | FileTarget): string | undefined {
  const href = target.kind === "url"
    ? target.url
    : target.downloadUrl || (!target.isDir ? topicFileDownloadUrl(target.topicId, target.fileRef) : undefined);
  if (!href || /\p{Cc}/u.test(href)) return undefined;
  if (href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/\\")) return href;
  if (/^(blob:|data:image\/)/i.test(href)) return href;
  const parsed = parseSafeExternalURL(href);
  return parsed?.scheme === "http" || parsed?.scheme === "https" ? parsed.url : undefined;
}

export async function openTarget(
  target: Target,
  intent: Intent = "preview",
  handlers: OpenHandlers = {},
): Promise<boolean> {
  if (target.kind === "work") return handlers.work?.(target, intent) ?? false;
  if (target.kind === "visual") return handlers.visual?.(target, intent) ?? false;

  if (intent === "download") {
    const href = downloadHrefFor(target);
    if (!href || typeof document === "undefined") return false;
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.rel = "noopener noreferrer";
    link.click();
    return true;
  }

  if (target.kind === "url") {
    const parsed = parseSafeExternalURL(target.url);
    if (!parsed) return false;
    if (intent === "browser" && (parsed.scheme === "http" || parsed.scheme === "https")) {
      return handlers.browser?.({ kind: "url", url: parsed.url }, intent) ?? false;
    }
    return (intent === "external" || intent === "preview") && openExternal(parsed);
  }

  // Preserve API errors so the caller can distinguish missing files and denied actions.
  const { topicId, fileRef } = target;
  switch (intent) {
    case "preview": return handlers.previewFile?.(target, intent) ?? false;
    case "external": return (await api.openTopicFileDefault(topicId, fileRef)).ok;
    case "reveal": return (await api.revealTopicFile(topicId, fileRef)).ok;
    default: return false;
  }
}

export function openExternalLink(url: string): Promise<boolean> {
  return openTarget({ kind: "url", url }, "external");
}
