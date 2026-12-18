import type { Work, WorkKind } from "./api.ts";
import { SCENE_WIDTH_SPEC, clampPaneWidth, type StorageLike } from "./paneWidth.ts";

export const WORKBENCH_STORAGE_KEY = "clowder-workbench-v1";
export const WORKBENCH_STORAGE_VERSION = 1;

export type PreviewTab =
  // Until the detail request succeeds, a plugin may only have supplied the id.
  // sanitizeTab persists only complete work metadata.
  | {
      id: string;
      kind: "work";
      workId: string;
      title: string;
      version?: number;
      slug?: string;
      kindTag?: WorkKind;
      pinned?: boolean;
    }
  // Unpublished visuals are session-only. Never serialize their source.
  | { id: string; kind: "visual"; title: string; html?: string; file?: string; pinned?: boolean };

export type WorkbenchTab =
  | PreviewTab
  | {
      id: string;
      kind: "file";
      title: string;
      fileRef: string;
      canonicalPath?: string;
      pinned?: boolean;
    }
  | {
      id: string;
      kind: "diff";
      title: string;
      repoPath: string;
      repoName: string;
      relPath: string;
      status: string;
      pinned?: boolean;
    };

export type DocumentTab = Exclude<WorkbenchTab, PreviewTab>;

export function isPreviewTab(tab: WorkbenchTab): tab is PreviewTab {
  return tab.kind === "work" || tab.kind === "visual";
}

export function makeWorkCenterTab(
  work: Pick<Work, "id" | "title" | "slug" | "kind" | "latestVersion"> | string,
  version?: number,
): Extract<PreviewTab, { kind: "work" }> {
  const workId = typeof work === "string" ? work : work.id;
  const tab = { id: `work:${workId}`, kind: "work" as const, workId };
  return typeof work === "string"
    ? { ...tab, title: "作品预览", version }
    : { ...tab, title: work.title, slug: work.slug, kindTag: work.kind, version: version ?? work.latestVersion };
}

export interface TopicWorkbench {
  activePreviewId?: string;
  tabs: WorkbenchTab[];
  activeTabId: string; // "chat" or an open WorkbenchTab.id
  sceneOpen: boolean;
  sceneWidthRatio?: number; // scene width / viewport width
}

export interface WorkbenchStorage extends StorageLike {
  removeItem?(key: string): void;
}

export const EMPTY_TOPIC_WORKBENCH: TopicWorkbench = {
  tabs: [],
  activeTabId: "chat",
  sceneOpen: false,
};

function getDefaultStorage(): WorkbenchStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeTab(raw: unknown): WorkbenchTab | null {
  if (!isRecord(raw)) return null;
  const { id, kind, title } = raw;
  if (!isNonEmptyString(id) || !isNonEmptyString(title)) return null;
  const pinned = raw.pinned === true ? { pinned: true } : {};
  if (kind === "work") {
    const { workId, version, slug, kindTag } = raw;
    if (!isNonEmptyString(workId) || id !== `work:${workId}` || !isNonEmptyString(slug) ||
        typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
        (kindTag !== "doc" && kindTag !== "html" && kindTag !== "image" && kindTag !== "media")) return null;
    return { id, kind, workId, title, version, slug, kindTag, ...pinned };
  }
  if (kind === "file") {
    if (!isNonEmptyString(raw.fileRef)) return null;
    return {
      id,
      kind,
      title,
      fileRef: raw.fileRef,
      ...(isNonEmptyString(raw.canonicalPath) ? { canonicalPath: raw.canonicalPath } : {}),
      ...pinned,
    };
  }
  if (kind === "diff") {
    if (
      !isNonEmptyString(raw.repoPath) ||
      !isNonEmptyString(raw.repoName) ||
      !isNonEmptyString(raw.relPath) ||
      !isNonEmptyString(raw.status)
    ) {
      return null;
    }
    return {
      id,
      kind,
      title,
      repoPath: raw.repoPath,
      repoName: raw.repoName,
      relPath: raw.relPath,
      status: raw.status,
      ...pinned,
    };
  }
  return null;
}

function sanitizeTabs(raw: unknown): WorkbenchTab[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tabs: WorkbenchTab[] = [];
  for (const entry of raw) {
    const tab = sanitizeTab(entry);
    if (!tab || seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push(tab);
  }
  return tabs;
}

function sanitizeActiveTabId(tabs: WorkbenchTab[], raw: unknown): string {
  if (raw === "chat") return "chat";
  if (typeof raw === "string" && tabs.some((tab) => tab.id === raw)) return raw;
  return "chat";
}

function sanitizeWidthRatio(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
    return undefined;
  }
  return raw;
}

export function sanitizeTopicWorkbench(raw: unknown): TopicWorkbench {
  const record = isRecord(raw) ? raw : {};
  const tabs = sanitizeTabs(record.tabs);
  const sceneWidthRatio = sanitizeWidthRatio(record.sceneWidthRatio);
  return {
    tabs,
    activeTabId: sanitizeActiveTabId(tabs.filter(t => !isPreviewTab(t)), record.activeTabId),
    ...(tabs.some(t => isPreviewTab(t) && t.id === record.activePreviewId)
      ? { activePreviewId: record.activePreviewId as string } : {}),
    sceneOpen: record.sceneOpen === true,
    ...(sceneWidthRatio !== undefined ? { sceneWidthRatio } : {}),
  };
}

export function readWorkbenchStore(
  storage: WorkbenchStorage | null = getDefaultStorage(),
): Record<string, TopicWorkbench> {
  if (!storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(WORKBENCH_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== WORKBENCH_STORAGE_VERSION ||
    !isRecord(parsed.topics)
  ) {
    return {};
  }
  const out: Record<string, TopicWorkbench> = {};
  for (const [topicId, entry] of Object.entries(parsed.topics)) {
    if (!topicId || !isRecord(entry)) continue;
    out[topicId] = sanitizeTopicWorkbench(entry);
  }
  return out;
}

export function readTopicWorkbench(
  topicId: string,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): TopicWorkbench {
  if (!topicId) return EMPTY_TOPIC_WORKBENCH;
  return readWorkbenchStore(storage)[topicId] ?? EMPTY_TOPIC_WORKBENCH;
}

export function writeTopicWorkbench(
  topicId: string,
  state: TopicWorkbench,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): void {
  if (!topicId || !storage) return;
  const topics = readWorkbenchStore(storage);
  topics[topicId] = sanitizeTopicWorkbench(state);
  try {
    storage.setItem(
      WORKBENCH_STORAGE_KEY,
      JSON.stringify({ version: WORKBENCH_STORAGE_VERSION, topics }),
    );
  } catch {
    // ignore storage quota or private-mode errors
  }
}

export function removeTopicWorkbench(
  topicId: string,
  storage: WorkbenchStorage | null = getDefaultStorage(),
): void {
  if (!topicId || !storage) return;
  const topics = readWorkbenchStore(storage);
  if (!(topicId in topics)) return;
  delete topics[topicId];
  try {
    if (Object.keys(topics).length === 0 && typeof storage.removeItem === "function") {
      storage.removeItem(WORKBENCH_STORAGE_KEY);
    } else {
      storage.setItem(
        WORKBENCH_STORAGE_KEY,
        JSON.stringify({ version: WORKBENCH_STORAGE_VERSION, topics }),
      );
    }
  } catch {
    // ignore storage errors
  }
}

export function isTabPinned(tab: object): boolean {
  return (tab as { pinned?: unknown }).pinned === true;
}

function withTabPinned(tab: WorkbenchTab, pinned: boolean): WorkbenchTab {
  if (pinned) return { ...tab, pinned: true };
  const next = { ...tab };
  delete next.pinned;
  return next;
}

export function upsertTab(state: TopicWorkbench, nextTab: WorkbenchTab): TopicWorkbench {
  const idx = state.tabs.findIndex((tab) => tab.id === nextTab.id);
  if (isPreviewTab(nextTab)) {
    const tabs = idx < 0 ? [...state.tabs, nextTab] : state.tabs.map((tab, i) =>
      i === idx ? withTabPinned(nextTab, isTabPinned(tab)) : tab);
    return { ...state, tabs, activeTabId: "chat", activePreviewId: nextTab.id, sceneOpen: true };
  }
  if (idx >= 0) {
    const existing = state.tabs[idx];
    // Pinned tabs are protected from being overwritten by a reopen/upsert.
    if (isTabPinned(existing)) {
      if (state.activeTabId === existing.id) return state;
      return { ...state, activeTabId: existing.id };
    }
    const tabs = state.tabs.map((tab, i) => (i === idx ? nextTab : tab));
    return { ...state, tabs, activeTabId: nextTab.id };
  }
  return { ...state, tabs: [...state.tabs, nextTab], activeTabId: nextTab.id };
}

export function selectTab(state: TopicWorkbench, tabId: string): TopicWorkbench {
  if (tabId === "chat") {
    return state.activeTabId === "chat" ? state : { ...state, activeTabId: "chat" };
  }
  const target = state.tabs.find(tab => tab.id === tabId);
  if (!target) return state;
  if (isPreviewTab(target)) {
    return { ...state, sceneOpen: true, activePreviewId: target.id, activeTabId: "chat" };
  }
  if (state.activeTabId === tabId) return state;
  return { ...state, activeTabId: tabId };
}

export function closeTab(state: TopicWorkbench, tabId: string): TopicWorkbench {
  if (tabId === "chat") return state;
  const idx = state.tabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) return state;
  // Pinned tabs ignore close (button and middle-click alike) until unpinned.
  if (isTabPinned(state.tabs[idx])) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== tabId);
  const preview = isPreviewTab(state.tabs[idx]);
  const samePane = (t: WorkbenchTab) => isPreviewTab(t) === preview;
  const fallback = tabs.slice(idx).find(samePane) ?? tabs.slice(0, idx).reverse().find(samePane);
  if (state.activePreviewId === tabId) return { ...state, tabs, activePreviewId: fallback?.id };
  if (state.activeTabId === tabId) return { ...state, tabs, activeTabId: fallback?.id ?? "chat" };
  return { ...state, tabs };
}

export function toggleTabPinned(state: TopicWorkbench, tabId: string): TopicWorkbench {
  const idx = state.tabs.findIndex((tab) => tab.id === tabId);
  if (idx < 0) return state;
  const tabs = state.tabs.map((tab, i) =>
    i === idx ? withTabPinned(tab, !isTabPinned(tab)) : tab,
  );
  return { ...state, tabs };
}

export function setSceneOpen(state: TopicWorkbench, open: boolean): TopicWorkbench {
  return state.sceneOpen === open ? state : { ...state, sceneOpen: open };
}

export function setSceneWidthRatio(state: TopicWorkbench, rawRatio: number): TopicWorkbench {
  const ratio = sanitizeWidthRatio(rawRatio);
  if (ratio === undefined || state.sceneWidthRatio === ratio) return state;
  return { ...state, sceneWidthRatio: ratio };
}

export function sceneWidthRatioFromWidth(width: number, viewportWidth: number): number {
  const vp = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const safeWidth = clampPaneWidth(width, SCENE_WIDTH_SPEC);
  return Math.min(1, Math.max(0, safeWidth / vp));
}

export function sceneWidthFromRatio(
  ratio: number,
  viewportWidth: number,
  effectiveMaxWidth: number,
): number {
  const vp = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const validRatio = sanitizeWidthRatio(ratio);
  const raw = validRatio !== undefined ? vp * validRatio : SCENE_WIDTH_SPEC.defaultWidth;
  return clampPaneWidth(raw, SCENE_WIDTH_SPEC, effectiveMaxWidth);
}
