// Multi-host E2EE Relay Client for Mobile PWA mode.
// Multiplexes encrypted HTTP & SSE tunnels across paired Clowder daemons over the blind relay hub.

import {
  BrowserSessionCipher,
  b64StdDecode,
  b64StdEncode,
  b64uDecode,
  b64uEncode,
  buildHandshakeInitTranscript,
  buildHandshakeRespTranscript,
  computePairProof,
  deletePairedHost,
  formatFingerprint,
  generateEphemeralECDH,
  loadOrCreateClientIdentity,
  loadPairedHosts,
  parsePairingInput,
  savePairedHost,
  signRawECDSA,
  verifyRawECDSA,
  type ClientIdentity,
  type PairedHost,
} from "./relayCrypto.ts";
import { tr } from "./i18n.ts";

export interface RelayHostState extends PairedHost {
  online: boolean;
  statusKnown: boolean;
  sessionReady: boolean;
  lastError?: string;
  daemonVersion?: string;
}

export interface RelayClientSnapshot {
  remoteMode: boolean;
  hosts: RelayHostState[];
  activeHostId: string;
  relayConnected: boolean;
  relayState: "idle" | "connecting" | "connected" | "reconnecting";
}

interface WireEnvelope {
  op: string;
  deviceId?: string;
  sessionId?: string;
  deviceIds?: string[];
  deviceName?: string;
  online?: boolean;
  payload?: unknown;
  seq?: number;
  ct?: string;
  error?: string;
}

interface HandshakeResp {
  deviceId: string;
  deviceName: string;
  daemonVersion?: string;
  daemonEphPub: string;
  daemonNonce: string;
  paired?: boolean;
  sig: string;
}

interface TunnelFrame {
  t: "http_req" | "http_res" | "sse_open" | "sse_chunk" | "sse_close" | "ping" | "pong";
  id?: string;
  method?: string;
  path?: string;
  status?: number;
  headers?: Record<string, string>;
  bodyB64?: string;
  bodyEnc?: string;
  chunk?: string;
  error?: string;
}

interface PendingHTTP {
  resolve: (res: TunneledResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveSSE {
  id: string;
  path: string;
  buffer: string;
  onEvent: (eventName: string, data: string) => void;
  onClose?: () => void;
}

export interface TunneledResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bytes: Uint8Array;
  text: () => string;
  json: <T = unknown>() => T;
}

interface LiveSession {
  deviceId: string;
  sessionId: string;
  cipher: BrowserSessionCipher;
  pendingHttp: Map<string, PendingHTTP>;
  sseStreams: Map<string, ActiveSSE>;
}

interface PendingHandshake {
  deviceId: string;
  sessionId: string;
  clientEphPriv: CryptoKey;
  clientEphPubB64: string;
  clientNonceB64: string;
  daemonSignPub: Uint8Array;
  resolve: (sess: LiveSession, resp: HandshakeResp) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const ACTIVE_HOST_STORAGE_KEY = "clowder.relay.activeHostId";
const td = new TextDecoder();
const te = new TextEncoder();
const SUPPORTS_GZIP_STREAM = typeof DecompressionStream !== "undefined";

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  void writer.write(compressed as BufferSource).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = ds.readable.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function randomId(prefix: string): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return `${prefix}-${b64uEncode(b)}`;
}

export interface PhoneNameNavigatorLike {
  userAgent?: string;
  userAgentData?: {
    platform?: string;
    mobile?: boolean;
    getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
  };
}

const IGNORED_ANDROID_UA_TOKENS = new Set(["k", "wv", "mobile", "tablet", "u", "linux", "android"]);

function cleanAndroidModelCandidate(raw: string): string {
  const cleaned = raw.replace(/\s*Build\/.*$/i, "").trim();
  if (!cleaned || cleaned.length <= 1) return "";
  if (IGNORED_ANDROID_UA_TOKENS.has(cleaned.toLowerCase())) return "";
  if (/^[a-z]{2}(?:-[a-z]{2}|-[A-Z]{2}|-Hans|-Hant)$/.test(cleaned)) return "";
  return cleaned;
}

export function guessPhoneNameFromUA(ua: string, highEntropyModel?: string): string {
  const modelHint = cleanAndroidModelCandidate(highEntropyModel || "");
  if (/iPhone/i.test(ua)) return "iPhone Safari";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) {
    if (modelHint) return modelHint;
    const m = ua.match(/Android [^;)]*;\s*([^)]+)\)/i);
    if (m && m[1]) {
      for (const part of m[1].split(";")) {
        const candidate = cleanAndroidModelCandidate(part);
        if (candidate) return candidate;
      }
    }
    return tr("Android 手机", "Android phone");
  }
  if (modelHint) return modelHint;
  return tr("远程浏览器", "Remote browser");
}

export async function resolvePhoneName(nav?: PhoneNameNavigatorLike): Promise<string> {
  const source =
    nav ?? (typeof navigator !== "undefined" ? (navigator as PhoneNameNavigatorLike) : undefined);
  if (!source) return tr("手机浏览器", "Mobile browser");
  const ua = source.userAgent || "";
  let modelHint = "";
  if (typeof source.userAgentData?.getHighEntropyValues === "function") {
    try {
      const hints = await source.userAgentData.getHighEntropyValues(["model"]);
      if (typeof hints?.model === "string") {
        modelHint = hints.model;
      }
    } catch {
      // Ignore client-hints permission/browser errors and fall back to UA parsing.
    }
  }
  return guessPhoneNameFromUA(ua, modelHint);
}

function toRelayClientWSURL(relayHttpBase: string, token?: string): string {
  const u = new URL(relayHttpBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/relay/client`;
  if (token) {
    u.searchParams.set("token", token);
  }
  return u.toString();
}

function parseSSEChunks(
  stream: ActiveSSE,
  chunk: string,
): void {
  stream.buffer += chunk.replace(/\r\n/g, "\n");
  let sep = stream.buffer.indexOf("\n\n");
  while (sep >= 0) {
    const block = stream.buffer.slice(0, sep);
    stream.buffer = stream.buffer.slice(sep + 2);
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon >= 0 ? line.slice(0, colon) : line;
      let val = colon >= 0 ? line.slice(colon + 1) : "";
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "event") eventName = val || "message";
      else if (field === "data") dataLines.push(val);
    }
    if (dataLines.length > 0 || eventName !== "message") {
      stream.onEvent(eventName, dataLines.join("\n"));
    }
    sep = stream.buffer.indexOf("\n\n");
  }
}

class RelayClientManager {
  private remoteMode = false;
  private identity: ClientIdentity | null = null;
  private hosts = new Map<string, RelayHostState>();
  private activeHostId = "";
  private listeners = new Set<() => void>();
  private snapshot: RelayClientSnapshot = {
    remoteMode: false,
    hosts: [],
    activeHostId: "",
    relayConnected: false,
    relayState: "idle",
  };

  // Relay socket keyed by `${relayUrl}|${token || ""}`
  private sockets = new Map<string, WebSocket>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private hasEverConnected = false;
  private wakeInstalled = false;
  private pendingPings = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
  private sessions = new Map<string, LiveSession>(); // deviceId -> live session
  private sessionById = new Map<string, LiveSession>();
  private handshakes = new Map<string, PendingHandshake>(); // sessionId -> pending
  private connectingHost = new Map<string, Promise<LiveSession>>();
  private blobUrlCache = new Map<string, string>();

  isRemoteMode(): boolean {
    return this.remoteMode;
  }

  getActiveHostId(): string {
    return this.activeHostId;
  }

  getSnapshot(): RelayClientSnapshot {
    return this.snapshot;
  }

  private buildSnapshot(): RelayClientSnapshot {
    const hosts = Array.from(this.hosts.values(), (h) => ({ ...h }));
    let relayConnected = false;
    let relayConnecting = false;
    const openState = typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1;
    const connectingState = typeof WebSocket !== "undefined" ? WebSocket.CONNECTING : 0;
    for (const ws of this.sockets.values()) {
      if (ws.readyState === openState) {
        relayConnected = true;
        break;
      }
      if (ws.readyState === connectingState) {
        relayConnecting = true;
      }
    }
    let relayState: RelayClientSnapshot["relayState"] = "idle";
    if (relayConnected) {
      relayState = "connected";
    } else if (hosts.length > 0) {
      relayState = this.hasEverConnected && !relayConnecting ? "reconnecting" : this.hasEverConnected ? "reconnecting" : "connecting";
    }
    return {
      remoteMode: this.remoteMode,
      hosts,
      activeHostId: this.activeHostId,
      relayConnected,
      relayState,
    };
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot();
    for (const fn of Array.from(this.listeners)) {
      try {
        fn();
      } catch {
        // isolate subscriber errors
      }
    }
  }

  /** Called once at app boot. Detects if served from `clowder relay` or opened with `#pair=`. */
  async bootstrap(): Promise<{ remoteMode: boolean; pairError?: string }> {
    const rawHash = typeof window !== "undefined" ? window.location.hash : "";
    const hashPayload = rawHash.includes("pair=") ? parsePairingInput(rawHash) : null;

    let isRelayOrigin = Boolean(hashPayload);
    if (!isRelayOrigin && typeof fetch === "function") {
      try {
        const res = await fetch("/api/v1/health", { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as { mode?: string };
          if (data.mode === "relay") {
            isRelayOrigin = true;
          }
        }
      } catch {
        // Ignore network errors on boot
      }
    }

    if (!isRelayOrigin) {
      this.remoteMode = false;
      return { remoteMode: false };
    }

    this.remoteMode = true;
    this.installWakeListeners();
    this.identity = await loadOrCreateClientIdentity();
    const saved = await loadPairedHosts();
    for (const h of saved) {
      this.hosts.set(h.deviceId, { ...h, online: false, statusKnown: false, sessionReady: false });
    }

    const storedActive =
      typeof localStorage !== "undefined" ? localStorage.getItem(ACTIVE_HOST_STORAGE_KEY) ?? "" : "";
    if (storedActive && this.hosts.has(storedActive)) {
      this.activeHostId = storedActive;
    } else if (saved.length > 0) {
      this.activeHostId = saved[0].deviceId;
    }

    this.ensureSocketsForAllHosts();
    this.emit();

    let pairError: string | undefined;
    if (hashPayload) {
      // Immediately scrub pairing secret from address bar & history.
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {
        // ignore
      }
      try {
        await this.pairFromPayload(rawHash);
      } catch (err) {
        pairError = err instanceof Error ? err.message : String(err);
      }
    } else if (this.activeHostId) {
      // Best-effort warm up active host session
      void this.ensureSession(this.activeHostId).catch(() => {});
    }

    return { remoteMode: true, pairError };
  }

  setActiveHost(deviceId: string): void {
    if (!this.hosts.has(deviceId)) return;
    if (this.activeHostId === deviceId) return;
    this.activeHostId = deviceId;
    try {
      localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, deviceId);
    } catch {
      // ignore
    }
    this.emit();
    void this.ensureSession(deviceId).catch(() => {});
  }

  async removeHost(deviceId: string): Promise<void> {
    this.dropSession(deviceId, "removed");
    this.hosts.delete(deviceId);
    await deletePairedHost(deviceId);
    if (this.activeHostId === deviceId) {
      const next = Array.from(this.hosts.keys())[0] ?? "";
      this.activeHostId = next;
      try {
        if (next) localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, next);
        else localStorage.removeItem(ACTIVE_HOST_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    this.sendWatchOnAllSockets();
    this.emit();
  }

  async pairFromPayload(rawInput: string): Promise<RelayHostState> {
    const parsed = parsePairingInput(rawInput);
    if (!parsed) {
      throw new Error(tr("无效的配对链接或二维码内容", "Invalid pairing link or QR code"));
    }
    if (!this.identity) {
      this.identity = await loadOrCreateClientIdentity();
    }
    const now = new Date().toISOString();
    const hostState: RelayHostState = {
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName,
      relayUrl: parsed.relay,
      token: parsed.token,
      signPubB64: parsed.signPub,
      fingerprint: formatFingerprint(parsed.deviceId),
      pairedAt: now,
      lastConnectedAt: now,
      online: true,
      statusKnown: true,
      sessionReady: false,
    };
    const prevHost = this.hosts.get(parsed.deviceId);
    this.hosts.set(parsed.deviceId, hostState);
    this.emit();

    let sess: LiveSession;
    try {
      const ws = await this.openOrGetSocket(parsed.relay, parsed.token);
      const pairSecret = b64uDecode(parsed.pairSecret);
      sess = await this.performHandshake(ws, hostState, pairSecret);
    } catch (err) {
      if (prevHost) {
        this.hosts.set(parsed.deviceId, prevHost);
      } else {
        this.hosts.delete(parsed.deviceId);
      }
      this.emit();
      throw err;
    }
    this.sessions.set(hostState.deviceId, sess);
    this.sessionById.set(sess.sessionId, sess);

    const savedHost: PairedHost = {
      deviceId: hostState.deviceId,
      deviceName: hostState.deviceName,
      relayUrl: hostState.relayUrl,
      token: hostState.token,
      signPubB64: hostState.signPubB64,
      fingerprint: hostState.fingerprint,
      pairedAt: now,
      lastConnectedAt: now,
    };
    await savePairedHost(savedHost);
    this.activeHostId = hostState.deviceId;
    try {
      localStorage.setItem(ACTIVE_HOST_STORAGE_KEY, hostState.deviceId);
    } catch {
      // ignore
    }
    this.sendWatchOnAllSockets();
    this.emit();
    return hostState;
  }

  private installWakeListeners(): void {
    if (this.wakeInstalled || typeof window === "undefined") return;
    this.wakeInstalled = true;
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      this.wakeAndVerify();
    };
    window.addEventListener("online", onWake);
    window.addEventListener("focus", onWake);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onWake);
    }
  }

  /** Immediately resumes relay sockets after mobile sleep/backgrounding and checks half-open tunnels. */
  wakeAndVerify(): void {
    if (!this.remoteMode || this.hosts.size === 0) return;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();

    const seen = new Set<string>();
    for (const h of this.hosts.values()) {
      const key = this.socketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      const ws = this.sockets.get(key);
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        this.reconnectAttempts.set(key, 0);
        void this.openOrGetSocket(h.relayUrl, h.token).catch(() => {
          this.scheduleSocketReconnect(h.relayUrl, h.token);
        });
      } else if (ws.readyState === WebSocket.OPEN) {
        this.sendWatchForSocket(key, ws);
        // Probe active host's E2EE tunnel to catch silently dead sockets after phone sleep.
        const activeSess = this.activeHostId ? this.sessions.get(this.activeHostId) : undefined;
        if (activeSess && this.socketKey(h.relayUrl, h.token) === key) {
          void this.probeSessionOrReset(activeSess, key, ws);
        }
      }
    }
  }

  private async probeSessionOrReset(sess: LiveSession, key: string, ws: WebSocket): Promise<void> {
    const pingId = randomId("p");
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(pingId);
        resolve(false);
      }, 4000);
      this.pendingPings.set(pingId, {
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
        timer,
      });
      void this.sendEncrypted(sess, { t: "ping", id: pingId }).catch(() => {
        clearTimeout(timer);
        this.pendingPings.delete(pingId);
        resolve(false);
      });
    });
    if (!ok && this.sockets.get(key) === ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  private socketKey(relayUrl: string, token?: string): string {
    return `${relayUrl.replace(/\/+$/, "")}|${token ?? ""}`;
  }

  private ensureSocketsForAllHosts(): void {
    const seen = new Set<string>();
    for (const h of this.hosts.values()) {
      const key = this.socketKey(h.relayUrl, h.token);
      if (seen.has(key)) continue;
      seen.add(key);
      void this.openOrGetSocket(h.relayUrl, h.token).catch(() => {});
    }
  }

  private openOrGetSocket(relayUrl: string, token?: string): Promise<WebSocket> {
    const key = this.socketKey(relayUrl, token);
    const existing = this.sockets.get(key);
    if (existing && existing.readyState === WebSocket.OPEN) {
      return Promise.resolve(existing);
    }
    if (existing && existing.readyState === WebSocket.CONNECTING) {
      return new Promise((resolve, reject) => {
        const onOpen = () => {
          cleanup();
          resolve(existing);
        };
        const onErr = () => {
          cleanup();
          reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server")));
        };
        const cleanup = () => {
          existing.removeEventListener("open", onOpen);
          existing.removeEventListener("error", onErr);
          existing.removeEventListener("close", onErr);
        };
        existing.addEventListener("open", onOpen);
        existing.addEventListener("error", onErr);
        existing.addEventListener("close", onErr);
      });
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(toRelayClientWSURL(relayUrl, token));
      this.sockets.set(key, ws);
      let settled = false;

      ws.addEventListener("open", () => {
        settled = true;
        this.hasEverConnected = true;
        this.reconnectAttempts.set(key, 0);
        this.sendWatchForSocket(key, ws);
        this.emit();
        resolve(ws);
      });

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        let env: WireEnvelope;
        try {
          env = JSON.parse(ev.data) as WireEnvelope;
        } catch {
          return;
        }
        void this.handleEnvelope(env);
      });

      ws.addEventListener("close", () => {
        if (this.sockets.get(key) === ws) {
          this.sockets.delete(key);
        }
        // Mark sessions dropped & status unknown while relay socket reconnects (avoid false "offline" screen).
        for (const h of this.hosts.values()) {
          if (this.socketKey(h.relayUrl, h.token) === key) {
            h.statusKnown = false;
            h.sessionReady = false;
            this.dropSession(h.deviceId, "relay_disconnected");
          }
        }
        this.emit();
        if (!settled) {
          settled = true;
          reject(new Error(tr("中继连接已断开", "Relay connection closed")));
        }
        // Schedule reconnect if hosts still use this relay
        this.scheduleSocketReconnect(relayUrl, token);
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          reject(new Error(tr("无法连接到中继服务器", "Cannot connect to relay server")));
        }
      });
    });
  }

  private scheduleSocketReconnect(relayUrl: string, token?: string): void {
    const key = this.socketKey(relayUrl, token);
    if (this.reconnectTimers.has(key)) return;
    const stillUsed = Array.from(this.hosts.values()).some(
      (h) => this.socketKey(h.relayUrl, h.token) === key,
    );
    if (!stillUsed) return;
    const attempt = this.reconnectAttempts.get(key) ?? 0;
    const delays = [600, 1200, 2500, 5000];
    const delay = delays[Math.min(attempt, delays.length - 1)];
    this.reconnectAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(key);
      void this.openOrGetSocket(relayUrl, token).catch(() => {
        this.scheduleSocketReconnect(relayUrl, token);
      });
    }, delay);
    this.reconnectTimers.set(key, timer);
  }

  private sendWatchOnAllSockets(): void {
    for (const [key, ws] of this.sockets.entries()) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendWatchForSocket(key, ws);
      }
    }
  }

  private sendWatchForSocket(key: string, ws: WebSocket): void {
    const deviceIds = Array.from(this.hosts.values())
      .filter((h) => this.socketKey(h.relayUrl, h.token) === key)
      .map((h) => h.deviceId);
    ws.send(JSON.stringify({ op: "watch", deviceIds }));
  }

  private async performHandshake(
    ws: WebSocket,
    host: RelayHostState,
    pairSecret?: Uint8Array,
  ): Promise<LiveSession> {
    if (!this.identity) {
      this.identity = await loadOrCreateClientIdentity();
    }
    const sessionId = randomId("s");
    const eph = await generateEphemeralECDH();
    const nonce = new Uint8Array(16);
    crypto.getRandomValues(nonce);
    const nonceB64 = b64uEncode(nonce);

    const t1 = buildHandshakeInitTranscript(
      host.deviceId,
      this.identity.clientId,
      eph.publicRawB64,
      nonceB64,
    );
    const sig = await signRawECDSA(this.identity.privateKey, t1);
    const payload: Record<string, string> = {
      clientId: this.identity.clientId,
      clientSignPub: this.identity.signPubB64,
      clientEphPub: eph.publicRawB64,
      clientNonce: nonceB64,
      clientName: await resolvePhoneName(),
      sig: b64uEncode(sig),
    };
    if (pairSecret && pairSecret.length > 0) {
      payload.pairProof = b64uEncode(await computePairProof(pairSecret, t1));
    }

    return new Promise<LiveSession>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakes.delete(sessionId);
        reject(new Error(tr("与目标电脑握手超时", "Handshake with host timed out")));
      }, 12000);

      this.handshakes.set(sessionId, {
        deviceId: host.deviceId,
        sessionId,
        clientEphPriv: eph.privateKey,
        clientEphPubB64: eph.publicRawB64,
        clientNonceB64: nonceB64,
        daemonSignPub: b64uDecode(host.signPubB64),
        resolve: (sess, resp) => {
          host.deviceName = resp.deviceName || host.deviceName;
          host.daemonVersion = resp.daemonVersion;
          host.online = true;
          host.statusKnown = true;
          host.sessionReady = true;
          host.lastError = undefined;
          host.lastConnectedAt = new Date().toISOString();
          void savePairedHost({
            deviceId: host.deviceId,
            deviceName: host.deviceName,
            relayUrl: host.relayUrl,
            token: host.token,
            signPubB64: host.signPubB64,
            fingerprint: host.fingerprint,
            pairedAt: host.pairedAt,
            lastConnectedAt: host.lastConnectedAt,
          });
          this.emit();
          resolve(sess);
        },
        reject: (err) => {
          host.sessionReady = false;
          host.lastError = err.message;
          this.emit();
          reject(err);
        },
        timer,
      });

      ws.send(
        JSON.stringify({
          op: "hs_init",
          deviceId: host.deviceId,
          sessionId,
          payload,
        }),
      );
    });
  }

  async ensureSession(deviceId?: string): Promise<LiveSession> {
    const targetId = deviceId || this.activeHostId;
    if (!targetId) throw new Error(tr("尚未配对任何电脑", "No computer paired yet"));
    const existing = this.sessions.get(targetId);
    if (existing) return existing;

    const inFlight = this.connectingHost.get(targetId);
    if (inFlight) return inFlight;

    const host = this.hosts.get(targetId);
    if (!host) throw new Error(tr("未找到目标电脑", "Target computer not found"));

    const promise = (async () => {
      try {
        const ws = await this.openOrGetSocket(host.relayUrl, host.token);
        const sess = await this.performHandshake(ws, host);
        this.sessions.set(targetId, sess);
        this.sessionById.set(sess.sessionId, sess);
        return sess;
      } finally {
        this.connectingHost.delete(targetId);
      }
    })();
    this.connectingHost.set(targetId, promise);
    return promise;
  }

  private dropSession(deviceId: string, reason: string): void {
    const sess = this.sessions.get(deviceId);
    if (!sess) return;
    this.sessions.delete(deviceId);
    this.sessionById.delete(sess.sessionId);
    for (const p of sess.pendingHttp.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    sess.pendingHttp.clear();
    for (const s of sess.sseStreams.values()) {
      s.onClose?.();
    }
    sess.sseStreams.clear();
    const h = this.hosts.get(deviceId);
    if (h) {
      h.sessionReady = false;
    }
  }

  private async handleEnvelope(env: WireEnvelope): Promise<void> {
    if (env.op === "device_status" && env.deviceId) {
      const h = this.hosts.get(env.deviceId);
      if (h) {
        const wasReady = h.online && h.statusKnown && h.sessionReady;
        h.online = Boolean(env.online);
        h.statusKnown = true;
        if (env.deviceName) h.deviceName = env.deviceName;
        if (!h.online) {
          this.dropSession(h.deviceId, "device_offline");
        } else if (!wasReady && h.deviceId === this.activeHostId) {
          void this.ensureSession(h.deviceId).catch(() => {});
        }
        this.emit();
      }
      return;
    }

    if (env.op === "hs_resp" && env.sessionId) {
      const hs = this.handshakes.get(env.sessionId);
      if (!hs) return;
      this.handshakes.delete(env.sessionId);
      clearTimeout(hs.timer);
      try {
        const resp = env.payload as HandshakeResp;
        if (!this.identity) throw new Error("missing client identity");
        const t2 = buildHandshakeRespTranscript(
          hs.deviceId,
          this.identity.clientId,
          hs.clientEphPubB64,
          hs.clientNonceB64,
          resp.daemonEphPub,
          resp.daemonNonce,
        );
        const ok = await verifyRawECDSA(hs.daemonSignPub, t2, b64uDecode(resp.sig));
        if (!ok) {
          throw new Error(
            tr(
              "设备公钥签名校验失败（疑似中间人攻击，已中止连接）",
              "Host public key signature verification failed (possible MITM attack — connection aborted)",
            ),
          );
        }
        const cipher = await BrowserSessionCipher.derive(
          hs.sessionId,
          hs.clientEphPriv,
          b64uDecode(resp.daemonEphPub),
          t2,
        );
        const sess: LiveSession = {
          deviceId: hs.deviceId,
          sessionId: hs.sessionId,
          cipher,
          pendingHttp: new Map(),
          sseStreams: new Map(),
        };
        hs.resolve(sess, resp);
      } catch (err) {
        hs.reject(err instanceof Error ? err : new Error(String(err)));
      }
      return;
    }

    if (env.op === "error" && env.sessionId) {
      const hs = this.handshakes.get(env.sessionId);
      if (hs) {
        this.handshakes.delete(env.sessionId);
        clearTimeout(hs.timer);
        const msg =
          env.error === "device_offline"
            ? tr("目标电脑当前离线", "Target computer is currently offline")
            : env.error === "client not paired"
              ? tr("配对已失效，请重新扫码配对", "Pairing expired — please scan QR code again")
              : env.error || tr("连接失败", "Connection failed");
        hs.reject(new Error(msg));
      }
      return;
    }

    if (env.op === "session_close" && env.sessionId) {
      const sess = this.sessionById.get(env.sessionId);
      if (sess) {
        this.dropSession(sess.deviceId, env.error || "session_closed");
        this.emit();
      }
      return;
    }

    if (env.op === "frame" && env.sessionId && typeof env.seq === "number" && env.ct) {
      const sess = this.sessionById.get(env.sessionId);
      if (!sess) return;
      let tf: TunnelFrame;
      try {
        tf = await sess.cipher.openJson<TunnelFrame>(env.seq, env.ct);
      } catch {
        this.dropSession(sess.deviceId, "decryption_failed");
        this.emit();
        return;
      }
      if (tf.t === "pong" && tf.id) {
        const p = this.pendingPings.get(tf.id);
        if (p) {
          this.pendingPings.delete(tf.id);
          p.resolve();
        }
      } else if (tf.t === "http_res" && tf.id) {
        const pending = sess.pendingHttp.get(tf.id);
        if (!pending) return;
        sess.pendingHttp.delete(tf.id);
        clearTimeout(pending.timer);
        let bytes = tf.bodyB64 ? b64StdDecode(tf.bodyB64) : new Uint8Array(0);
        if (tf.bodyEnc === "gzip" && bytes.byteLength > 0) {
          try {
            bytes = await gunzipBytes(bytes);
          } catch {
            pending.reject(new Error(tr("响应解压失败", "Failed to decompress response")));
            return;
          }
        }
        const status = tf.status ?? 200;
        pending.resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: status >= 200 && status < 300 ? "OK" : "Error",
          headers: tf.headers ?? {},
          bytes,
          text: () => td.decode(bytes),
          json: <T = unknown>() => JSON.parse(td.decode(bytes)) as T,
        });
      } else if (tf.t === "sse_chunk" && tf.id && typeof tf.chunk === "string") {
        const stream = sess.sseStreams.get(tf.id);
        if (stream) {
          parseSSEChunks(stream, tf.chunk);
        }
      } else if (tf.t === "sse_close" && tf.id) {
        const stream = sess.sseStreams.get(tf.id);
        if (stream) {
          sess.sseStreams.delete(tf.id);
          stream.onClose?.();
        }
      }
    }
  }

  private async sendEncrypted(sess: LiveSession, frame: TunnelFrame): Promise<void> {
    const host = this.hosts.get(sess.deviceId);
    if (!host) throw new Error(tr("目标设备不存在", "Target device does not exist"));
    const ws = await this.openOrGetSocket(host.relayUrl, host.token);
    const { seq, ctB64 } = await sess.cipher.sealJson(frame);
    ws.send(
      JSON.stringify({
        op: "frame",
        deviceId: sess.deviceId,
        sessionId: sess.sessionId,
        seq,
        ct: ctB64,
      }),
    );
  }

  async request(
    path: string,
    init?: RequestInit & { timeoutMs?: number },
    deviceId?: string,
  ): Promise<TunneledResponse> {
    const sess = await this.ensureSession(deviceId);
    const reqId = randomId("r");
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (SUPPORTS_GZIP_STREAM) {
      headers["X-Clowder-Accept-Gzip"] = "1";
    }
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        Object.assign(headers, init.headers);
      }
    }

    let bodyB64: string | undefined;
    if (init?.body != null) {
      if (typeof init.body === "string") {
        bodyB64 = b64StdEncode(te.encode(init.body));
      } else if (init.body instanceof Uint8Array) {
        bodyB64 = b64StdEncode(init.body);
      } else if (init.body instanceof ArrayBuffer) {
        bodyB64 = b64StdEncode(new Uint8Array(init.body));
      } else if (typeof Blob !== "undefined" && init.body instanceof Blob) {
        bodyB64 = b64StdEncode(new Uint8Array(await init.body.arrayBuffer()));
      } else if (typeof FormData !== "undefined" && init.body instanceof FormData) {
        // Encode multipart FormData via synthetic Response for full attachment upload compatibility!
        const res = new Response(init.body);
        const ct = res.headers.get("Content-Type");
        if (ct) headers["Content-Type"] = ct;
        bodyB64 = b64StdEncode(new Uint8Array(await res.arrayBuffer()));
      }
    }

    const timeoutMs = init?.timeoutMs && init.timeoutMs > 0 ? init.timeoutMs : 25000;

    return new Promise<TunneledResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        sess.pendingHttp.delete(reqId);
        reject(new Error(tr("远程请求超时", "Remote request timed out")));
      }, timeoutMs);

      sess.pendingHttp.set(reqId, { resolve, reject, timer });

      void this.sendEncrypted(sess, {
        t: "http_req",
        id: reqId,
        method,
        path,
        headers,
        bodyB64,
      }).catch((err) => {
        clearTimeout(timer);
        sess.pendingHttp.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  openSSE(
    path: string,
    onEvent: (eventName: string, data: string) => void,
    onClose?: () => void,
    deviceId?: string,
  ): () => void {
    const targetId = deviceId || this.activeHostId;
    const sseId = randomId("e");
    let closed = false;
    let activeSess: LiveSession | null = null;

    void this.ensureSession(targetId)
      .then(async (sess) => {
        if (closed) return;
        activeSess = sess;
        sess.sseStreams.set(sseId, {
          id: sseId,
          path,
          buffer: "",
          onEvent,
          onClose: () => {
            if (!closed) onClose?.();
          },
        });
        await this.sendEncrypted(sess, {
          t: "sse_open",
          id: sseId,
          path,
        });
      })
      .catch(() => {
        if (!closed) onClose?.();
      });

    return () => {
      if (closed) return;
      closed = true;
      if (activeSess) {
        activeSess.sseStreams.delete(sseId);
        void this.sendEncrypted(activeSess, { t: "sse_close", id: sseId }).catch(() => {});
      }
    };
  }

  async fetchBlobUrl(path: string, deviceId?: string): Promise<string> {
    const key = `${deviceId || this.activeHostId}|${path}`;
    const cached = this.blobUrlCache.get(key);
    if (cached) return cached;
    const res = await this.request(path, { method: "GET" }, deviceId);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mime = res.headers["Content-Type"] || "application/octet-stream";
    const ab = res.bytes.buffer.slice(res.bytes.byteOffset, res.bytes.byteOffset + res.bytes.byteLength) as ArrayBuffer;
    const url = URL.createObjectURL(new Blob([ab], { type: mime }));
    this.blobUrlCache.set(key, url);
    return url;
  }
}

export const relayClient = new RelayClientManager();
