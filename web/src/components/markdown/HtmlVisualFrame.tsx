import "./HtmlVisualFrame.css";
import { SaveWorkButton } from "../SaveWork";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  Maximize2,
  PanelRightOpen,
  RotateCw,
  Send,
} from "lucide-react";
import { createContext, useContext, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { PreviewTab } from "../../lib/workbenchTabs";
import { topicFileRawUrl, topicVisualUrl } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import {
  buildVisualBridgeScript,
  formatVisualResourceNotice,
  parseVisualResourceNotice,
  type VisualResourceNotice,
} from "./htmlVisualFallback";
import { rewriteLocalAssetUrls } from "./htmlVisualRewrite";
import { LightboxShell } from "./MediaLightbox";

export const OpenVisualContext = createContext<((tab: Extract<PreviewTab, { kind: "visual" }>) => void) | null>(null);

interface HtmlVisualFrameProps {
  embedded?: boolean;
  /** Inline HTML source (from ```html preview or toggled ```html block). */
  html?: string;
  /** File name in topic scratch visual dir (from ::clowder-visual / ::orca-visual). */
  file?: string;
  topicId?: string;
  title?: string;
  streaming?: boolean;
  onFillComposer?: (text: string) => void;
  onSendPrompt?: (text: string) => void;
  /** Optional callback when user wants to switch back to code block mode. */
  onToggleSource?: () => void;
}

const INLINE_HEIGHT_LIMIT = 320;

const IFRAME_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; " +
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.googleapis.com; " +
  "font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; " +
  "img-src data: blob: http://127.0.0.1:* http://localhost:* https:; " +
  "connect-src 'none';";

function getResolvedTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function buildThemeCss(theme: "dark" | "light"): string {
  if (theme === "dark") {
    return `:root {
  color-scheme: dark;
  --paper: #1c1c1b;
  --subtle: #242422;
  --elevated: #242422;
  --ink-strong: #f4f3ef;
  --ink: #dcdad6;
  --ink-2: #b4b1ab;
  --ink-3: #83807a;
  --hairline: rgba(255, 255, 255, 0.1);
  --hairline-strong: rgba(255, 255, 255, 0.18);
  --blue: #3b93ec;
  --green: #4dab9a;
  --amber: #e6a944;
  --danger: #ff7369;
  --font-body: "Noto Sans SC Variable", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-code: "Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, "Noto Sans SC Variable", "Noto Sans SC", monospace;

  /* Orca & shadcn compatible aliases */
  --background: #1c1c1b;
  --foreground: #dcdad6;
  --card: #242422;
  --card-foreground: #f4f3ef;
  --popover: #242422;
  --popover-foreground: #f4f3ef;
  --primary: #3b93ec;
  --primary-foreground: #ffffff;
  --secondary: #2b2b29;
  --secondary-foreground: #dcdad6;
  --muted: #242422;
  --muted-foreground: #a5a29c;
  --accent: rgba(255, 255, 255, 0.08);
  --accent-foreground: #f4f3ef;
  --destructive: #ff7369;
  --destructive-foreground: #ffffff;
  --border: rgba(255, 255, 255, 0.12);
  --input: rgba(255, 255, 255, 0.14);
  --ring: #3b93ec;
  --radius: 8px;
  --font-sans: var(--font-body);
  --font-mono: var(--font-code);
  --chart-1: #3b93ec;
  --chart-2: #4dab9a;
  --chart-3: #e6a944;
  --chart-4: #a78bfa;
  --chart-5: #ff7369;
  --scrollbar-thumb: rgba(255, 255, 255, 0.16);
  --scrollbar-thumb-hover: rgba(255, 255, 255, 0.3);
  --scrollbar-thumb-active: rgba(255, 255, 255, 0.42);
}`;
  }
  return `:root {
  color-scheme: light;
  --paper: #ffffff;
  --subtle: #f7f7f5;
  --elevated: #ffffff;
  --ink-strong: #171715;
  --ink: #37352f;
  --ink-2: rgba(55, 53, 47, 0.65);
  --ink-3: rgba(55, 53, 47, 0.45);
  --hairline: rgba(55, 53, 47, 0.1);
  --hairline-strong: rgba(55, 53, 47, 0.18);
  --blue: #2383e2;
  --green: #0f7b6c;
  --amber: #c47f17;
  --danger: #d94343;
  --font-body: "Noto Sans SC Variable", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-code: "Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "Cascadia Mono", Consolas, "Noto Sans SC Variable", "Noto Sans SC", monospace;

  /* Orca & shadcn compatible aliases */
  --background: #ffffff;
  --foreground: #37352f;
  --card: #f7f7f5;
  --card-foreground: #171715;
  --popover: #ffffff;
  --popover-foreground: #171715;
  --primary: #2383e2;
  --primary-foreground: #ffffff;
  --secondary: #f2f2ef;
  --secondary-foreground: #37352f;
  --muted: #f7f7f5;
  --muted-foreground: rgba(55, 53, 47, 0.6);
  --accent: rgba(55, 53, 47, 0.06);
  --accent-foreground: #171715;
  --destructive: #d94343;
  --destructive-foreground: #ffffff;
  --border: rgba(55, 53, 47, 0.11);
  --input: rgba(55, 53, 47, 0.14);
  --ring: #2383e2;
  --radius: 8px;
  --font-sans: var(--font-body);
  --font-mono: var(--font-code);
  --chart-1: #2383e2;
  --chart-2: #0f7b6c;
  --chart-3: #c47f17;
  --chart-4: #7c5cdb;
  --chart-5: #d94343;
  --scrollbar-thumb: rgba(55, 53, 47, 0.16);
  --scrollbar-thumb-hover: rgba(55, 53, 47, 0.3);
  --scrollbar-thumb-active: rgba(55, 53, 47, 0.42);
}`;
}

function buildSandboxedSrcDoc(rawHtml: string, frameId: string, theme: "dark" | "light"): string {
  const prelude = `<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${IFRAME_CSP}">
<style id="clowder-theme-vars">${buildThemeCss(theme)}</style>
<style>
*, *::before, *::after { box-sizing: border-box; }
html {
  margin: 0;
  padding: 0;
  height: auto;
  background: transparent;
}
body {
  display: flow-root;
  margin: 0;
  padding: 0;
  height: auto;
  background: transparent;
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.55;
  overflow-x: auto;
}
::-webkit-scrollbar,
*::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}
::-webkit-scrollbar-track,
::-webkit-scrollbar-corner,
*::-webkit-scrollbar-track,
*::-webkit-scrollbar-corner {
  background: transparent;
}
::-webkit-scrollbar-button,
*::-webkit-scrollbar-button {
  display: none;
  width: 0;
  height: 0;
}
::-webkit-scrollbar-thumb,
*::-webkit-scrollbar-thumb {
  background-color: var(--scrollbar-thumb);
  background-clip: content-box;
  border: 2px solid transparent;
  border-radius: 999px;
  min-height: 32px;
  min-width: 32px;
}
::-webkit-scrollbar-thumb:hover,
*::-webkit-scrollbar-thumb:hover {
  background-color: var(--scrollbar-thumb-hover);
  border-width: 1px;
}
::-webkit-scrollbar-thumb:active,
*::-webkit-scrollbar-thumb:active {
  background-color: var(--scrollbar-thumb-active);
  border-width: 1px;
}
@supports not selector(::-webkit-scrollbar) {
  * {
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) transparent;
  }
}
</style>
<script>
${buildVisualBridgeScript(frameId)}
</script>`;

  const trimmed = rawHtml.trim();
  if (/<head[\s>]/i.test(trimmed)) {
    return trimmed.replace(/<head([^>]*)>/i, (_m, attrs: string) => `<head${attrs}>\n${prelude}\n`);
  }
  if (/<html[\s>]/i.test(trimmed)) {
    return trimmed.replace(
      /<html([^>]*)>/i,
      (_m, attrs: string) => `<html${attrs}><head>\n${prelude}\n</head>`,
    );
  }
  return `<!doctype html><html><head>\n${prelude}\n</head><body>\n${trimmed}\n</body></html>`;
}

function VisualResourceNoticeBar({
  notice,
  onViewSource,
}: {
  notice: VisualResourceNotice;
  onViewSource: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  return (
    <div className="md-visual-notice" role="status" aria-live="polite">
      <span className="md-visual-notice-icon" aria-hidden="true">
        <AlertTriangle size={12} />
      </span>
      <span className="md-visual-notice-text">
        {formatVisualResourceNotice(notice, resolvedLocale)}
      </span>
      <button
        type="button"
        className="md-head-btn md-visual-notice-btn"
        onClick={onViewSource}
        title={L("查看安全源码", "View safe source")}
      >
        <Code2 size={12} />
        <span>{L("查看源码", "View source")}</span>
      </button>
    </div>
  );
}

export function HtmlVisualFrame({
  embedded,
  html,
  file,
  topicId,
  title,
  streaming = false,
  onFillComposer,
  onSendPrompt,
  onToggleSource,
}: HtmlVisualFrameProps) {
  const { L } = useI18n();
  const openVisual = useContext(OpenVisualContext);
  const frameId = useId();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const modalIframeRef = useRef<HTMLIFrameElement>(null);

  const [loadedHtml, setLoadedHtml] = useState<string>(html ?? "");
  const [loading, setLoading] = useState<boolean>(Boolean(file && !html));
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState<number>(64);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(getResolvedTheme);
  const [bridgeFeedback, setBridgeFeedback] = useState<string | null>(null);
  const [pendingSendText, setPendingSendText] = useState<string | null>(null);
  const [resourceNotice, setResourceNotice] = useState<VisualResourceNotice | null>(null);

  const fetchVisual = useCallback(async () => {
    if (!file || !topicId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(topicVisualUrl(topicId, file));
      if (!res.ok) {
        let msg = `${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data.error) msg = data.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const text = await res.text();
      setLoadedHtml(text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [file, topicId]);

  useEffect(() => {
    setResourceNotice(null);
    setExpanded(false);
    if (html !== undefined) {
      setLoadedHtml(html);
      setLoading(false);
      setError(null);
      return;
    }
    if (file && topicId && !streaming) {
      void fetchVisual();
    }
  }, [html, file, topicId, streaming, fetchVisual, reloadTick]);

  // Watch host light/dark theme and push live CSS variable updates into the sandbox.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      const next = getResolvedTheme();
      setTheme(next);
      const css = buildThemeCss(next);
      iframeRef.current?.contentWindow?.postMessage({ __clowderTheme: true, css }, "*");
      modalIframeRef.current?.contentWindow?.postMessage({ __clowderTheme: true, css }, "*");
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  // Listen to auto-height and interactive bridge messages from this iframe.
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as {
        __clowderVisual?: boolean;
        id?: string;
        type?: string;
        height?: number;
        text?: string;
      } | null;
      if (!d || !d.__clowderVisual || d.id !== frameId) return;
      const fromInline = ev.source === iframeRef.current?.contentWindow;
      const fromModal = ev.source === modalIframeRef.current?.contentWindow;
      if (!fromInline && !fromModal) return;

      if (d.type === "resource") {
        const notice = parseVisualResourceNotice(d, frameId);
        if (notice) setResourceNotice(notice);
        return;
      }

      if (d.type === "resize" && fromInline && typeof d.height === "number" && Number.isFinite(d.height)) {
        setHeight(Math.max(36, Math.ceil(d.height)));
      } else if (d.type === "fill" && typeof d.text === "string" && d.text.trim()) {
        onFillComposer?.(d.text.trim());
        const filledMsg = tr("已填入输入框", "Inserted into composer");
        setBridgeFeedback(filledMsg);
        window.setTimeout(() => setBridgeFeedback((curr) => (curr === filledMsg ? null : curr)), 1800);
      } else if (d.type === "send" && typeof d.text === "string" && d.text.trim()) {
        const clean = d.text.trim();
        onFillComposer?.(clean);
        if (onSendPrompt) {
          setPendingSendText(clean);
        } else {
          const filledMsg = tr("已填入输入框", "Inserted into composer");
          setBridgeFeedback(filledMsg);
          window.setTimeout(() => setBridgeFeedback((curr) => (curr === filledMsg ? null : curr)), 1800);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId, onFillComposer, onSendPrompt]);

  const srcDoc = useMemo(() => {
    if (!loadedHtml.trim()) return "";
    const rewritten = file
      ? rewriteLocalAssetUrls(loadedHtml, topicId, undefined, {
          visualUrl: topicVisualUrl,
          fileRawUrl: topicFileRawUrl,
        })
      : loadedHtml;
    return buildSandboxedSrcDoc(rewritten, frameId, theme);
  }, [loadedHtml, file, topicId, frameId, theme]);

  const displayTitle = title || file || L("交互式 HTML", "Interactive HTML");

  const handleCopy = () => {
    void navigator.clipboard?.writeText(loadedHtml);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleReload = () => {
    setResourceNotice(null);
    setReloadTick((n) => n + 1);
  };

  const toggleSourceView = () => {
    setResourceNotice(null);
    setShowSource((v) => !v);
  };

  const handleSwitchToHostSource = () => {
    setResourceNotice(null);
    setFullscreen(false);
    onToggleSource?.();
  };

  const openSourceView = () => {
    setResourceNotice(null);
    if (onToggleSource) {
      setFullscreen(false);
      onToggleSource();
      return;
    }
    setShowSource(true);
  };

  return (
    <div className={embedded ? "md-visual-wrap is-embedded" : "md-visual-wrap"}>
      <div className="md-block-head md-visual-head">
        <div className="md-visual-title-group">
          {!embedded && <span className="md-block-lang">{displayTitle}</span>}
          {bridgeFeedback && <span className="md-bridge-pill">{bridgeFeedback}</span>}
        </div>
        <div className="md-block-actions">
          {!embedded && !loading && !error && !showSource && height > INLINE_HEIGHT_LIMIT && (
            <button
              type="button"
              className="md-head-btn"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-label={expanded ? L("收起", "Collapse") : L("展开完整高度", "Expand full height")}
              title={expanded ? L("收起", "Collapse") : L("展开完整高度", "Expand full height")}
            >
              {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              <span>{expanded ? L("收起", "Collapse") : L("展开", "Expand")}</span>
            </button>
          )}
          {openVisual && !embedded && !streaming && !loading && !error && srcDoc && (
            <button
              type="button"
              className="md-head-btn"
              title={L("在右侧分屏预览", "Preview in right panel")}
              aria-label={L("在右侧分屏预览", "Preview in right panel")}
              onClick={() => openVisual({
                id: `visual:${file || frameId}`, kind: "visual", title: displayTitle,
                ...(file ? { file } : { html: loadedHtml }),
              })}
            >
              <PanelRightOpen size={13} />
            </button>
          )}
          {onToggleSource ? (
            <button
              type="button"
              className="md-head-btn"
              onClick={handleSwitchToHostSource}
              title={L("查看源码", "View source")}
            >
              <Code2 size={12} />
              <span>{L("源码", "Source")}</span>
            </button>
          ) : (
            <button
              type="button"
              className={`md-head-btn${showSource ? " is-active" : ""}`}
              onClick={toggleSourceView}
              title={showSource ? L("查看视图", "View preview") : L("查看源码", "View source")}
            >
              {showSource ? <Eye size={12} /> : <Code2 size={12} />}
              <span>{showSource ? L("预览", "Preview") : L("源码", "Source")}</span>
            </button>
          )}
          <button
            type="button"
            className="md-head-btn"
            onClick={handleReload}
            title={L("重新加载", "Reload")}
          >
            <RotateCw size={12} />
          </button>
          <button
            type="button"
            className="md-head-btn"
            onClick={() => setFullscreen(true)}
            title={L("全屏查看", "Fullscreen")}
          >
            <Maximize2 size={12} />
          </button>
          {!streaming && !loading && !error && loadedHtml.trim() && (
            <SaveWorkButton iconSize={12} className="md-head-btn" source={{ html: loadedHtml, title, name: file || title || L("交互预览", "Interactive preview") }} />
          )}
          {file && topicId && (
            <a
              className="md-head-btn"
              href={topicVisualUrl(topicId, file)}
              target="_blank"
              rel="noopener noreferrer"
              title={L("在新标签页打开", "Open in new tab")}
            >
              <ExternalLink size={12} />
            </a>
          )}
          <button
            type="button"
            className={`md-head-btn${copied ? " is-copied" : ""}`}
            onClick={handleCopy}
            title={copied ? L("已复制源码", "Source copied") : L("复制源码", "Copy source")}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </div>
      </div>

      {pendingSendText && onSendPrompt && (
        <div className="md-visual-confirm">
          <span className="md-visual-confirm-text" title={pendingSendText}>
            {L(
              `已填入输入框：“${pendingSendText.length > 56 ? `${pendingSendText.slice(0, 56)}…` : pendingSendText}”`,
              `Inserted into composer: “${pendingSendText.length > 56 ? `${pendingSendText.slice(0, 56)}…` : pendingSendText}”`,
            )}
          </span>
          <div className="md-visual-confirm-btns">
            <button
              type="button"
              className="md-confirm-send"
              onClick={() => {
                const toSend = pendingSendText;
                setPendingSendText(null);
                onSendPrompt(toSend);
              }}
            >
              <Send size={11} />
              <span>{L("立即发送", "Send now")}</span>
            </button>
            <button
              type="button"
              className="md-head-btn"
              onClick={() => setPendingSendText(null)}
            >
              {L("仅保留", "Keep draft")}
            </button>
          </div>
        </div>
      )}

      {resourceNotice && !showSource && !loading && !error && (
        <VisualResourceNoticeBar notice={resourceNotice} onViewSource={openSourceView} />
      )}

      {loading ? (
        <div className="md-visual-state">{L("正在加载交互视图…", "Loading interactive view…")}</div>
      ) : error ? (
        <div className="md-visual-state is-error">
          {L(`无法加载交互视图（${file}）：${error}`, `Failed to load interactive view (${file}): ${error}`)}
        </div>
      ) : showSource ? (
        <pre className="md-code-pre">
          <code>{loadedHtml}</code>
        </pre>
      ) : (
        <div className="md-visual-stage">
          <iframe
            key={`${frameId}-${reloadTick}`}
            ref={iframeRef}
            className="md-visual-iframe"
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            title={displayTitle}
            style={{ height: embedded ? "100%" : Math.min(height, expanded ? 2400 : INLINE_HEIGHT_LIMIT) }}
          />
        </div>
      )}

      {fullscreen && !error && (
        <LightboxShell
          title={displayTitle}
          size="wide"
          onClose={() => setFullscreen(false)}
          controls={
            <>
              <button
                type="button"
                className="md-head-btn"
                onClick={handleReload}
                title={L("重新加载", "Reload")}
              >
                <RotateCw size={12} />
              </button>
              {onToggleSource ? (
                <button
                  type="button"
                  className="md-head-btn"
                  onClick={handleSwitchToHostSource}
                  title={L("查看源码", "View source")}
                >
                  <Code2 size={12} />
                  <span>{L("源码", "Source")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className={`md-head-btn${showSource ? " is-active" : ""}`}
                  onClick={toggleSourceView}
                  title={showSource ? L("查看视图", "View preview") : L("查看源码", "View source")}
                >
                  {showSource ? <Eye size={12} /> : <Code2 size={12} />}
                  <span>{showSource ? L("预览", "Preview") : L("源码", "Source")}</span>
                </button>
              )}
              {!streaming && !loading && !error && loadedHtml.trim() && (
                <SaveWorkButton label iconSize={12} className="md-head-btn" source={{ html: loadedHtml, title, name: file || title || L("交互预览", "Interactive preview") }} />
              )}
              {file && topicId && (
                <a
                  className="md-head-btn"
                  href={topicVisualUrl(topicId, file)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={12} />
                  <span>{L("新标签页", "New tab")}</span>
                </a>
              )}
            </>
          }
        >
          {resourceNotice && !showSource && (
            <VisualResourceNoticeBar notice={resourceNotice} onViewSource={openSourceView} />
          )}
          {showSource ? (
            <div className="md-visual-fullsource">
              <pre className="md-code-pre">
                <code>{loadedHtml}</code>
              </pre>
            </div>
          ) : (
            <div className="md-lightbox-iframe-wrap">
              <iframe
                key={`${frameId}-modal-${reloadTick}`}
                ref={modalIframeRef}
                className="md-visual-iframe-full"
                sandbox="allow-scripts allow-downloads"
                allowFullScreen
                allow="fullscreen *"
                srcDoc={srcDoc}
                title={displayTitle}
              />
            </div>
          )}
        </LightboxShell>
      )}
    </div>
  );
}
