import { FileText, Puzzle, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { api, subscribeGlobalEvents } from "../lib/api";
import { matchesFileExtension, validatePluginBridgeEvent } from "./PluginSlotFrame.bridge";
import "./PluginSlotFrame.css";

type Surface = { slot?: string; title?: string; entry: string; extensions?: string[] };
type Plugin = { id: string; name: string; status: string; uiSlots?: Surface[]; contentProviders?: Surface[] };
type Props = {
  slot: string;
  topicId?: string;
  onInsert?: (text: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenWork?: (workId: string) => void;
  filePath?: string;
};
type Entry = { plugin: Plugin; page: Surface; path?: string };
type Grant = { handle: string; name: string; sha256: string };

// Share the existing event stream. A reload also invalidates open frames and file grants.
let catalog: Plugin[] = [];
const listeners = new Set<() => void>();
let detach: () => void;
let revision = 0;
function update(plugins: Plugin[]) {
  revision++;
  catalog = plugins.filter((p) => p.status === "active");
  listeners.forEach((notify) => notify());
}
function refresh() {
  const current = ++revision;
  api.listPlugins().then(({ plugins }) => {
    if (current === revision) update(plugins);
  }).catch(() => { if (current === revision) update([]); });
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    detach = subscribeGlobalEvents({ onReady: refresh, onPluginsUpdated: ({ plugins }) => update(plugins) });
    refresh();
    window.addEventListener("online", refresh);
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      detach();
      window.removeEventListener("online", refresh);
      catalog = [];
      revision++;
    }
  };
}
const style: Record<string, string> = {
  composer_toolbar: "composer-tool-btn",
  sidebar_nav: "sb-nav-item",
  scene_tab: "icon-btn",
  settings_tab: "settings-nav-item",
};

export function PluginSlotFrame(props: Props) {
  const plugins = useSyncExternalStore(subscribe, () => catalog);
  const [active, select] = useState<Entry>();
  const entries: Entry[] = [];
  for (const plugin of plugins) {
    for (const page of plugin.uiSlots ?? []) {
      if (page.slot === props.slot) entries.push({ plugin, page });
    }
    for (const page of plugin.contentProviders ?? []) {
      if (props.filePath && matchesFileExtension(props.filePath, page.extensions)) {
        entries.push({ plugin, page, path: props.filePath });
      }
    }
  }
  useEffect(() => select(undefined), [plugins, props.topicId, props.filePath]);
  return <>
    {entries.map(({ plugin, page, path }) => {
      const Icon = path ? FileText : Puzzle;
      const title = page.title || plugin.name;
      const compact = props.slot === "scene_tab" || props.slot === "composer_toolbar";
      return <button type="button" className={style[props.slot] + " plugin-slot-entry"}
        aria-haspopup="dialog" aria-label={title} title={title} key={plugin.id + ":" + page.entry + ":" + !!path}
        onClick={() => select({ plugin, page, path })}>
        <Icon size={15} strokeWidth={1.8} />
        {!compact && <span className="plugin-slot-entry-label">{title}</span>}
      </button>;
    })}
    {active && plugins.includes(active.plugin) && createPortal(
      <SurfaceDialog {...props} entry={active} close={() => select(undefined)} />, document.body)}
  </>;
}

function SurfaceDialog({ entry, topicId, onInsert, onOpenFile, onOpenWork, close }: Props & { entry: Entry; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, retry] = useState(0);
  const [notice, setNotice] = useState("");
  const { plugin, page, path } = entry;
  const title = page.title || plugin.name;
  const prefix = "/api/v1/plugins/" + encodeURIComponent(plugin.id);
  const theme = document.documentElement.dataset;
  const params = new URLSearchParams({ theme: theme.theme || "light", uiStyle: theme.uiStyle || "" });
  const url = prefix + "/surface/" + page.entry.split("/").map(encodeURIComponent).join("/") + "?" + params;
  const handlers = useRef({ onInsert, onOpenFile, onOpenWork, close });
  handlers.current = { onInsert, onOpenFile, onOpenWork, close };

  useLayoutEffect(() => {
    const opener = document.activeElement;
    const modal = dialog.current!;
    modal.showModal();
    return () => {
      modal.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let grant: Grant | undefined;
    let busy = false;
    let navigated = false;
    const post = async (action: string, data: object) => {
      const r = await fetch(prefix + "/" + action, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), signal, redirect: "error",
      });
      if (!r.ok) throw new Error("授权已失效或文件已变化，请重新打开");
      return r;
    };
    async function prepare() {
      setState("loading");
      const head = await fetch(url, { method: "HEAD", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: "error" });
      if (!head.ok) throw new Error();
      if (path) grant = await (await post("handle", { topicId, path })).json();
      if (!signal.aborted) setState("ready");
    }
    async function receive(event: MessageEvent) {
      const sender = frame.current?.contentWindow;
      const checked = validatePluginBridgeEvent(event.source, event.origin, event.data, sender);
      if (!sender || checked.kind === "ignore" || navigated) return;
      const respond = (ok: boolean, result?: unknown, error?: string) => {
        if (!signal.aborted && sender === frame.current?.contentWindow)
          sender.postMessage({ requestId: event.data.requestId, ok, result, error }, "*");
      };
      if (checked.kind === "error") return respond(false, undefined, checked.error);
      if (busy) return respond(false, undefined, "请等待当前操作完成");
      busy = true;
      const req = checked.request;
      const host = handlers.current;
      try {
        switch (req.intent) {
          case "toast":
            setNotice(req.message);
            return respond(true);
          case "insertComposerText":
            if (!host.onInsert) break;
            host.onInsert(req.text);
            respond(true);
            host.close();
            return;
          case "openFile":
            if (!host.onOpenFile || !window.confirm("在工作台打开 " + req.path + "？")) break;
            host.onOpenFile(req.path);
            respond(true);
            host.close();
            return;
          case "readScopedContext": {
            if (!grant) return respond(true, { topicId });
            const bytes = await (await post("read", { handle: grant.handle })).arrayBuffer();
            return respond(true, { topicId, file: { name: grant.name, sha256: grant.sha256, bytes } });
          }
          case "openWork": {
            if (req.kind === "open") {
              if (!host.onOpenWork) break;
              host.onOpenWork(req.workId);
              respond(true);
              host.close();
              return;
            }
            if (!grant || !topicId || grant.sha256 !== req.sha256) break;
            if (!window.confirm("将「" + grant.name + "」的修订副本存入作品？原件会保留。")) break;
            const verified = await post("read", { handle: grant.handle });
            await verified.body?.cancel();
            const data = new FormData();
            data.append("file", new File([event.data.bytes], grant.name));
            data.append("topicId", topicId);
            data.append("slug", "revision-" + topicId + "-" + grant.sha256.slice(0, 16));
            const r = await fetch("/api/v1/works", { method: "POST", body: data, signal, redirect: "error" });
            if (!r.ok) throw new Error();
            const { work } = await r.json();
            setNotice("修订副本已存入作品");
            return respond(true, { workId: work.id });
          }
        }
        respond(false, undefined, "当前页面未获授权");
      } catch {
        if (!signal.aborted) setNotice("操作未完成，请检查文件或重新打开插件");
        respond(false, undefined, "操作未完成");
      } finally { busy = false; }
    }
    const protect = (event: Event) => {
      if (event.target !== frame.current || !path) return;
      if (frame.current?.dataset.loaded) {
        navigated = true;
        ctrl.abort();
        setState("error");
      } else if (frame.current) frame.current.dataset.loaded = "yes";
    };
    window.addEventListener("load", protect, true);
    window.addEventListener("message", receive);
    prepare().catch(() => { if (!signal.aborted) setState("error"); });
    return () => {
      ctrl.abort();
      window.removeEventListener("load", protect, true);
      window.removeEventListener("message", receive);
    };
  }, [url, topicId, path, attempt, prefix]);

  return <dialog ref={dialog} className={"modal plugin-frame-modal" + (path ? " is-document" : "")}
    aria-label={title} onCancel={close} onClick={(e) => e.stopPropagation()}
    onKeyDown={(e) => e.stopPropagation()}>
    <header className="plugin-frame-head">
      <h3 className="plugin-frame-title" title={title}>{title}</h3>
      <button type="button" className="icon-btn" aria-label="关闭插件" onClick={close}><X size={16} /></button>
    </header>
    <div className="plugin-frame-body">
      {state === "ready" ? <iframe title={title} ref={frame} src={url}
        sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" className="plugin-frame-iframe" /> :
        <div className="plugin-frame-state" role="status">
          {state === "loading" ? "正在打开…" : <>
            <strong className="plugin-frame-state-title">无法打开插件</strong>
            <p className="plugin-frame-state-text">{path ? "请检查插件是否启用，或文件是否仍在当前项目中。" : "请确认插件已启用，然后重试。"}</p>
            <button type="button" className="btn subtle" onClick={() => retry(attempt + 1)}>重试</button>
          </>}
        </div>}
    </div>
    {notice && <div className="plugin-frame-notice" role="status">{notice}</div>}
  </dialog>;
}
