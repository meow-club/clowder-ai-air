import { X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, subscribeGlobalEvents, type PluginInfo } from "../lib/api";
import { handlePluginCopyText } from "../lib/pluginCopyText";
import { handlePluginState } from "../lib/pluginState";
import { useUIStyle } from "../lib/uiStyle";
import "./PluginViewFrame.css";
export interface ActivePluginSlot { key: string; pluginId: string; entry: string; title: string }
interface ContentSource { url: string; name: string; size?: number }
const MAX_BYTES = 32 * 1024 * 1024;
let activePlugins: PluginInfo[] = [];
let booted = false, loaded = false;
const listeners = new Set<() => void>();
function publishPlugins(list: PluginInfo[]) {
  activePlugins = list.filter((p) => p.enabled && p.status === "active" && p.kind === "extension");
  loaded = true; for (const cb of [...listeners]) cb();
}
async function refreshPlugins() {
  try { publishPlugins((await api.listPlugins()).plugins ?? []); } catch { /* keep last known */ }
}
function subscribePlugins(cb: () => void) {
  listeners.add(cb);
  if (!booted) {
    booted = true;
    subscribeGlobalEvents({ onReady: () => { if (!loaded) void refreshPlugins(); }, onPluginsUpdated: ({ plugins }) => publishPlugins(plugins ?? []) });
    void refreshPlugins();
  }
  return () => { listeners.delete(cb); };
}
const useActivePlugins = () => useSyncExternalStore(subscribePlugins, () => activePlugins, () => activePlugins);
const slotOf = (p: PluginInfo, entry: string, title?: string): ActivePluginSlot => ({ key: `${p.id}:${entry}`, pluginId: p.id, entry, title: title?.trim() || p.name });
export function usePluginSlots(slot: "composer_toolbar" | "sidebar_nav"): ActivePluginSlot[] {
  return useActivePlugins().flatMap((p) => (p.uiSlots ?? []).filter((s) => s?.slot === slot && s.entry?.trim()).map((s) => slotOf(p, s.entry, s.title)));
}
export function useContentProvider(fileName?: string): ActivePluginSlot | null {
  const plugins = useActivePlugins();
  const lower = fileName?.toLowerCase();
  if (!lower) return null;
  for (const p of plugins) for (const cp of p.contentProviders ?? []) {
    if (cp?.entry?.trim() && Array.isArray(cp.extensions) && cp.extensions.some((raw) => typeof raw === "string" && raw.trim().length > 1 && lower.endsWith((raw.startsWith(".") ? raw : `.${raw}`).toLowerCase()))) return slotOf(p, cp.entry, cp.title);
  }
  return null;
}
async function digestHex(bytes: ArrayBuffer): Promise<string> {
  if (!crypto?.subtle) throw new Error("当前环境不支持文件校验");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
// Only host-selected topic-file / work-snapshot endpoints are readable; plugin messages never supply URLs.
async function fetchSource(src: ContentSource): Promise<{ bytes: ArrayBuffer; sha256: string }> {
  if (!src.url.startsWith("/api/v1/") || /[\\\s]/.test(src.url)) throw new Error("文件地址无效");
  const u = new URL(src.url, location.origin);
  const ok = u.origin === location.origin && !u.username && !u.password &&
    ((/^\/api\/v1\/topics\/[^/]+\/file$/.test(u.pathname) && Boolean(u.searchParams.get("path")) && (u.searchParams.get("download") === "1" || u.searchParams.get("raw") === "1")) ||
      (/^\/api\/v1\/works\/[^/]+\/versions\/\d+\/raw$/.test(u.pathname) && (!u.search || u.searchParams.get("download") === "1")));
  if (!ok) throw new Error("文件地址无效");
  if (typeof src.size === "number" && src.size > MAX_BYTES) throw new Error("文件超过 32 MiB");
  const res = await fetch(u.pathname + u.search, { cache: "no-store", credentials: "same-origin", redirect: "error" });
  if (!res.ok) throw new Error(`无法读取文件 (${res.status})`);
  if (Number(res.headers.get("content-length") || 0) > MAX_BYTES) throw new Error("文件超过 32 MiB");
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_BYTES) throw new Error("文件超过 32 MiB");
  return { bytes, sha256: await digestHex(bytes) };
}
interface PluginViewFrameProps { mode: "composer_toolbar" | "sidebar_nav" | "content_provider"; pluginId: string; entry: string; title: string; className?: string; source?: ContentSource | null; onInsertText?: (text: string) => void; onClose?: () => void; onOpenWork?: (workId: string, version?: number) => void }
export function PluginViewFrame({ mode, pluginId, entry, title, className, source = null, onInsertText, onClose, onOpenWork }: PluginViewFrameProps) {
  const { uiStyle } = useUIStyle();
  const [theme, setTheme] = useState<"light" | "dark">(() => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const latest = useRef({ mode, source, onInsertText, onClose, onOpenWork });
  latest.current = { mode, source, onInsertText, onClose, onOpenWork };
  const entryPath = entry.split("/").filter((seg) => seg && seg !== "." && seg !== "..").map(encodeURIComponent).join("/");
  const src = entryPath ? `/api/v1/plugins/${encodeURIComponent(pluginId)}/view/${entryPath}?theme=${theme}&uiStyle=${encodeURIComponent(uiStyle)}` : "";
  useEffect(() => {
    if (!src) return;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current, win = frame?.contentWindow;
      if (!frame || !win || event.source !== win || event.origin !== "null") return;
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const { requestId, intent } = data as Record<string, unknown>;
      if (typeof requestId !== "string" || !requestId || requestId.length > 128 || /\s/.test(requestId)) return;
      const alive = () => frameRef.current === frame && frame.isConnected && frame.contentWindow === win;
      const reply = (ok: boolean, result: unknown) => { if (alive()) win.postMessage({ requestId, ok, result }, "*"); };
      const run = async () => {
        const props = latest.current, s = props.source;
        if (intent === "insertComposerText") {
          if (props.mode !== "composer_toolbar") return reply(false, "当前挂点不支持该操作");
          if (typeof data.text !== "string" || !data.text || data.text.length > 8000) return reply(false, "文本无效或过长");
          reply(true, null); props.onInsertText?.(data.text); props.onClose?.(); return;
        }
        if (intent === "readPluginState" || intent === "writePluginState") {
          return handlePluginState(data as Record<string, unknown>, props.mode, pluginId, reply);
        }
        if (intent === "copyText") {
          return handlePluginCopyText(data as Record<string, unknown>, reply);
        }
        if (intent === "readScopedContext") {
          if (props.mode === "sidebar_nav") {
            const h = await api.getHealth({ timeoutMs: 3000 }).catch(() => ({} as { version?: string; os?: string }));
            if (!alive()) return;
            return reply(true, { hostVersion: String(h.version ?? "").trim().slice(0, 64), os: String(h.os ?? "").trim().slice(0, 32) });
          }
          if (props.mode === "content_provider") {
            if (!s?.url || !s.name) return reply(false, "未选择可读取的文件");
            const file = await fetchSource(s);
            if (!alive()) return;
            return reply(true, { file: { name: s.name, sha256: file.sha256, bytes: file.bytes } });
          }
          return reply(false, "当前挂点不支持该操作");
        }
        if (intent === "openWork") {
          if (props.mode !== "content_provider" || !s?.url || !s.name.toLowerCase().endsWith(".docx")) return reply(false, "仅支持正在查看的 DOCX 文档");
          const { sha256, bytes } = data;
          if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || !(bytes instanceof ArrayBuffer) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) return reply(false, "修订文件无效或超过 32 MiB");
          if (!alive()) return;
          const current = await fetchSource(s);
          if (!alive()) return;
          if (current.sha256 !== sha256) return reply(false, "原件已变化，请重新打开文档");
          if (!window.confirm(`将「${s.name}」的修订副本存入作品库？原文件不会被修改。`)) return reply(false, "已取消");
          if (!alive()) return;
          const stem = s.name.replace(/\.[^.]+$/, "") || "document", form = new FormData();
          form.append("file", new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), `${stem}-修订.docx`);
          form.append("slug", `doc-${sha256.slice(0, 12)}-${stem}`);
          form.append("title", `${stem}（修订）`); form.append("note", "插件导出修订副本");
          const res = await fetch("/api/v1/works", { method: "POST", body: form });
          if (!res.ok) throw new Error(`保存作品失败 (${res.status})`);
          const out = (await res.json()) as { work?: { id?: string }; version?: { version?: number } };
          const workId = out.work?.id;
          if (typeof workId !== "string" || !workId) throw new Error("没有收到作品编号");
          if (!alive()) return;
          reply(true, { workId });
          window.setTimeout(() => { if (alive()) latest.current.onOpenWork?.(workId, out.version?.version); }, 1000);
          return;
        }
        reply(false, "不支持的操作");
      };
      void run().catch((err) => reply(false, err instanceof Error ? err.message : "操作失败，请稍后重试"));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [src]);
  if (!src) return null;
  const frame = <iframe ref={frameRef} key={`${src}|${source?.url ?? ""}|${source?.name ?? ""}`} src={src} title={title} sandbox="allow-scripts" className={className ?? (mode === "sidebar_nav" ? "plugin-panel-frame" : undefined)} />;
  if (mode !== "sidebar_nav") return frame;
  return (
    <section className="plugin-panel"><header className="plugin-panel-head"><span className="plugin-panel-title">{title}</span><button type="button" className="plugin-panel-close" aria-label="关闭面板" title="关闭面板" onClick={onClose}><X size={14} /></button></header>{frame}</section>
  );
}
