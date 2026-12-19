import { Check, Code2, Copy, Download, Eye, Maximize2 } from "lucide-react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { ZoomableLightbox } from "./MediaLightbox";
import { prepareSvgForCanvas } from "./svgNormalize";

interface MermaidBlockProps {
  code: string;
  streaming?: boolean;
}

let mermaidPromise: Promise<typeof import("mermaid")> | null = null;
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid");
  }
  return mermaidPromise;
}

// Mermaid mutates global singleton config and temporary DOM nodes in document.body
// during render(), so concurrent MermaidBlock mounts must be serialized.
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();
function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = mermaidRenderQueue.then(task, task);
  mermaidRenderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function cleanupMermaidTempNodes(id: string) {
  if (typeof document === "undefined") return;
  for (const targetId of [`d${id}`, id]) {
    const el = document.getElementById(targetId);
    if (el && el.parentElement === document.body) {
      el.remove();
    }
  }
}

function getResolvedTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export const MermaidBlock = memo(function MermaidBlock({ code, streaming = false }: MermaidBlockProps) {
  const { L } = useI18n();
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [svg, setSvg] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">(getResolvedTheme);
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const renderCountRef = useRef(0);

  // Sync with live light/dark theme changes.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(getResolvedTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const trimmed = code.trim();
    if (streaming) return;
    if (!trimmed) {
      setSvg("");
      setError(null);
      return;
    }

    let cancelled = false;
    const seq = ++renderCountRef.current;

    void enqueueMermaidRender(async () => {
      if (cancelled) return;
      const id = `clowder-mmd-${reactId}-${seq}`;
      try {
        const mod = await loadMermaid();
        if (cancelled) return;
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: theme === "dark" ? "dark" : "neutral",
          fontFamily:
            '"Noto Sans SC Variable", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif',
          themeVariables:
            theme === "dark"
              ? {
                  background: "transparent",
                  primaryColor: "#262c36",
                  primaryTextColor: "#ecebe6",
                  primaryBorderColor: "#3f4958",
                  lineColor: "#8b949e",
                  secondaryColor: "#242422",
                  tertiaryColor: "#1e1e1d",
                  clusterBkg: "#1e2024",
                  edgeLabelBackground: "#1b1c1f",
                }
              : {
                  background: "transparent",
                  primaryColor: "#f3f6fb",
                  primaryTextColor: "#1f1e1b",
                  primaryBorderColor: "#c8d5e8",
                  lineColor: "#6e6c66",
                  secondaryColor: "#f7f7f5",
                  tertiaryColor: "#fbfbfa",
                  clusterBkg: "#f7f7f5",
                  edgeLabelBackground: "#ffffff",
                },
        });
        const result = await mermaid.render(id, trimmed);
        cleanupMermaidTempNodes(id);
        if (!cancelled) {
          setSvg(result.svg);
          setError(null);
        }
      } catch (e) {
        cleanupMermaidTempNodes(id);
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [code, streaming, theme, reactId]);

  const inlineSvg = useMemo(() => prepareSvgForCanvas(svg), [svg]);
  const zoomSvg = useMemo(
    () => (zoomOpen && svg ? prepareSvgForCanvas(svg, { idSuffix: "-zoom" }) : null),
    [svg, zoomOpen],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const handleDownloadSvg = () => {
    if (!svg) return;
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "diagram.svg";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCanvasClick = () => {
    const sel = window.getSelection()?.toString();
    if (sel && sel.trim().length > 0) return;
    setZoomOpen(true);
  };

  const showingPreview = !streaming && mode === "preview" && Boolean(svg) && !error;

  return (
    <div className="md-rich-block">
      <div className="md-block-head">
        <span className="md-block-lang">
          Mermaid
          {streaming
            ? L(" · 生成中…", " · Generating…")
            : error
              ? L(" · 源码回退", " · Source fallback")
              : ""}
        </span>
        <div className="md-block-actions">
          {!streaming && svg && !error && (
            <>
              <button
                type="button"
                className={`md-head-btn${mode === "preview" ? " is-active" : ""}`}
                onClick={() => setMode((m) => (m === "preview" ? "source" : "preview"))}
                title={mode === "preview" ? L("查看源码", "View source") : L("查看图表", "View diagram")}
              >
                {mode === "preview" ? <Code2 size={12} /> : <Eye size={12} />}
                <span>{mode === "preview" ? L("源码", "Source") : L("图表", "Diagram")}</span>
              </button>
              <button
                type="button"
                className="md-head-btn"
                onClick={() => setZoomOpen(true)}
                title={L("全屏放大", "Fullscreen")}
              >
                <Maximize2 size={12} />
              </button>
              <button
                type="button"
                className="md-head-btn"
                onClick={handleDownloadSvg}
                title={L("导出 SVG", "Export SVG")}
              >
                <Download size={12} />
              </button>
            </>
          )}
          <button
            type="button"
            className={`md-head-btn${copied ? " is-copied" : ""}`}
            onClick={handleCopy}
            title={copied ? L("已复制", "Copied") : L("复制源码", "Copy source")}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
          </button>
        </div>
      </div>

      {showingPreview ? (
        <div
          className="md-mermaid-canvas"
          onClick={handleCanvasClick}
          title={L("点击放大查看", "Click to zoom")}
        >
          <div
            className="md-svg-frame"
            style={
              inlineSvg.width && inlineSvg.height
                ? {
                    width: `min(100%, ${inlineSvg.width}px)`,
                    aspectRatio: `${inlineSvg.width} / ${inlineSvg.height}`,
                  }
                : undefined
            }
            // Mermaid runs with securityLevel: "strict"
            dangerouslySetInnerHTML={{ __html: inlineSvg.html }}
          />
        </div>
      ) : (
        <pre className="md-code-pre">
          <code>{code}</code>
        </pre>
      )}

      {error && !streaming && mode === "preview" && (
        <div className="md-block-warn">
          {L("图表语法暂无法解析，已显示源码", "Unable to parse diagram syntax — showing source instead")}
        </div>
      )}

      {zoomOpen && zoomSvg && (
        <ZoomableLightbox
          title={L("Mermaid 图表", "Mermaid Diagram")}
          naturalWidth={zoomSvg.width}
          naturalHeight={zoomSvg.height}
          onClose={() => setZoomOpen(false)}
          extraControls={
            <button
              type="button"
              className="md-head-btn"
              onClick={handleDownloadSvg}
              title={L("导出 SVG", "Export SVG")}
            >
              <Download size={13} />
              <span>{L("导出", "Export")}</span>
            </button>
          }
        >
          {({ width, height }) => (
            <div
              className={`md-zoom-svg${width && height ? "" : " is-unsized"}`}
              dangerouslySetInnerHTML={{ __html: zoomSvg.html }}
            />
          )}
        </ZoomableLightbox>
      )}
    </div>
  );
});
