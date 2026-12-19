import { useCallback, useSyncExternalStore } from "react";
import type { Attachment } from "./api.ts";
import { appendInlineTokensToDraftText } from "./composerHighlight.ts";

export interface DraftAttachment {
  localId: string;
  name: string;
  size: number;
  mimeType: string;
  isImage: boolean;
  isText: boolean;
  lines?: number;
  status: "uploading" | "ready" | "error";
  error?: string;
  previewUrl?: string;
  server?: Attachment;
  pastedText?: string;
}

export interface TopicDraft {
  text: string;
  attachments: DraftAttachment[];
}

interface PersistedDraftEntry {
  text: string;
  attachments: DraftAttachment[];
  updatedAt?: number;
}

export const EMPTY_DRAFT: TopicDraft = { text: "", attachments: [] };
export const NEW_TOPIC_DRAFT_KEY = "__new__";

export const DRAFTS_STORAGE_KEY = "clowder-drafts-v1";
const PERSIST_DEBOUNCE_MS = 120;
const MAX_SAVED_DRAFTS = 100;

let draftsMap: Record<string, TopicDraft> | null = null;
const updatedAtByKey = new Map<string, number>();
const dirtyKeys = new Set<string>();
const listenersByKey = new Map<string, Set<() => void>>();
const inlineInsertersByKey = new Map<string, (tokens: readonly string[]) => void>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let windowListenersInstalled = false;

function getStorage(kind: "local" | "session"): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function sanitizePersistedMap(raw: string | null): Record<string, PersistedDraftEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<
      string,
      { text?: unknown; attachments?: unknown; updatedAt?: unknown }
    >;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, PersistedDraftEntry> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!key || !val || typeof val !== "object") continue;
      const text = typeof val.text === "string" ? val.text : "";
      const atts: DraftAttachment[] = Array.isArray(val.attachments)
        ? (val.attachments as DraftAttachment[])
            .filter((a) => a && a.status === "ready" && a.server?.id)
            .map((a) => ({
              ...a,
              previewUrl: a.server?.isImage ? a.server.url : undefined,
            }))
        : [];
      const updatedAt =
        typeof val.updatedAt === "number" && Number.isFinite(val.updatedAt) ? val.updatedAt : 0;
      if (text || atts.length > 0) {
        out[key] = { text, attachments: atts, updatedAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function serializeDraftEntry(
  draft: TopicDraft | undefined,
  updatedAt: number,
): PersistedDraftEntry | null {
  if (!draft) return null;
  const readyAtts = draft.attachments
    .filter((a) => a.status === "ready" && a.server?.id)
    .map(({ pastedText: _omit, ...rest }) => rest);
  if (!draft.text && readyAtts.length === 0) return null;
  return { text: draft.text, attachments: readyAtts, updatedAt };
}

function draftsEqual(a: TopicDraft | undefined, b: TopicDraft | undefined): boolean {
  const left = a ?? EMPTY_DRAFT;
  const right = b ?? EMPTY_DRAFT;
  if (left.text !== right.text) return false;
  if (left.attachments.length !== right.attachments.length) return false;
  for (let i = 0; i < left.attachments.length; i += 1) {
    const la = left.attachments[i];
    const ra = right.attachments[i];
    if (
      la.localId !== ra.localId ||
      la.status !== ra.status ||
      la.server?.id !== ra.server?.id ||
      la.name !== ra.name
    ) {
      return false;
    }
  }
  return true;
}

function onVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPersistedDrafts();
  }
}

function onStorageEvent(e: StorageEvent): void {
  if (!draftsMap) return;
  if (e.key !== null && e.key !== DRAFTS_STORAGE_KEY) return;
  const local = getStorage("local");
  if (e.storageArea && local && e.storageArea !== local) return;

  const incoming = sanitizePersistedMap(e.newValue);
  const allKeys = new Set([...Object.keys(draftsMap), ...Object.keys(incoming)]);
  for (const key of allKeys) {
    if (dirtyKeys.has(key)) continue;
    const prev = draftsMap[key];
    const nextEntry = incoming[key];
    const nextDraft = nextEntry
      ? { text: nextEntry.text, attachments: nextEntry.attachments }
      : undefined;
    if (draftsEqual(prev, nextDraft)) continue;
    if (nextDraft) {
      draftsMap[key] = nextDraft;
      updatedAtByKey.set(key, nextEntry.updatedAt ?? 0);
    } else {
      delete draftsMap[key];
      updatedAtByKey.delete(key);
    }
    notifyKey(key);
  }
}

function installWindowListeners(): void {
  if (typeof window === "undefined" || windowListenersInstalled) return;
  windowListenersInstalled = true;
  window.addEventListener("pagehide", flushPersistedDrafts);
  window.addEventListener("beforeunload", flushPersistedDrafts);
  window.addEventListener("blur", flushPersistedDrafts);
  window.addEventListener("storage", onStorageEvent);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
}

function loadPersistedDrafts(): Record<string, TopicDraft> {
  if (typeof window === "undefined") return {};
  const local = getStorage("local");
  const session = getStorage("session");

  const localEntries = sanitizePersistedMap(local?.getItem(DRAFTS_STORAGE_KEY) ?? null);
  const sessionRaw = session?.getItem(DRAFTS_STORAGE_KEY) ?? null;
  const sessionEntries = sanitizePersistedMap(sessionRaw);

  const out: Record<string, TopicDraft> = {};
  for (const [key, entry] of Object.entries(localEntries)) {
    out[key] = { text: entry.text, attachments: entry.attachments };
    updatedAtByKey.set(key, entry.updatedAt ?? 0);
  }

  let migratedFromSession = false;
  for (const [key, entry] of Object.entries(sessionEntries)) {
    if (!(key in out)) {
      out[key] = { text: entry.text, attachments: entry.attachments };
      updatedAtByKey.set(key, entry.updatedAt || Date.now());
      dirtyKeys.add(key);
      migratedFromSession = true;
    }
  }

  if (sessionRaw) {
    try {
      session?.removeItem(DRAFTS_STORAGE_KEY);
    } catch {
      // ignore storage cleanup errors
    }
  }

  draftsMap = out;
  if (migratedFromSession) {
    flushPersistedDrafts();
  }
  return out;
}

function writeMergedDraftsWithEviction(
  target: Storage,
  merged: Record<string, PersistedDraftEntry>,
  protectedKeys: Set<string>,
): void {
  const keys = Object.keys(merged);
  if (keys.length > MAX_SAVED_DRAFTS) {
    const removable = keys
      .filter((k) => !protectedKeys.has(k))
      .sort((a, b) => (merged[a].updatedAt ?? 0) - (merged[b].updatedAt ?? 0));
    const excess = keys.length - MAX_SAVED_DRAFTS;
    for (let i = 0; i < excess && i < removable.length; i += 1) {
      delete merged[removable[i]];
    }
  }

  const evictOrder = Object.keys(merged)
    .filter((k) => !protectedKeys.has(k))
    .sort((a, b) => (merged[a].updatedAt ?? 0) - (merged[b].updatedAt ?? 0));

  while (true) {
    try {
      if (Object.keys(merged).length === 0) {
        target.removeItem(DRAFTS_STORAGE_KEY);
      } else {
        target.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(merged));
      }
      return;
    } catch {
      const oldest = evictOrder.shift();
      if (!oldest) return;
      delete merged[oldest];
    }
  }
}

export function flushPersistedDrafts(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window === "undefined" || !draftsMap || dirtyKeys.size === 0) return;

  const target = getStorage("local") ?? getStorage("session");
  if (!target) return;

  const merged = sanitizePersistedMap(target.getItem(DRAFTS_STORAGE_KEY));
  const pendingDirty = new Set(dirtyKeys);

  for (const key of pendingDirty) {
    const entry = serializeDraftEntry(draftsMap[key], updatedAtByKey.get(key) ?? Date.now());
    if (entry) {
      merged[key] = entry;
    } else {
      delete merged[key];
    }
  }

  writeMergedDraftsWithEviction(target, merged, pendingDirty);
  dirtyKeys.clear();
}

function schedulePersistDrafts(): void {
  if (typeof window === "undefined") return;
  installWindowListeners();
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistedDrafts();
  }, PERSIST_DEBOUNCE_MS);
}

function ensureDraftsMap(): Record<string, TopicDraft> {
  if (!draftsMap) {
    draftsMap = loadPersistedDrafts();
    installWindowListeners();
  }
  return draftsMap;
}

function notifyKey(key: string): void {
  const subs = listenersByKey.get(key);
  if (!subs) return;
  for (const listener of subs) {
    listener();
  }
}

export function getTopicDraft(key: string): TopicDraft {
  if (!key) return EMPTY_DRAFT;
  return ensureDraftsMap()[key] ?? EMPTY_DRAFT;
}

export function updateTopicDraft(
  key: string,
  updater: TopicDraft | ((prev: TopicDraft) => TopicDraft),
): void {
  if (!key) return;
  const map = ensureDraftsMap();
  const current = map[key] ?? EMPTY_DRAFT;
  const next = typeof updater === "function" ? updater(current) : updater;
  if (!next.text && next.attachments.length === 0) {
    if (!(key in map)) return;
    delete map[key];
    updatedAtByKey.delete(key);
    dirtyKeys.add(key);
    notifyKey(key);
    // Flush clears synchronously so a just-sent message draft never resurrects on restart.
    flushPersistedDrafts();
    return;
  }
  if (next === current) return;
  map[key] = next;
  updatedAtByKey.set(key, Date.now());
  dirtyKeys.add(key);
  notifyKey(key);
  schedulePersistDrafts();
}

/**
 * Registers a live Composer's caret-aware inline token inserter for `key`.
 * When registered, `insertDraftInlineTokens(key, ...)` inserts directly at the
 * current caret and focuses the editor; otherwise it falls back to appending to
 * the stored draft with identical boundary spacing.
 */
export function registerDraftInlineInserter(
  key: string,
  inserter: (tokens: readonly string[]) => void,
): () => void {
  if (!key) return () => {};
  inlineInsertersByKey.set(key, inserter);
  return () => {
    if (inlineInsertersByKey.get(key) === inserter) {
      inlineInsertersByKey.delete(key);
    }
  };
}

/**
 * Inserts one or more inline reference tokens (file path, work ref, etc.) into the
 * target draft. Returns true when handled synchronously by a mounted Composer.
 */
export function insertDraftInlineTokens(key: string, tokens: readonly string[]): boolean {
  if (!key || tokens.length === 0) return false;
  const clean = tokens.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return false;
  const activeInserter = inlineInsertersByKey.get(key);
  if (activeInserter) {
    activeInserter(clean);
    return true;
  }
  updateTopicDraft(key, (prev) => ({
    ...prev,
    text: appendInlineTokensToDraftText(prev.text, clean),
  }));
  return false;
}

export function deleteTopicDraft(key: string): void {
  if (!key) return;
  const map = ensureDraftsMap();
  if (!(key in map)) return;
  delete map[key];
  updatedAtByKey.delete(key);
  dirtyKeys.add(key);
  notifyKey(key);
  flushPersistedDrafts();
}

export function subscribeTopicDraft(key: string, listener: () => void): () => void {
  if (!key) return () => {};
  ensureDraftsMap();
  let subs = listenersByKey.get(key);
  if (!subs) {
    subs = new Set();
    listenersByKey.set(key, subs);
  }
  subs.add(listener);
  return () => {
    const cur = listenersByKey.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) {
      listenersByKey.delete(key);
    }
  };
}

export function useTopicDraft(
  key: string,
): [TopicDraft, (updater: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void] {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeTopicDraft(key, onStoreChange),
    [key],
  );
  const getSnapshot = useCallback(() => getTopicDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setDraft = useCallback(
    (updater: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => {
      updateTopicDraft(key, updater);
    },
    [key],
  );
  return [draft, setDraft];
}

export function resetDraftStoreForTest(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (typeof window !== "undefined" && windowListenersInstalled) {
    window.removeEventListener("pagehide", flushPersistedDrafts);
    window.removeEventListener("beforeunload", flushPersistedDrafts);
    window.removeEventListener("blur", flushPersistedDrafts);
    window.removeEventListener("storage", onStorageEvent);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    windowListenersInstalled = false;
  }
  draftsMap = null;
  updatedAtByKey.clear();
  dirtyKeys.clear();
  listenersByKey.clear();
  inlineInsertersByKey.clear();
}
