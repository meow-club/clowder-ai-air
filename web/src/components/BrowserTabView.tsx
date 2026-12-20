import { ArrowLeft, ArrowRight, Clock, Copy, ExternalLink, Globe, Layers, PauseCircle, WifiOff, MessageSquareQuote, RotateCw, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { browserCommand, isWindowsDesktopChrome, retryLimitedPage, triggerNativeResize, subscribeBrowser, supportsEmbeddedBrowser, type BrowserState } from "../lib/desktopBridge";
import { classifyBrowserError } from "../lib/browserViewport";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { openExternalLink } from "../lib/openRouter";
import type { BrowserTab } from "../lib/workbenchTabs";
import { useBrowserViewport } from "./useBrowserViewport";
import "./BrowserTabView.css";

export function BrowserTabView({ tab, onQuote, onReleased, windowFixed }: {
  tab: BrowserTab; windowFixed: boolean; onReleased: (id: string) => void; onQuote: (url: string, title: string) => void }) {
  const { L } = useI18n();
  const supported = supportsEmbeddedBrowser();
  const address = useRef<HTMLInputElement>(null);
  const [url, setURL] = useState(tab.url);
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [slow, setSlow] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warning?: boolean }>();
  const fail = useCallback((e: Error) => setError(e.message), []);
  const current = state?.url || tab.url;
  const initial = useRef(tab.url);
  const pinned = useRef(tab.pinned);
  pinned.current = tab.pinned;
  const [releasing, setReleasing] = useState(false);
  const [edge, setEdge] = useState<{ left: number; top: number }>();
  const limit = state?.limit;
  const loading = state?.loading ?? Boolean(current);
  const issue = error || state?.error;
  const waiting = loading && ((!state?.canBack && !state?.title) || slow);
  const { slot, covered } = useBrowserViewport(tab.id, supported && !!current && !issue && !waiting && !limit, fail);

  const useEdgeResize = supported && isWindowsDesktopChrome() && !windowFixed;

  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !useEdgeResize) return;
    const measure = () => {
      const { left, top } = node.getBoundingClientRect();
      setEdge({ left, top });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    window.addEventListener("resize", measure);
    measure();
    return () => { resize.disconnect(); window.removeEventListener("resize", measure); };
  }, [slot, useEdgeResize]);

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    const refresh = () => {
      if (!initial.current) return;
      void browserCommand("create", tab.id, { url: initial.current, pinned: pinned.current })
        .then(s => s.limit ? s : browserCommand("state", tab.id, { pinned: pinned.current }))
        .then(s => { if (alive && s.tabId) setState(s); }).catch(fail);
    };
    const off = subscribeBrowser({
      browser_state: s => { if (s.tabId === tab.id) { setState(s); if (!s.error) setError(""); } },
      browser_key: e => { if (e.tabId === tab.id && e.key === "L") { address.current?.focus(); address.current?.select(); } },
      reconnect: refresh,
    });
    refresh();
    return () => { alive = false; off(); };
  }, [tab.id, supported, fail]);
  useEffect(() => {
    initial.current = current;
    if (document.activeElement !== address.current) setURL(current);
  }, [current]);
  useEffect(() => {
    setSlow(false);
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(timer);
  }, [loading, state?.navigationId]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 1600);
    return () => clearTimeout(timer);
  }, [notice]);

  function run(action: string, target = current) {
    setError("");
    void browserCommand(action, tab.id, { url: target, pinned: pinned.current })
      .then(s => { if (s.limit) setState(s); }).catch(fail);
  }
  useLayoutEffect(() => retryLimitedPage(state, next => {
    setState(next);
    run("create", next.url);
  }), [state, tab.id]);

  async function replacePage(id: string) {
    setReleasing(true);
    try {
      await browserCommand("destroy", id);
      onReleased(id);
    } catch (e) { fail(e as Error); }
    finally { setReleasing(false); }
  }

  const errorKind = classifyBrowserError(issue);
  const reason = errorKind === "cert" ? L("无法验证此网站的安全证书", "The site certificate could not be verified") :
    errorKind === "timeout" ? L("连接超时，请稍后重试", "Connection timed out. Try again later.") :
    errorKind === "interrupted" ? L("连接已中断，请重试", "Connection interrupted. Try again.") :
    errorKind === "offline" ? L("网络已断开，请检查连接", "You appear to be offline.") :
    errorKind === "not_found" ? L("找不到网站，请检查网址", "Site not found. Check the address.") :
    errorKind === "connect" ? L("无法连接到网站", "Could not connect to the site") :
    L("请检查网址或稍后重试", "Check the address or try again later.");
  const external = () => void openExternalLink(current);
  const copy = async () => setNotice(await writeTextToClipboard(current)
    ? { text: L("已复制", "Copied") } : { text: L("复制失败", "Copy failed"), warning: true });
  const button = (label: string, icon: React.ReactNode, click: () => void, disabled = false, compact = false) =>
    <button className={compact ? "browser-extra" : ""} data-native-tooltip title={label} aria-label={label}
      disabled={disabled} onClick={click}>{icon}</button>;
  return <div className="browser-view">
    {useEdgeResize && edge && createPortal((["e", "s", "se"] as const).map(side =>
      <div key={side} className="browser-edge" data-edge={side}
        style={side === "e" ? { top: edge.top } : side === "s" ? { left: edge.left } : undefined}
        onMouseDown={event => {
        if (event.button === 0) triggerNativeResize(side);
      }} />), document.body)}
    <div className="browser-bar">
      {button(L("后退","Back"), <ArrowLeft />, () => run("back"), !state?.canBack)}
      {button(L("前进","Forward"), <ArrowRight />, () => run("forward"), !state?.canForward, true)}
      {loading && !issue ? button(L("停止","Stop"), <X />, () => run("stop"), !state?.navigationId) :
        button(L("刷新","Reload"), <RotateCw />, () => run(issue || limit ? "navigate" : "reload"), !current)}
      <div className="browser-address">
        <input ref={address} autoFocus={!current} value={url} placeholder={L("输入网址","Enter URL")}
          onChange={e => setURL(e.target.value)} onFocus={e => e.target.select()}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") { setURL(current); e.currentTarget.blur(); }
            if (e.key !== "Enter" || !url.trim()) return;
            const raw = url.trim();
            const target = /^[a-z][a-z+.-]*:/i.test(raw) && !/^[^/]+:\d+/.test(raw) ? raw :
              (/^(localhost|127\.|\[::1\])/i.test(raw) ? "http://" : "https://") + raw;
            if (!/^https?:\/\//i.test(target)) {
              setNotice({ text: L("仅支持 HTTP(S) 网址", "HTTP(S) only"), warning: true });
              return;
            }
            e.currentTarget.blur();
            run("navigate", target);
          }} />
        {notice && <span role="status" data-warning={notice.warning}>{notice.text}</span>}
      </div>
      {button(L("复制链接","Copy link"), <Copy />, copy, !current, true)}
      {button(L("发到聊天","Send to chat"), <MessageSquareQuote />, () => {
        onQuote(current, tab.title); setNotice({ text: L("已插入输入框","Inserted into draft") });
      }, !current, true)}
      {button(L("在默认浏览器打开","Open externally"), <ExternalLink />, external, !current)}
      {loading && !issue && <span className="browser-progress" role="progressbar" />}
    </div>
    <div className="browser-slot" ref={slot}>
      {(!supported || limit || issue || slow || !current || waiting || covered) && <div className="browser-status" role="status">
        {limit ? <Layers /> : issue ? <WifiOff /> : slow || waiting ? <Clock /> : covered ? <PauseCircle /> : <Globe />}
        <strong>{!supported ? L("当前环境不支持内嵌网页","Embedded browsing unavailable") :
          limit ? L("已打开 3 个网页","Three pages are open") :
          issue ? L("网页加载失败","Page failed to load") : slow ? L("加载时间较长","Still loading") :
          !current ? L("新标签页","New tab") : waiting ? L("正在加载…","Loading…") : L("已暂停显示","Page hidden")}</strong>
        <span>{!supported ? L("可在默认浏览器中继续","Continue in the default browser") :
          limit ? L("选择要关闭的网页，未提交的内容可能丢失。","Choose a page to close. Unsaved changes may be lost.") :
          issue ? reason : slow ? L("可以继续等待，或重新加载网页","Wait a little longer or try again.") :
          !current ? L("在上方输入网址，按回车打开","Enter a URL above and press Enter") :
          waiting ? L("正在连接网站","Connecting to the site") : L("关闭弹层或结束拖动后恢复","Close the overlay or finish resizing to resume.")}</span>
        {issue && <small>{issue}</small>}
        {current && (!supported || limit || issue || slow) && <div className="browser-actions">
          {limit?.map(item => <button key={item.tabId} disabled={releasing} data-native-tooltip title={item.title}
            onClick={() => void replacePage(item.tabId)}>
            <span>{item.pinned && L("固定页 · ", "Pinned · ")}{L("关闭「","Close “")}{item.title}</span>{L("」并加载","” and load")}
          </button>)}
          {supported && !limit && <button onClick={() => run("navigate")}>{L("重试","Retry")}</button>}
          <button onClick={external}>{L("在默认浏览器打开","Open externally")}</button>
          {!supported && <button onClick={copy}>{L("复制链接","Copy link")}</button>}
        </div>}
      </div>}
    </div>
  </div>;
}
