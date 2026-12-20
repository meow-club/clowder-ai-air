import { ArrowLeft, ArrowRight, Copy, ExternalLink, MessageSquareQuote, RotateCw, X } from "lucide-react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import { browserCommand, triggerNativeResize, subscribeBrowser, supportsEmbeddedBrowser, type BrowserState } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { openExternalLink } from "../lib/openRouter";
import type { BrowserTab } from "../lib/workbenchTabs";
import { useBrowserViewport } from "./useBrowserViewport";
import "./BrowserTabView.css";

export function BrowserTabView({ tab, onQuote }: { tab: BrowserTab; onQuote: (url: string, title: string) => void }) {
  const { L } = useI18n();
  const supported = supportsEmbeddedBrowser();
  const address = useRef<HTMLInputElement>(null);
  const [url, setURL] = useState(tab.url);
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [slow, setSlow] = useState(false);
  const [notice, setNotice] = useState("");
  const fail = useCallback((e: Error) => setError(e.message), []);
  const current = state?.url || tab.url;
  const initial = useRef(tab.url);
  const loading = state?.loading ?? Boolean(current);
  const issue = error || state?.error;
  const waiting = loading && ((!state?.canBack && !state?.title) || slow);
  const { slot, covered } = useBrowserViewport(tab.id, !!tab.pinned, supported && !!current && !issue && !waiting, fail);

  useEffect(() => {
    if (!supported) return;
    let alive = true;
    const refresh = () => {
      if (!initial.current) return;
      void browserCommand("create", tab.id, { url: initial.current, pinned: tab.pinned })
        .then(() => browserCommand("state", tab.id, { pinned: tab.pinned }))
        .then(s => { if (alive && s.tabId) setState(s); }).catch(fail);
    };
    const off = subscribeBrowser({
      browser_state: s => { if (s.tabId === tab.id) setState(s); },
      browser_key: e => { if (e.tabId === tab.id && e.key === "L") address.current?.select(); },
      reconnect: refresh,
    });
    refresh();
    return () => { alive = false; off(); };
  }, [tab.id, tab.pinned, supported, fail]);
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
    const timer = setTimeout(() => setNotice(""), 1600);
    return () => clearTimeout(timer);
  }, [notice]);

  function run(action: string, target = current) {
    setError("");
    void browserCommand(action, tab.id, { url: target, pinned: tab.pinned }).catch(fail);
  }
  const external = () => void openExternalLink(current);
  const copy = async () => setNotice(await writeTextToClipboard(current) ? L("已复制", "Copied") : L("复制失败", "Copy failed"));
  const button = (label: string, icon: React.ReactNode, click: () => void, disabled = false, compact = false) =>
    <button className={compact ? "browser-extra" : ""} data-native-tooltip title={label} aria-label={label}
      disabled={disabled} onClick={click}>{icon}</button>;
  return <div className="browser-view">
    {supported && createPortal((["e", "s", "se"] as const).map(edge =>
      <div key={edge} className="browser-edge" data-edge={edge} onMouseDown={event => {
        if (event.button === 0) triggerNativeResize(edge);
      }} />), document.body)}
    <div className="browser-bar">
      {button(L("后退","Back"), <ArrowLeft />, () => run("back"), !state?.canBack)}
      {button(L("前进","Forward"), <ArrowRight />, () => run("forward"), !state?.canForward, true)}
      {loading && !issue ? button(L("停止","Stop"), <X />, () => run("stop")) :
        button(L("刷新","Reload"), <RotateCw />, () => run(issue ? "navigate" : "reload"), !current)}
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
              setError(L("只支持 HTTP 或 HTTPS 网址", "Enter an HTTP or HTTPS URL"));
              return;
            }
            e.currentTarget.blur();
            run("navigate", target);
          }} />
        {notice && <span role="status">{notice}</span>}
      </div>
      {button(L("复制链接","Copy link"), <Copy />, copy, !current, true)}
      {button(L("发到聊天","Send to chat"), <MessageSquareQuote />, () => {
        onQuote(current, tab.title); setNotice(L("已发到聊天","Sent"));
      }, !current, true)}
      {button(L("在默认浏览器打开","Open externally"), <ExternalLink />, external, !current)}
      {loading && !issue && <progress />}
    </div>
    <div className="browser-slot" ref={slot}>
      {!supported || issue || slow ? <div role="status">
        <p>{!supported ? L("当前环境不支持内嵌网页","Embedded browsing unavailable") :
          issue ? L("网页加载失败","Page failed to load") : L("加载时间较长","Still loading")}</p>
        {issue && <p>{issue}</p>}
        {supported && current && <button onClick={() => run("navigate")}>{L("重试","Retry")}</button>}
        {current && <button onClick={external}>{L("在默认浏览器打开","Open externally")}</button>}
        {!supported && current && <button onClick={copy}>{L("复制链接","Copy link")}</button>}
      </div> : !current ? L("在上方输入网址，按回车打开","Enter a URL above and press Enter") :
        waiting ? L("正在加载…","Loading…") : covered ? L("已暂停显示，关闭弹层即恢复","Page hidden while covered") : null}
    </div>
  </div>;
}
