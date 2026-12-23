import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Clock,
  Copy,
  ExternalLink,
  Globe,
  Layers,
  MessageSquareQuote,
  PauseCircle,
  RotateCw,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Agent } from "../lib/api";
import { classifyBrowserError } from "../lib/browserViewport";
import {
  browserCommand,
  browserControl,
  isWindowsDesktopChrome,
  reconnectDesktopBridge,
  retryLimitedPage,
  subscribeBrowser,
  supportsEmbeddedBrowser,
  triggerNativeResize,
  type BrowserState,
} from "../lib/desktopBridge";
import { tr, useI18n } from "../lib/i18n";
import { writeTextToClipboard } from "../lib/messageCopy";
import { openExternalLink } from "../lib/openRouter";
import type { BrowserTab } from "../lib/workbenchTabs";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";
import { useBrowserViewport } from "./useBrowserViewport";
import "./BrowserTabView.css";

function BrowserActionButton({
  label,
  icon,
  onClick,
  disabled = false,
  compact = false,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <button
      className={compact ? "browser-extra" : ""}
      data-native-tooltip
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
    </button>
  );
}

function BrowserToolbar({
  addressRef,
  url,
  current,
  state,
  loading,
  issue,
  limit,
  notice,
  onUrlChange,
  onRun,
  onNotice,
  onCopy,
  onQuote,
  onExternal,
}: {
  addressRef: RefObject<HTMLInputElement | null>;
  url: string;
  current: string;
  state?: BrowserState;
  loading: boolean;
  issue?: string;
  limit?: BrowserState["limit"];
  notice?: { text: string; warning?: boolean };
  onUrlChange: (next: string) => void;
  onRun: (action: string, target?: string) => void;
  onNotice: (next: { text: string; warning?: boolean }) => void;
  onCopy: () => void;
  onQuote: () => void;
  onExternal: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="browser-bar">
      <BrowserActionButton label={L("后退", "Back")} icon={<ArrowLeft />} onClick={() => onRun("back")} disabled={!state?.canBack} />
      <BrowserActionButton label={L("前进", "Forward")} icon={<ArrowRight />} onClick={() => onRun("forward")} disabled={!state?.canForward} compact />
      {loading && !issue ? (
        <BrowserActionButton label={L("停止", "Stop")} icon={<X />} onClick={() => onRun("stop")} disabled={!state?.navigationId} />
      ) : (
        <BrowserActionButton
          label={L("刷新", "Reload")}
          icon={<RotateCw />}
          onClick={() => onRun(issue || limit ? "navigate" : "reload")}
          disabled={!current}
        />
      )}
      <div className="browser-address">
        <input
          ref={addressRef}
          autoFocus={!current}
          value={url}
          placeholder={L("输入网址", "Enter URL")}
          onChange={(e) => onUrlChange(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              onUrlChange(current);
              e.currentTarget.blur();
            }
            if (e.key !== "Enter" || !url.trim()) return;
            const raw = url.trim();
            const target =
              /^[a-z][a-z+.-]*:/i.test(raw) && !/^[^/]+:\d+/.test(raw)
                ? raw
                : (/^(localhost|127\.|\[::1\])/i.test(raw) ? "http://" : "https://") + raw;
            if (!/^https?:\/\//i.test(target)) {
              onNotice({ text: L("仅支持 HTTP(S) 网址", "HTTP(S) only"), warning: true });
              return;
            }
            e.currentTarget.blur();
            onRun("navigate", target);
          }}
        />
        {notice && (
          <span role="status" data-warning={notice.warning}>
            {notice.text}
          </span>
        )}
      </div>
      <BrowserActionButton label={L("复制链接", "Copy link")} icon={<Copy />} onClick={onCopy} disabled={!current} compact />
      <BrowserActionButton label={L("发到聊天", "Send to chat")} icon={<MessageSquareQuote />} onClick={onQuote} disabled={!current} compact />
      <BrowserActionButton label={L("在默认浏览器打开", "Open externally")} icon={<ExternalLink />} onClick={onExternal} disabled={!current} />
      {loading && !issue && <span className="browser-progress" role="progressbar" />}
    </div>
  );
}

function getBrowserErrorReason(issue: string | undefined, L: ReturnType<typeof useI18n>["L"]) {
  const errorKind = classifyBrowserError(issue);
  if (errorKind === "cert") return L("无法验证此网站的安全证书", "The site certificate could not be verified");
  if (errorKind === "timeout") return L("连接超时，请稍后重试", "Connection timed out. Try again later.");
  if (errorKind === "interrupted") return L("连接已中断，请重试", "Connection interrupted. Try again.");
  if (errorKind === "offline") return L("网络已断开，请检查连接", "You appear to be offline.");
  if (errorKind === "not_found") return L("找不到网站，请检查网址", "Site not found. Check the address.");
  if (errorKind === "connect") return L("无法连接到网站", "Could not connect to the site");
  return L("请检查网址或稍后重试", "Check the address or try again later.");
}

function formatBrowserOperationLabel(op: string | undefined, L: ReturnType<typeof useI18n>["L"]): string {
  switch (op) {
    case "browser_navigate": return L("跳转网页", "Navigating");
    case "browser_snapshot": return L("读取页面快照", "Reading snapshot");
    case "browser_click": return L("点击页面元素", "Clicking element");
    case "browser_type": return L("输入文本", "Typing text");
    case "browser_press": return L("按键操作", "Pressing key");
    case "browser_hover": return L("悬停元素", "Hovering element");
    case "browser_select": return L("选择下拉项", "Selecting option");
    case "browser_scroll": return L("滚动页面", "Scrolling page");
    case "browser_upload": return L("上传文件", "Uploading file");
    case "browser_screenshot": return L("截取画面", "Taking screenshot");
    case "browser_dialog": return L("处理弹窗", "Handling dialog");
    case "browser_wait": return L("等待页面就绪", "Waiting for page");
    case "browser_console": return L("读取控制台", "Reading console");
    default: return L("执行页面操作", "Operating page");
  }
}

export function BrowserAgentBar({
  state,
  agents,
  busy,
  disconnected,
  reconnecting,
  eventBanner,
  onControl,
  onReconnect,
  onDismissBanner,
}: {
  state?: BrowserState;
  agents: Agent[];
  busy: boolean;
  disconnected?: boolean;
  reconnecting?: boolean;
  eventBanner?: { kind: "ok" | "neutral" | "error"; text: string };
  onControl: (action: "pause" | "resume" | "keep") => void;
  onReconnect?: () => void;
  onDismissBanner: () => void;
}) {
  const { L } = useI18n();
  const isManaged = Boolean(state?.owner);
  const isPaused = Boolean(state?.paused);
  const isActing = Boolean(state?.operation) && !isPaused;
  const isHolding = !isManaged && !isPaused && !isActing && Boolean(state?.operator);
  const operatorAgent = state?.operator ? agents.find((a) => a.id === state.operator) : undefined;
  const operatorName = operatorAgent?.name || state?.operator || L("猫猫", "Agent");

  if (!disconnected && !isActing && !isHolding && !isPaused && !isManaged && !eventBanner) return null;

  const avatar = operatorAgent ? (
    <AgentAvatar agent={operatorAgent} size={AVATAR_SIZE.control} />
  ) : (
    <span className="browser-agent-fallback" aria-hidden="true">
      <Bot size={13} />
    </span>
  );

  const inlineBanner = eventBanner && (disconnected || isPaused || isActing || isHolding || isManaged) && (
    <span className="browser-agent-sub"> · {eventBanner.text}</span>
  );

  if (disconnected) {
    return (
      <div className="browser-agent-bar is-error" role="status">
        <div className="browser-agent-left">
          <span className="browser-agent-text">
            <strong>{L("与桌面宿主连接已断开", "Disconnected from desktop host")}</strong>
            {inlineBanner || <span className="browser-agent-sub"> · {L("重连后将自动同步归属状态", "Ownership syncs after reconnect")}</span>}
          </span>
        </div>
        <div className="browser-agent-acts">
          {onReconnect && (
            <button type="button" className="btn btn-sm" disabled={reconnecting} onClick={onReconnect}>
              {reconnecting ? L("重连中…", "Reconnecting…") : L("立即重连", "Reconnect")}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (isPaused) {
    return (
      <div className="browser-agent-bar is-paused" role="status">
        <div className="browser-agent-left">
          {avatar}
          <span className="browser-agent-text">
            <strong>{L("已暂停猫猫操控", "Agent control paused")}</strong>
            {inlineBanner || ` · ${L("宿主层已硬拦截后续指令，当前由你接管", "Host blocks further actions while you take over")}`}
          </span>
        </div>
        <div className="browser-agent-acts">
          {isManaged && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("keep")}>
              {L("保留为我的页面", "Keep as my tab")}
            </button>
          )}
          <button type="button" className="btn primary btn-sm" disabled={busy} onClick={() => onControl("resume")}>
            {L("恢复操控", "Resume")}
          </button>
        </div>
      </div>
    );
  }

  if (isActing || isHolding) {
    const opLabel = formatBrowserOperationLabel(state?.operation, L);
    return (
      <div className="browser-agent-bar" role="status">
        <div className="browser-agent-left">
          {avatar}
          <span className="browser-agent-text">
            <strong>{operatorName}</strong>{" "}
            {isHolding
              ? L("正在协同（空闲间隙可随时接管）", "co-operating (ready to take over)")
              : isManaged
                ? L(`正在操控托管页 · ${opLabel}`, `operating managed tab · ${opLabel}`)
                : L(`正在协同操控 · ${opLabel}`, `co-operating · ${opLabel}`)}
            {inlineBanner || (!isManaged && (
              <span className="browser-agent-sub">
                {" · "}
                {L("永不关闭你的标签页", "Never closes your tab")}
              </span>
            ))}
          </span>
        </div>
        <div className="browser-agent-acts">
          {isManaged && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("keep")}>
              {L("保留为我的页面", "Keep as my tab")}
            </button>
          )}
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("pause")}>
            {L("暂停 / 接管", "Pause / take over")}
          </button>
        </div>
      </div>
    );
  }

  if (eventBanner && !isManaged) {
    const cls = eventBanner.kind === "ok" ? " is-ok" : eventBanner.kind === "error" ? " is-error" : " is-neutral";
    return (
      <div className={`browser-agent-bar${cls}`} role="status">
        <div className="browser-agent-left">
          <span className="browser-agent-text">
            <strong>{eventBanner.text}</strong>
          </span>
        </div>
        <div className="browser-agent-acts">
          <button type="button" className="btn ghost btn-sm" onClick={onDismissBanner}>
            {L("知道了", "Dismiss")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="browser-agent-bar is-neutral" role="status">
      <div className="browser-agent-left">
        {avatar}
        <span className="browser-agent-text">
          <strong>{L("Agent 托管页", "Agent-managed tab")}</strong>
          {inlineBanner || ` · ${L("空闲或会话结束后自动回收", "Auto-closes when idle or after session")}`}
        </span>
      </div>
      <div className="browser-agent-acts">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("keep")}>
          {L("保留为我的页面", "Keep as my tab")}
        </button>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onControl("pause")}>
          {L("暂停 / 接管", "Pause / take over")}
        </button>
      </div>
    </div>
  );
}

function BrowserStatusOverlay(props: {
  supported: boolean;
  limit?: BrowserState["limit"];
  keepMode?: boolean;
  managedCount?: number;
  issue?: string;
  slow: boolean;
  current: string;
  waiting: boolean;
  covered: boolean;
  releasing: boolean;
  onReplacePage: (id: string) => void;
  onCleanManaged: () => void;
  onCancelKeep: () => void;
  onRetry: () => void;
  onExternal: () => void;
  onCopy: () => void;
}) {
  const { L } = useI18n();
  const { supported, limit, keepMode, managedCount = 0, issue, slow, current, waiting, covered, releasing } = props;
  const reason = getBrowserErrorReason(issue, L);

  return (
    <div className="browser-status" role="status">
      {limit ? <Layers /> : issue ? <WifiOff /> : slow || waiting ? <Clock /> : covered ? <PauseCircle /> : <Globe />}
      <strong>
        {!supported
          ? L("当前环境不支持内嵌网页", "Embedded browsing unavailable")
          : limit
            ? keepMode
              ? L("自有页已满（3/3），选择释放一页以保留当前页", "User tabs full (3/3) — close one to keep this tab")
              : L("已打开 3 个网页", "Three pages are open")
            : issue
              ? L("网页加载失败", "Page failed to load")
              : slow
                ? L("加载时间较长", "Still loading")
                : !current
                  ? L("新标签页", "New tab")
                  : waiting
                    ? L("正在加载…", "Loading…")
                    : L("已暂停显示", "Page hidden")}
      </strong>
      <span>
        {!supported
          ? L("可在默认浏览器中继续", "Continue in the default browser")
          : limit
            ? L("选择要关闭的网页，未提交的内容可能丢失。", "Choose a page to close. Unsaved changes may be lost.")
            : issue
              ? reason
              : slow
                ? L("可以继续等待，或重新加载网页", "Wait a little longer or try again.")
                : !current
                  ? L("在上方输入网址，按回车打开", "Enter a URL above and press Enter")
                  : waiting
                    ? L("正在连接网站", "Connecting to the site")
                    : L("关闭弹层或结束拖动后恢复", "Close the overlay or finish resizing to resume.")}
      </span>
      {limit && (
        <div className="browser-quota-metrics">
          <div className="browser-quota-box">
            <div className="browser-quota-label">{L("你的自有标签页", "Your tabs")}</div>
            <div className="browser-quota-val">3 / 3 {L("页", "")}</div>
            <div className="browser-quota-hint">{L("永不自动关闭", "Never auto-closed")}</div>
          </div>
          <div className="browser-quota-box">
            <div className="browser-quota-label">{L("猫猫托管标签页", "Agent-managed")}</div>
            <div className="browser-quota-val">{managedCount} / 4 {L("页", "")}</div>
            <div className="browser-quota-hint is-amber">{L("独立配额 · 可安全清理", "Separate quota")}</div>
          </div>
        </div>
      )}
      {issue && <small>{issue}</small>}
      {current && (!supported || limit || issue || slow) && (
        <div className="browser-actions">
          {limit?.map((item) => (
            <button
              key={item.tabId}
              disabled={releasing}
              data-native-tooltip
              title={item.title}
              onClick={() => props.onReplacePage(item.tabId)}
            >
              <span>
                {item.pinned && L("固定页 · ", "Pinned · ")}
                {L("关闭「", "Close “")}
                {item.title}
              </span>
              {keepMode ? L("」并保留", "” and keep") : L("」并加载", "” and load")}
            </button>
          ))}
          {limit && !keepMode && managedCount > 0 && (
            <button disabled={releasing} onClick={props.onCleanManaged}>
              {L("仅清理托管页", "Clean managed tabs")}
            </button>
          )}
          {limit && keepMode && (
            <button disabled={releasing} onClick={props.onCancelKeep}>
              {L("取消保留", "Cancel")}
            </button>
          )}
          {supported && !limit && <button onClick={props.onRetry}>{L("重试", "Retry")}</button>}
          <button onClick={props.onExternal}>{L("在默认浏览器打开", "Open externally")}</button>
          {!supported && <button onClick={props.onCopy}>{L("复制链接", "Copy link")}</button>}
        </div>
      )}
    </div>
  );
}

function useBrowserEdgeResize(slot: RefObject<HTMLDivElement | null>, enabled: boolean) {
  const [edge, setEdge] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !enabled) return;
    const measure = () => {
      const { left, top } = node.getBoundingClientRect();
      setEdge({ left, top });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(node);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [slot, enabled]);
  return edge;
}

function BrowserEdgeResizers({ edge }: { edge: { left: number; top: number } }) {
  return createPortal(
    (["e", "s", "se"] as const).map((side) => (
      <div key={side} className="browser-edge" data-edge={side}
        style={side === "e" ? { top: edge.top } : side === "s" ? { left: edge.left } : undefined}
        onMouseDown={(event) => { if (event.button === 0) triggerNativeResize(side); }} />
    )),
    document.body,
  );
}

function useBrowserTransientFlags(loading: boolean, navigationId: number | undefined) {
  const [slow, setSlow] = useState(false);
  const [notice, setNotice] = useState<{ text: string; warning?: boolean }>();

  useEffect(() => {
    setSlow(false);
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(timer);
  }, [loading, navigationId]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 1600);
    return () => clearTimeout(timer);
  }, [notice]);

  return { slow, notice, setNotice };
}

function useBrowserTabSync(
  tab: BrowserTab,
  topicId: string,
  supported: boolean,
  address: RefObject<HTMLInputElement | null>,
  onReleased: (id: string) => void,
) {
  const [url, setURL] = useState(tab.url);
  const [state, setState] = useState<BrowserState>();
  const [error, setError] = useState("");
  const [releasing, setReleasing] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [eventBanner, setEventBanner] = useState<{ kind: "ok" | "neutral" | "error"; text: string }>();
  const fail = useCallback((e: Error) => setError(e.message), []);
  const current = state?.url || tab.url;
  const initial = useRef(tab.url);
  const pinned = useRef(tab.pinned);
  const isManagedRef = useRef(Boolean(tab.owner));
  isManagedRef.current = Boolean(tab.owner || state?.owner);
  const seenDisconnect = useRef(false);
  const stateReady = useRef(false);
  const listSynced = useRef(false);
  const refreshSeq = useRef(0);
  pinned.current = tab.pinned;
  const loading = state?.loading ?? Boolean(current);
  const { slow, notice, setNotice } = useBrowserTransientFlags(loading, state?.navigationId);
  const finishSynced = useCallback(() => {
    if (!seenDisconnect.current || !stateReady.current || !listSynced.current) return;
    seenDisconnect.current = false;
    listSynced.current = false;
    setEventBanner({ kind: "ok", text: tr("已恢复连接 · 归属已同步", "Reconnected · ownership synced") });
  }, []);

  useEffect(() => {
    if (!eventBanner || eventBanner.kind === "error") return;
    const timer = setTimeout(() => setEventBanner(undefined), 4000);
    return () => clearTimeout(timer);
  }, [eventBanner]);

  const refresh = useCallback(() => {
    if (!supported || !initial.current) return;
    const seq = ++refreshSeq.current;
    const req = isManagedRef.current
      ? browserCommand("state", tab.id, { pinned: pinned.current })
      : browserCommand("create", tab.id, { url: initial.current, pinned: pinned.current, topicId }).then((s) =>
          s.limit ? s : browserCommand("state", tab.id, { pinned: pinned.current }),
        );
    void req
      .then((s) => {
        if (seq !== refreshSeq.current) return;
        if (s.tabId) setState(s);
        stateReady.current = true;
        setDisconnected(false);
        setReconnecting(false);
        if (seenDisconnect.current && !listSynced.current) setEventBanner({ kind: "ok", text: tr("已恢复连接", "Reconnected") });
        finishSynced();
      })
      .catch((e: Error) => {
        if (seq !== refreshSeq.current) return;
        seenDisconnect.current = true;
        stateReady.current = false;
        setDisconnected(true);
        setReconnecting(false);
        fail(e);
      });
  }, [supported, tab.id, topicId, fail, finishSynced]);

  useEffect(() => {
    if (!supported) return;
    const off = subscribeBrowser({
      browser_state: (s) => {
        if (s.tabId === tab.id) { setState(s); if (!s.error) setError(""); }
      },
      browser_closed: (s) => {
        if (s.tabId === tab.id) setEventBanner({ kind: "neutral", text: tr("该标签页已由宿主或会话关闭", "This tab was closed by the host or session") });
      },
      browser_download: (ev) => {
        if (ev.tabId === tab.id) setEventBanner({ kind: "ok", text: tr("已触发文件下载", "File download started") });
      },
      browser_key: (e) => {
        if (e.tabId === tab.id && e.key === "L") { address.current?.focus(); address.current?.select(); }
      },
      disconnect: () => {
        refreshSeq.current++;
        seenDisconnect.current = true;
        stateReady.current = false;
        listSynced.current = false;
        setDisconnected(true);
        setReconnecting(false);
        setEventBanner(undefined);
      },
      reconnect: refresh,
      synced: () => { if (seenDisconnect.current) { listSynced.current = true; finishSynced(); } },
    });
    refresh();
    return () => { refreshSeq.current++; off(); };
  }, [tab.id, supported, refresh, address, finishSynced]);

  useEffect(() => {
    initial.current = current;
    if (document.activeElement !== address.current) setURL(current);
  }, [current, address]);

  function run(action: string, target = current) {
    setError("");
    void browserCommand(action, tab.id, { url: target, pinned: pinned.current, topicId })
      .then((s) => {
        if (s.limit) setState(s);
      })
      .catch(fail);
  }

  async function runControl(action: "pause" | "resume" | "keep") {
    setControlBusy(true);
    setError("");
    try {
      const next = await browserControl(action, tab.id);
      if (next.tabId) setState(next);
      if (action === "keep" && !next.limit) {
        setEventBanner({
          kind: "ok",
          text: tr("已转为你的自有标签页，解除自动回收", "Kept as your tab; auto-close disabled"),
        });
      }
    } catch (e) {
      fail(e as Error);
    } finally {
      setControlBusy(false);
    }
  }

  useLayoutEffect(
    () =>
      retryLimitedPage(state?.owner ? undefined : state, (next) => {
        setState(next);
        run("create", next.url);
      }),
    [state, tab.id],
  );

  async function replacePage(id: string) {
    setReleasing(true);
    const keepAfter = Boolean(state?.owner);
    try {
      await browserCommand("destroy", id);
      onReleased(id);
      if (keepAfter) {
        const next = await browserControl("keep", tab.id);
        if (next.tabId) setState(next);
        if (!next.limit) {
          setEventBanner({
            kind: "ok",
            text: tr("已转为你的自有标签页，解除自动回收", "Kept as your tab; auto-close disabled"),
          });
        }
      }
    } catch (e) {
      fail(e as Error);
    } finally {
      setReleasing(false);
    }
  }

  async function cleanManagedTabs() {
    setReleasing(true);
    try {
      const res = await browserCommand("clean_managed", "");
      setState((prev) => (prev ? { ...prev, managedCount: res.managedCount ?? 0 } : prev));
      setEventBanner({
        kind: "ok",
        text: tr("已清理未暂停的托管标签页", "Cleaned unpaused managed tabs"),
      });
    } catch (e) {
      fail(e as Error);
    } finally {
      setReleasing(false);
    }
  }

  const cancelKeep = () => {
    setState((prev) => (prev ? { ...prev, limit: undefined } : prev));
  };

  const reconnect = () => {
    setReconnecting(true);
    reconnectDesktopBridge();
  };

  return {
    url, setURL, state, error, slow, notice, setNotice, releasing,
    controlBusy, disconnected, reconnecting, eventBanner, setEventBanner,
    fail, current, loading, run, runControl, replacePage, cleanManagedTabs, cancelKeep, reconnect,
  };
}

export function BrowserTabView({
  tab,
  topicId = "",
  agents = [],
  onQuote,
  onReleased,
  windowFixed,
}: {
  tab: BrowserTab;
  topicId?: string;
  agents?: Agent[];
  windowFixed: boolean;
  onReleased: (id: string) => void;
  onQuote: (url: string, title: string) => void;
}) {
  const { L } = useI18n();
  const supported = supportsEmbeddedBrowser();
  const address = useRef<HTMLInputElement>(null);
  const {
    url, setURL, state, error, slow, notice, setNotice, releasing,
    controlBusy, disconnected, reconnecting, eventBanner, setEventBanner,
    fail, current, loading, run, runControl, replacePage, cleanManagedTabs, cancelKeep, reconnect,
  } = useBrowserTabSync(tab, topicId, supported, address, onReleased);
  const limit = state?.limit;
  const issue = error || state?.error;
  const waiting = loading && ((!state?.canBack && !state?.title) || slow);
  const { slot, covered } = useBrowserViewport(tab.id, supported && !!current && !issue && !waiting && !limit, fail);
  const useEdgeResize = supported && isWindowsDesktopChrome() && !windowFixed;
  const edge = useBrowserEdgeResize(slot, useEdgeResize);

  const external = () => void openExternalLink(current);
  const copy = () => {
    void writeTextToClipboard(current).then((ok) =>
      setNotice(ok ? { text: L("已复制", "Copied") } : { text: L("复制失败", "Copy failed"), warning: true }),
    );
  };

  return (
    <div className="browser-view">
      {useEdgeResize && edge && <BrowserEdgeResizers edge={edge} />}
      <BrowserToolbar
        addressRef={address}
        url={url}
        current={current}
        state={state}
        loading={loading}
        issue={issue}
        limit={limit}
        notice={notice}
        onUrlChange={setURL}
        onRun={run}
        onNotice={setNotice}
        onCopy={copy}
        onQuote={() => {
          onQuote(current, tab.title);
          setNotice({ text: L("已插入输入框", "Inserted into draft") });
        }}
        onExternal={external}
      />
      <BrowserAgentBar
        state={state}
        agents={agents}
        busy={controlBusy}
        disconnected={disconnected}
        reconnecting={reconnecting}
        eventBanner={eventBanner}
        onControl={(action) => void runControl(action)}
        onReconnect={reconnect}
        onDismissBanner={() => setEventBanner(undefined)}
      />
      <div className="browser-slot" ref={slot}>
        {(!supported || limit || issue || slow || !current || waiting || covered) && (
          <BrowserStatusOverlay
            supported={supported}
            limit={limit}
            keepMode={Boolean(state?.owner && limit)}
            managedCount={state?.managedCount}
            issue={issue}
            slow={slow}
            current={current}
            waiting={waiting}
            covered={covered}
            releasing={releasing}
            onReplacePage={(id) => void replacePage(id)}
            onCleanManaged={() => void cleanManagedTabs()}
            onCancelKeep={cancelKeep}
            onRetry={() => run("navigate")}
            onExternal={external}
            onCopy={copy}
          />
        )}
      </div>
    </div>
  );
}
