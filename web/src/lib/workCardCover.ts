import type { WorkCover } from "./api.ts";

export const VIDEO_THUMB_OBSERVER_ROOT_MARGIN = "0px";
export const MAX_VIDEO_THUMB_CACHE = 32;
export const MAX_PPTX_COVER_CACHE = 128;
export const VIDEO_THUMB_MAX_WIDTH = 384;
export const VIDEO_THUMB_TIMEOUT_MS = 8000;

const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/;

export interface VideoThumbEntry { dataUrl: string; duration?: number; isPortrait: boolean }

/** Simple insertion-ordered LRU cache bounded to maxSize entries. */
export class BoundedLRU<K, V> {
  private readonly maxSize: number;
  private readonly map = new Map<K, V>();
  constructor(maxSize: number) { this.maxSize = Math.max(1, Math.floor(maxSize)); }
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
  has(key: K): boolean { return this.map.has(key); }
  get size(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
}

interface QueuedTask { cancelled: boolean; run: (isCancelled: () => boolean) => Promise<void>; done: () => void }

/** Global single-flight (concurrency=1) serial queue with cancellation for queued tasks. */
export class SerialTaskQueue {
  private running = false;
  private readonly pending: QueuedTask[] = [];
  enqueue(run: (isCancelled: () => boolean) => Promise<void>): { cancel: () => void; promise: Promise<void> } {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => { done = resolve; });
    const task: QueuedTask = { cancelled: false, run, done };
    this.pending.push(task);
    this.drain();
    return {
      cancel: () => {
        if (task.cancelled) return;
        task.cancelled = true;
        const idx = this.pending.indexOf(task);
        if (idx >= 0) { this.pending.splice(idx, 1); task.done(); }
      },
      promise,
    };
  }
  get pendingCount(): number { return this.pending.length; }
  private drain(): void {
    if (this.running) return;
    const next = this.pending.shift();
    if (!next) return;
    if (next.cancelled) { next.done(); this.drain(); return; }
    this.running = true;
    void next.run(() => next.cancelled).catch(() => {}).finally(() => {
      next.done();
      this.running = false;
      this.drain();
    });
  }
}

export const videoThumbCache = new BoundedLRU<string, VideoThumbEntry>(MAX_VIDEO_THUMB_CACHE);
export const pptxCoverCache = new BoundedLRU<string, WorkCover | null>(MAX_PPTX_COVER_CACHE);
export const videoDecodeQueue = new SerialTaskQueue();

export const workCoverCacheKey = (hostId: string, workId: string, version: number): string =>
  `${hostId || "local"}::${workId}::${version}`;

export function isPptxFile(fileName?: string, mimeType?: string): boolean {
  const base = (fileName ?? "").trim().split(/[\\/]/).pop()?.split(/[?#]/)[0].toLowerCase() ?? "";
  return base.endsWith(".pptx") || (mimeType ?? "").split(";")[0].trim().toLowerCase() === PPTX_MIME;
}

export const computeVideoSeekTime = (duration: number): number =>
  Number.isFinite(duration) && duration > 0 ? Math.min(1, duration / 2) : 0;

export function computeVideoThumbDimensions(videoWidth: number, videoHeight: number, maxWidth = VIDEO_THUMB_MAX_WIDTH) {
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0) return null;
  const scale = videoWidth > maxWidth ? maxWidth / videoWidth : 1;
  return {
    width: Math.max(1, Math.round(videoWidth * scale)),
    height: Math.max(1, Math.round(videoHeight * scale)),
    isPortrait: videoHeight > videoWidth,
  };
}

export function formatVideoDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function pickCoverColors(bgHex?: string): { background?: string; color?: string } {
  const m = HEX_COLOR_RE.exec((bgHex ?? "").trim());
  if (!m) return {};
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return { background: `#${m[1].toUpperCase()}`, color: 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.36 ? "#FFFFFF" : "#282521" };
}
