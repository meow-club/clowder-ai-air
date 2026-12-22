import { bridgeStorageKey as DESKTOP_BRIDGE_STORAGE_KEY } from "./factoryReset.ts";
import { tr } from "./i18n.ts";
export type {
  ChangelogCategory,
  ChangelogEntry,
  ChangelogItem,
  ChangelogResponse,
  DesktopUpdateState,
  UpdateChannel,
  UpdateProgress,
  UpdateProgressEvent,
  UpdateProgressPhase,
  UpdateReleaseNote,
  UpdateStatus,
  UpdateTarget,
} from "./updateTypes.ts";
import type { UpdateProgressEvent, UpdateStatus } from "./updateTypes.ts";

export type NativePermissionState = "granted" | "denied" | "default" | "unsupported";

export interface DesktopBridgeInfo {
  freshReset?: boolean;
  bridgeUrl: string;
  token: string;
  platform: string;
  canOpenSettings: boolean;
  supportsUpdate?: boolean;
  supportsFileDrop?: boolean;
  supportsBadge?: boolean;
  supportsQuickBrowser?: boolean;
  supportsEmbeddedBrowser?: boolean;
  supportsSystemControls?: boolean;
  supportsPluginAuth?: boolean;
  customTitlebar?: boolean;
}

export interface DesktopSystemState {
  mode: "embedded" | "attached";
  backendUrl?: string;
  dataDir?: string;
  logPath?: string;
  autostartSupported: boolean;
  autostartEnabled: boolean;
  supportsHotHandover: boolean;
  canRestart: boolean;
  canFactoryReset?: boolean;
  resetDisabledReason?: string;
  pendingIdleRestart?: boolean;
  workingTopics?: string[];
}

export interface DesktopQuickBrowserQuoteEvent {
  url: string;
  title?: string;
}

export interface DesktopDroppedPathItem {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export interface DesktopFilesDroppedEvent {
  items: DesktopDroppedPathItem[];
  targetId?: string;
  target?: string;
}

export interface DesktopWindowState {
  maximised: boolean;
  fullscreen: boolean;
  focused: boolean;
}

export interface DesktopBackendRecoveryResult {
  status: "healthy" | "recovered" | "failed";
  url?: string;
  attached?: boolean;
  navigated?: boolean;
  error?: string;
}

export interface DesktopNotificationPayload {
  id?: string;
  title: string;
  body?: string;
  tag?: string;
  silent?: boolean;
  kind?: string;
  topicId?: string;
  workId?: string;
  workVersion?: number;
}

export interface DesktopNotificationClickEvent {
  kind?: string;
  topicId?: string;
  workId?: string;
  workVersion?: number;
}

const DESKTOP_BRIDGE_HASH_PREFIX = "#__clowder_desktop=";

const DESKTOP_BRIDGE_TOKEN_HEADER = "X-Clowder-Desktop-Token";

let cachedBridge: DesktopBridgeInfo | null | undefined;

function isLoopbackBridgeURL(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function normalizeBridgeInfo(raw: unknown): DesktopBridgeInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const bridgeUrl = typeof obj.bridgeUrl === "string" ? obj.bridgeUrl.replace(/\/+$/, "") : "";
  const token = typeof obj.token === "string" ? obj.token.trim() : "";
  const platform = typeof obj.platform === "string" ? obj.platform : "";
  const canOpenSettings = Boolean(obj.canOpenSettings);
  if (!bridgeUrl || !token || !isLoopbackBridgeURL(bridgeUrl)) {
    return null;
  }
  const out: DesktopBridgeInfo = { bridgeUrl, token, platform, canOpenSettings };
  if (obj.freshReset === true) out.freshReset = true;
  if (typeof obj.supportsUpdate === "boolean") {
    out.supportsUpdate = obj.supportsUpdate;
  }
  if (typeof obj.supportsFileDrop === "boolean") {
    out.supportsFileDrop = obj.supportsFileDrop;
  }
  if (typeof obj.supportsBadge === "boolean") {
    out.supportsBadge = obj.supportsBadge;
  }
  if (obj.supportsEmbeddedBrowser === true) out.supportsEmbeddedBrowser = true;
  if (typeof obj.supportsQuickBrowser === "boolean") {
    out.supportsQuickBrowser = obj.supportsQuickBrowser;
  }
  if (typeof obj.supportsSystemControls === "boolean") {
    out.supportsSystemControls = obj.supportsSystemControls;
  }
  if (typeof obj.supportsPluginAuth === "boolean") {
    out.supportsPluginAuth = obj.supportsPluginAuth;
  }
  if (typeof obj.customTitlebar === "boolean") {
    out.customTitlebar = obj.customTitlebar;
  }
  return out;
}

function decodeBase64URL(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + "=".repeat(4 - pad);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export function parseDesktopBridgeHash(hash: string): DesktopBridgeInfo | null {
  if (!hash || !hash.startsWith(DESKTOP_BRIDGE_HASH_PREFIX)) {
    return null;
  }
  const encoded = hash.slice(DESKTOP_BRIDGE_HASH_PREFIX.length).trim();
  if (!encoded) return null;
  try {
    const jsonText = decodeBase64URL(encoded);
    return normalizeBridgeInfo(JSON.parse(jsonText));
  } catch {
    return null;
  }
}

function normalizePermissionState(raw: unknown): NativePermissionState {
  if (raw === "granted" || raw === "denied" || raw === "default" || raw === "unsupported") {
    return raw;
  }
  return "unsupported";
}

function loadDesktopBridgeInfo(): DesktopBridgeInfo | null {
  if (typeof window === "undefined") return null;

  const fromHash = parseDesktopBridgeHash(window.location.hash || "");
  if (fromHash) {
    try {
      window.sessionStorage.setItem(DESKTOP_BRIDGE_STORAGE_KEY, JSON.stringify({ ...fromHash, freshReset: undefined }));
    } catch {
      // ignore storage errors
    }
    try {
      const cleanUrl = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(null, "", cleanUrl);
    } catch {
      // ignore history errors
    }
    return fromHash;
  }

  try {
    const stored = window.sessionStorage.getItem(DESKTOP_BRIDGE_STORAGE_KEY);
    if (!stored) return null;
    return normalizeBridgeInfo(JSON.parse(stored));
  } catch {
    return null;
  }
}

function applyDesktopChromeDataset(info: DesktopBridgeInfo | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (info?.customTitlebar && info.platform) {
    root.dataset.desktopChrome = info.platform;
  } else {
    delete root.dataset.desktopChrome;
  }
}

export function isWindowsDesktopChrome(): boolean {
  const info = getDesktopBridgeInfo();
  return Boolean(info?.customTitlebar && info.platform === "windows");
}

export function getDesktopBridgeInfo(): DesktopBridgeInfo | null {
  if (cachedBridge === undefined) {
    cachedBridge = loadDesktopBridgeInfo();
    applyDesktopChromeDataset(cachedBridge);
  }
  return cachedBridge;
}

export function isDesktopApp(): boolean {
  return getDesktopBridgeInfo() !== null;
}

export function hasCustomDesktopTitlebar(): boolean {
  return Boolean(getDesktopBridgeInfo()?.customTitlebar);
}

export function supportsDesktopFileDrop(): boolean {
  return Boolean(getDesktopBridgeInfo()?.supportsFileDrop);
}

export function supportsDesktopQuickBrowser(): boolean {
  return Boolean(getDesktopBridgeInfo()?.supportsQuickBrowser);
}

export function supportsDesktopSystemControls(): boolean {
  return Boolean(getDesktopBridgeInfo()?.supportsSystemControls);
}

export function supportsDesktopPluginAuth(): boolean {
  return Boolean(getDesktopBridgeInfo()?.supportsPluginAuth);
}

export interface DesktopPluginAuthResult {
  ok: boolean;
  cancelled?: boolean;
  capturedAt?: string;
}

async function captureDesktopPluginAuthRequest(body: Record<string, unknown>): Promise<DesktopPluginAuthResult> {
  const res = await bridgeFetch("/plugin-auth/capture", {
    method: "POST",
    body,
  });
  if (!res) {
    throw new Error(tr("当前环境不支持内置浏览器登录", "Built-in browser sign-in is unavailable here"));
  }
  const data = (await res.json().catch(() => ({}))) as Partial<DesktopPluginAuthResult> & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || tr("登录失败", "Sign-in failed"));
  }
  return {
    ok: Boolean(data.ok),
    cancelled: Boolean(data.cancelled),
    capturedAt: typeof data.capturedAt === "string" ? data.capturedAt : undefined,
  };
}

export function captureDesktopPluginSourceAuth(
  pluginId: string,
  sourceId: string,
): Promise<DesktopPluginAuthResult> {
  return captureDesktopPluginAuthRequest({ kind: "plugin_source", pluginId, sourceId });
}

export function captureDesktopFeedbackAuth(pluginId: string): Promise<DesktopPluginAuthResult> {
  return captureDesktopPluginAuthRequest({ kind: "feedback", pluginId });
}

export function getDesktopPlatform(): string {
  return getDesktopBridgeInfo()?.platform ?? "";
}

/** Test-only override hook for simulating desktop bridge in unit tests. */
export function setDesktopBridgeForTest(info: DesktopBridgeInfo | null): void {
  cachedBridge = info;
  applyDesktopChromeDataset(info);
  closeSharedDesktopBridgeES();
}

export async function desktopBridgeFetch(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Response | null> {
  return bridgeFetch(path, init);
}

async function bridgeFetch(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Response | null> {
  const info = getDesktopBridgeInfo();
  if (!info) return null;
  const headers: Record<string, string> = {
    [DESKTOP_BRIDGE_TOKEN_HEADER]: info.token,
  };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  try {
    return await fetch(`${info.bridgeUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
  } catch {
    return null;
  }
}

export async function fetchDesktopNotificationPermission(): Promise<NativePermissionState> {
  const res = await bridgeFetch("/permission", { method: "GET" });
  if (!res || !res.ok) return "unsupported";
  try {
    const data = (await res.json()) as { state?: unknown };
    return normalizePermissionState(data?.state);
  } catch {
    return "unsupported";
  }
}

export async function requestDesktopNativePermission(): Promise<NativePermissionState> {
  const res = await bridgeFetch("/permission/request", { method: "POST" });
  if (!res || !res.ok) return "unsupported";
  try {
    const data = (await res.json()) as { state?: unknown };
    return normalizePermissionState(data?.state);
  } catch {
    return "unsupported";
  }
}

export async function sendDesktopNativeNotification(
  payload: DesktopNotificationPayload,
): Promise<boolean> {
  const res = await bridgeFetch("/notify", { method: "POST", body: payload });
  return Boolean(res && res.ok);
}

export async function clearDesktopNativeNotification(tag: string): Promise<void> {
  if (!tag) return;
  await bridgeFetch("/notify/clear", { method: "POST", body: { tag } });
}

export async function setDesktopBadgeCount(count: number): Promise<boolean> {
  const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const res = await bridgeFetch("/badge", {
    method: "POST",
    body: { count: normalized },
  });
  return Boolean(res && res.ok);
}

export async function openDesktopNotificationSettings(): Promise<boolean> {
  const res = await bridgeFetch("/settings", { method: "POST" });
  return Boolean(res && res.ok);
}

export async function recoverDesktopBackend(): Promise<DesktopBackendRecoveryResult | null> {
  const res = await bridgeFetch("/backend/recover", { method: "POST" });
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as DesktopBackendRecoveryResult;
  } catch {
    return null;
  }
}

export async function fetchDesktopUpdateStatus(): Promise<UpdateStatus | null> {
  const res = await bridgeFetch("/update/status", { method: "GET" });
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as UpdateStatus;
  } catch {
    return null;
  }
}

export async function checkDesktopUpdate(automatic = false): Promise<UpdateStatus | null> {
  const path = automatic ? "/update/check?automatic=1" : "/update/check";
  const res = await bridgeFetch(path, { method: "POST" });
  if (!res || !res.ok) return null;
  try {
    return (await res.json()) as UpdateStatus;
  } catch {
    return null;
  }
}

export async function applyDesktopUpdate(): Promise<{ ok: boolean; status?: UpdateStatus; error?: string }> {
  const res = await bridgeFetch("/update/apply", { method: "POST" });
  if (!res) {
    return { ok: false, error: tr("无法连接桌面端更新服务", "Cannot connect to desktop update service") };
  }
  const data = (await res.json().catch(() => null)) as (UpdateStatus & { error?: string; status?: UpdateStatus }) | null;
  if (!res.ok) {
    return {
      ok: false,
      status: data?.status,
      error: data?.error || tr(`请求失败（HTTP ${res.status}）`, `Request failed (HTTP ${res.status})`),
    };
  }
  return { ok: true, status: data ?? undefined };
}

export async function restartDesktopUpdate(): Promise<{ ok: boolean; status?: UpdateStatus; error?: string }> {
  const res = await bridgeFetch("/update/restart", { method: "POST" });
  if (!res) {
    return { ok: false, error: tr("无法连接桌面端重启服务", "Cannot connect to desktop restart service") };
  }
  const data = (await res.json().catch(() => null)) as (UpdateStatus & { error?: string; status?: UpdateStatus }) | null;
  if (!res.ok) {
    return {
      ok: false,
      status: data?.status,
      error: data?.error || tr(`请求失败（HTTP ${res.status}）`, `Request failed (HTTP ${res.status})`),
    };
  }
  return { ok: true, status: data ?? undefined };
}

export async function openDesktopReleasePage(): Promise<boolean> {
  const res = await bridgeFetch("/update/open-release", { method: "POST" });
  return Boolean(res && res.ok);
}

export async function openDesktopExternalURL(url: string): Promise<{ ok: boolean; code?: string; error?: string } | null> {
  const res = await bridgeFetch("/open-url", { method: "POST", body: { url } });
  if (!res || res.status === 401 || res.status === 404 || res.status === 503) return null;
  if (res.ok) return { ok: true };
  const data = await res.json().catch(() => null);
  return { ok: false, code: data?.code, error: data?.error };
}

export async function openDesktopQuickBrowser(url?: string): Promise<boolean> {
  const res = await bridgeFetch("/quick-browser/open", {
    method: "POST",
    body: { url: typeof url === "string" ? url : "" },
  });
  return Boolean(res && res.ok);
}

export async function fetchDesktopWindowState(): Promise<DesktopWindowState | null> {
  const res = await bridgeFetch("/window/state", { method: "GET" });
  if (!res || !res.ok) return null;
  try {
    const raw = (await res.json()) as Partial<DesktopWindowState>;
    return {
      maximised: Boolean(raw?.maximised),
      fullscreen: Boolean(raw?.fullscreen),
      focused: raw?.focused !== false,
    };
  } catch {
    return null;
  }
}

export async function minimiseDesktopWindow(): Promise<boolean> {
  const res = await bridgeFetch("/window/minimise", { method: "POST" });
  return Boolean(res && res.ok);
}

export async function toggleMaximiseDesktopWindow(): Promise<boolean> {
  const res = await bridgeFetch("/window/toggle-maximise", { method: "POST" });
  return Boolean(res && res.ok);
}

export async function closeDesktopWindow(): Promise<boolean> {
  const res = await bridgeFetch("/window/close", { method: "POST" });
  return Boolean(res && res.ok);
}

export async function syncDesktopWindowAppearance(
  dark: boolean,
  backgroundColor: string,
): Promise<boolean> {
  if (!hasCustomDesktopTitlebar()) return false;
  const res = await bridgeFetch("/window/appearance", {
    method: "POST",
    body: { dark, backgroundColor },
  });
  return Boolean(res && res.ok);
}

function postNativeWailsMessage(message: string): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as {
    webkit?: { messageHandlers?: { external?: { postMessage?: (m: string) => void } } };
    chrome?: { webview?: { postMessage?: (m: string) => void } };
  };
  try {
    if (typeof w.webkit?.messageHandlers?.external?.postMessage === "function") {
      w.webkit.messageHandlers.external.postMessage(message);
      return true;
    }
    if (typeof w.chrome?.webview?.postMessage === "function") {
      w.chrome.webview.postMessage(message);
      return true;
    }
  } catch {
    // ignore native bridge errors
  }
  return false;
}

export function triggerNativeResize(edge: "e" | "s" | "se") {
  return postNativeWailsMessage(`wails:resize:${edge}-resize`);
}

export function triggerNativeWindowDrag(): boolean {
  return postNativeWailsMessage("wails:drag");
}

export function triggerNativeTitlebarDoubleClick(): boolean {
  return postNativeWailsMessage("wails:drag:doubleclick");
}

export type { BrowserDownloadEvent, BrowserEvents, BrowserState } from "./desktopBrowserBridge.ts";
import type { BrowserEvents, BrowserState } from "./desktopBrowserBridge.ts";

export function supportsEmbeddedBrowser() {
  return getDesktopBridgeInfo()?.supportsEmbeddedBrowser === true;
}

// All close paths (including topic removal) share this local bridge.
const capacityWaiters = new Set<() => void>();

export function retryLimitedPage(state: BrowserState | undefined, retry: (next: BrowserState) => void) {
  if (!state?.limit || !state.url) return;
  const resume = () => {
    capacityWaiters.delete(resume);
    retry({ ...state, limit: undefined, loading: true });
  };
  capacityWaiters.add(resume);
  return () => { capacityWaiters.delete(resume); };
}

export async function browserCommand(action: string, tabId: string, data = {}): Promise<BrowserState> {
  const res = await bridgeFetch("/quick-browser/command", { method: "POST", body: { action, tabId, ...data } });
  if (!res?.ok) throw new Error((await res?.json().catch(() => null))?.error || "Desktop bridge unavailable");
  if (action === "destroy") capacityWaiters.forEach(resume => resume());
  return res.json();
}

export function browserControl(action: "pause" | "resume" | "keep", tabId: string): Promise<BrowserState> {
  return browserCommand(action, tabId);
}

export function subscribeBrowser(events: BrowserEvents) {
  return subscribeDesktopBridge(events);
}

export function emitBrowserSynced(): void {
  emitDesktopBridge((sub) => sub.synced?.());
}

export function reconnectDesktopBridge(): void {
  const info = getDesktopBridgeInfo();
  if (!info || typeof EventSource === "undefined") return;
  closeSharedDesktopBridgeES();
  ensureSharedDesktopBridgeES(`${info.bridgeUrl}/events?token=${encodeURIComponent(info.token)}`);
}

interface DesktopBridgeSub extends BrowserEvents {
  onUpdateState?: (st: UpdateStatus) => void;
  onUpdateProgress?: (ev: UpdateProgressEvent) => void;
  onOpenModal?: () => void;
  onNotificationClick?: (ev: DesktopNotificationClickEvent) => void;
  onWindowState?: (st: DesktopWindowState) => void;
  onFilesDropped?: (ev: DesktopFilesDroppedEvent) => void;
  onQuickBrowserQuote?: (ev: DesktopQuickBrowserQuoteEvent) => void;
  onSystemState?: (st: DesktopSystemState) => void;
}

const desktopBridgeSubs = new Set<DesktopBridgeSub>();
let sharedDesktopBridgeES: EventSource | null = null;
let sharedDesktopBridgeUrl = "";

function closeSharedDesktopBridgeES(): void {
  if (sharedDesktopBridgeES) {
    sharedDesktopBridgeES.close();
    sharedDesktopBridgeES = null;
  }
  sharedDesktopBridgeUrl = "";
}

function emitDesktopBridge(fn: (sub: DesktopBridgeSub) => void): void {
  for (const sub of Array.from(desktopBridgeSubs)) {
    try {
      fn(sub);
    } catch {
      // isolate subscriber errors
    }
  }
}

function parseDesktopJsonEvent<T>(raw: Event): T | null {
  try {
    const parsed = JSON.parse((raw as MessageEvent<string>).data);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function normalizeFilesDroppedEvent(parsed: Partial<DesktopFilesDroppedEvent>): DesktopFilesDroppedEvent | null {
  if (!Array.isArray(parsed.items)) return null;
  const items: DesktopDroppedPathItem[] = parsed.items
    .filter((item): item is DesktopDroppedPathItem =>
      Boolean(item && typeof item === "object" && typeof item.path === "string" && item.path.trim() !== ""),
    )
    .map((item) => ({
      path: item.path,
      name: typeof item.name === "string" ? item.name : "",
      isDir: Boolean(item.isDir),
      size: typeof item.size === "number" ? item.size : undefined,
    }));
  if (items.length === 0) return null;
  return {
    items,
    targetId: typeof parsed.targetId === "string" ? parsed.targetId : undefined,
    target: typeof parsed.target === "string" ? parsed.target : undefined,
  };
}

function ensureSharedDesktopBridgeES(url: string): void {
  if (typeof EventSource === "undefined") return;
  if (sharedDesktopBridgeES && sharedDesktopBridgeUrl === url) return;
  closeSharedDesktopBridgeES();
  const es = new EventSource(url);
  sharedDesktopBridgeES = es;
  sharedDesktopBridgeUrl = url;
  es.addEventListener("open", () => {
    for (const sub of desktopBridgeSubs) sub.reconnect?.();
  });
  es.addEventListener("error", () => {
    for (const sub of desktopBridgeSubs) sub.disconnect?.();
  });
  for (const name of ["browser_state", "browser_closed", "browser_download", "browser_key", "browser_open"] as const) {
    es.addEventListener(name, (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data);
        if (!data || typeof data.tabId !== "string") return;
        for (const sub of desktopBridgeSubs) sub[name]?.(data);
      } catch (err) {
        console.warn("Invalid desktop browser event", err);
      }
    });
  }
  es.addEventListener("update_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<UpdateStatus>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onUpdateState?.(parsed));
  });
  es.addEventListener("update_progress", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<UpdateProgressEvent>(raw);
    if (parsed && parsed.progress) emitDesktopBridge((sub) => sub.onUpdateProgress?.(parsed));
  });
  es.addEventListener("open_update_modal", () => {
    emitDesktopBridge((sub) => sub.onOpenModal?.());
  });
  es.addEventListener("notification_click", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<DesktopNotificationClickEvent>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onNotificationClick?.(parsed));
  });
  es.addEventListener("window_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<Partial<DesktopWindowState>>(raw);
    if (!parsed) return;
    const next: DesktopWindowState = {
      maximised: Boolean(parsed.maximised),
      fullscreen: Boolean(parsed.fullscreen),
      focused: parsed.focused !== false,
    };
    emitDesktopBridge((sub) => sub.onWindowState?.(next));
  });
  es.addEventListener("files_dropped", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<Partial<DesktopFilesDroppedEvent>>(raw);
    const ev = parsed ? normalizeFilesDroppedEvent(parsed) : null;
    if (ev) emitDesktopBridge((sub) => sub.onFilesDropped?.(ev));
  });
  es.addEventListener("quick_browser_quote", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<Partial<DesktopQuickBrowserQuoteEvent>>(raw);
    if (!parsed || typeof parsed.url !== "string" || !parsed.url.trim()) return;
    const ev: DesktopQuickBrowserQuoteEvent = {
      url: parsed.url.trim(),
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : undefined,
    };
    emitDesktopBridge((sub) => sub.onQuickBrowserQuote?.(ev));
  });
  es.addEventListener("system_state", (raw: Event) => {
    const parsed = parseDesktopJsonEvent<DesktopSystemState>(raw);
    if (parsed) emitDesktopBridge((sub) => sub.onSystemState?.(parsed));
  });
}

function subscribeDesktopBridge(sub: DesktopBridgeSub): () => void {
  const info = getDesktopBridgeInfo();
  if (!info || typeof EventSource === "undefined") {
    return () => {};
  }
  const url = `${info.bridgeUrl}/events?token=${encodeURIComponent(info.token)}`;
  desktopBridgeSubs.add(sub);
  ensureSharedDesktopBridgeES(url);
  return () => {
    desktopBridgeSubs.delete(sub);
    if (desktopBridgeSubs.size === 0) {
      closeSharedDesktopBridgeES();
    }
  };
}

export function subscribeDesktopUpdateEvents(handlers: {
  onUpdateState?: (st: UpdateStatus) => void;
  onUpdateProgress?: (ev: UpdateProgressEvent) => void;
  onOpenModal?: () => void;
  onReconnect?: () => void;
}): () => void {
  return subscribeDesktopBridge({
    onUpdateState: handlers.onUpdateState,
    onUpdateProgress: handlers.onUpdateProgress,
    onOpenModal: handlers.onOpenModal,
    reconnect: handlers.onReconnect,
  });
}

export function subscribeDesktopNotificationClicks(
  onClick: (ev: DesktopNotificationClickEvent) => void,
): () => void {
  return subscribeDesktopBridge({
    onNotificationClick: onClick,
  });
}

export function subscribeDesktopWindowState(
  onWindowState: (st: DesktopWindowState) => void,
): () => void {
  return subscribeDesktopBridge({
    onWindowState,
  });
}

export function subscribeDesktopFilesDropped(
  onFilesDropped: (ev: DesktopFilesDroppedEvent) => void,
): () => void {
  return subscribeDesktopBridge({
    onFilesDropped,
  });
}

export function subscribeDesktopQuickBrowserQuote(
  onQuickBrowserQuote: (ev: DesktopQuickBrowserQuoteEvent) => void,
): () => void {
  return subscribeDesktopBridge({
    onQuickBrowserQuote,
  });
}

export function subscribeDesktopSystemState(
  onSystemState: (st: DesktopSystemState) => void,
): () => void {
  return subscribeDesktopBridge({
    onSystemState,
  });
}

// Eagerly capture & scrub `#__clowder_desktop=...` before React router or UI reads the URL.
if (typeof window !== "undefined") {
  getDesktopBridgeInfo();
}
