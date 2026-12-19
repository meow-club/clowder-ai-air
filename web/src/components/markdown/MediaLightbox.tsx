import { Maximize2, Minus, Plus, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../lib/i18n";
import { computeFitScale } from "./svgNormalize";
import "./MediaLightbox.css";

export interface LightboxShellProps {
  title: ReactNode;
  controls?: ReactNode;
  size?: "wide" | "table";
  onClose: () => void;
  children: ReactNode;
}

/**
 * Unified portaled lightbox shell for Mermaid, SVG, Images, Tables, and HTML Visuals.
 * Always renders into `document.body` so ancestor `overflow: hidden`, `transform`,
 * or stacking contexts cannot clip or trap the overlay.
 */
export function LightboxShell({
  title,
  controls,
  size = "wide",
  onClose,
  children,
}: LightboxShellProps) {
  const { L } = useI18n();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const panelClass =
    size === "table"
      ? "md-lightbox-panel is-table-wide"
      : "md-lightbox-panel is-wide";

  const content = (
    <div className="md-lightbox-backdrop" onClick={onClose}>
      <div className={panelClass} onClick={(e) => e.stopPropagation()}>
        <div className="md-lightbox-bar">
          <div className="md-lightbox-title-wrap">
            {typeof title === "string" ? (
              <span className="md-lightbox-title">{title}</span>
            ) : (
              title
            )}
          </div>
          <div className="md-lightbox-controls">
            {controls}
            <button
              type="button"
              className="md-head-btn"
              onClick={onClose}
              title={L("关闭 (Esc)", "Close (Esc)")}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 5;
const ZOOM_STEP = 1.25;
const STAGE_PADDING = 48;

function clampZoom(v: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(v * 1000) / 1000));
}

export interface ZoomableLightboxProps {
  title: string;
  naturalWidth: number | null;
  naturalHeight: number | null;
  extraControls?: ReactNode;
  onClose: () => void;
  children: (dims: {
    width: number | null;
    height: number | null;
    scale: number;
  }) => ReactNode;
}

/**
 * Portaled zoomable + pannable lightbox stage shared by Mermaid, SVG, and Images.
 * Scales by layout dimensions (never CSS `transform: scale`) inside a `margin: auto`
 * flex scroll container, so content stays razor-sharp and scrollable on all 4 edges.
 */
export function ZoomableLightbox({
  title,
  naturalWidth,
  naturalHeight,
  extraControls,
  onClose,
  children,
}: ZoomableLightboxProps) {
  const { L } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = useState(1);
  const [manualScale, setManualScale] = useState<number | null>(null);
  const [canPan, setCanPan] = useState(false);
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  // Pending scroll anchor adjustment applied right after zoom state renders.
  const pendingAnchorRef = useRef<{
    ratio: number;
    anchorX: number;
    anchorY: number;
    prevScrollLeft: number;
    prevScrollTop: number;
  } | null>(null);

  const effectiveScale = manualScale ?? fitScale;
  const scaledWidth =
    naturalWidth && naturalWidth > 0 ? Math.max(1, Math.round(naturalWidth * effectiveScale)) : null;
  const scaledHeight =
    naturalHeight && naturalHeight > 0
      ? Math.max(1, Math.round(naturalHeight * effectiveScale))
      : null;

  const recalcFit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !naturalWidth || !naturalHeight) return;
    const availW = Math.max(120, stage.clientWidth - STAGE_PADDING);
    const availH = Math.max(120, stage.clientHeight - STAGE_PADDING);
    const next = computeFitScale(naturalWidth, naturalHeight, availW, availH, {
      minScale: MIN_ZOOM,
      maxFitScale: 1,
    });
    setFitScale((prev) => (Math.abs(prev - next) < 0.002 ? prev : next));
  }, [naturalWidth, naturalHeight]);

  useLayoutEffect(() => {
    recalcFit();
    const stage = stageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(recalcFit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [recalcFit]);

  // Apply focal-point scroll preservation and update pannable indicator after layout.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const pending = pendingAnchorRef.current;
    if (pending) {
      pendingAnchorRef.current = null;
      const nextLeft = (pending.prevScrollLeft + pending.anchorX) * pending.ratio - pending.anchorX;
      const nextTop = (pending.prevScrollTop + pending.anchorY) * pending.ratio - pending.anchorY;
      stage.scrollLeft = Math.max(0, nextLeft);
      stage.scrollTop = Math.max(0, nextTop);
    }
    setCanPan(
      stage.scrollWidth > stage.clientWidth + 2 || stage.scrollHeight > stage.clientHeight + 2,
    );
  }, [scaledWidth, scaledHeight, fitScale]);

  const zoomTo = useCallback(
    (nextScale: number, anchor?: { x: number; y: number }) => {
      const clamped = clampZoom(nextScale);
      const stage = stageRef.current;
      if (stage && effectiveScale > 0 && Math.abs(clamped - effectiveScale) > 0.001) {
        pendingAnchorRef.current = {
          ratio: clamped / effectiveScale,
          anchorX: anchor ? anchor.x : stage.clientWidth / 2,
          anchorY: anchor ? anchor.y : stage.clientHeight / 2,
          prevScrollLeft: stage.scrollLeft,
          prevScrollTop: stage.scrollTop,
        };
      }
      setManualScale(clamped);
    },
    [effectiveScale],
  );

  const handleZoomIn = useCallback(() => {
    zoomTo(effectiveScale * ZOOM_STEP);
  }, [effectiveScale, zoomTo]);

  const handleZoomOut = useCallback(() => {
    zoomTo(effectiveScale / ZOOM_STEP);
  }, [effectiveScale, zoomTo]);

  const handleFit = useCallback(() => {
    setManualScale(null);
  }, []);

  const handleToggleFitOrActual = useCallback(() => {
    if (Math.abs(effectiveScale - 1) > 0.02) {
      zoomTo(1);
    } else if (Math.abs(fitScale - 1) > 0.02) {
      setManualScale(null);
    } else {
      zoomTo(1.6);
    }
  }, [effectiveScale, fitScale, zoomTo]);

  // Keyboard zoom shortcuts (+, -, 0 fit, 1 actual size)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        handleZoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        handleZoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        handleFit();
      } else if (e.key === "1") {
        e.preventDefault();
        zoomTo(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleZoomIn, handleZoomOut, handleFit, zoomTo]);

  // Ctrl / Cmd + wheel zooms smoothly around cursor; plain wheel scrolls normally.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0025);
      zoomTo(effectiveScale * factor, {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [effectiveScale, zoomTo]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !canPan) return;
    const stage = stageRef.current;
    if (!stage) return;
    e.preventDefault();
    stage.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage || drag.pointerId !== e.pointerId) return;
    stage.scrollLeft = drag.scrollLeft - (e.clientX - drag.startX);
    stage.scrollTop = drag.scrollTop - (e.clientY - drag.startY);
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (stage?.hasPointerCapture(e.pointerId)) {
      stage.releasePointerCapture(e.pointerId);
    }
  };

  const isAtFit = manualScale === null || Math.abs(effectiveScale - fitScale) < 0.015;
  const pct = Math.round(effectiveScale * 100);

  const stageClass = [
    "md-zoom-stage",
    canPan ? "is-pannable" : "",
    dragging ? "is-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <LightboxShell
      title={title}
      size="wide"
      onClose={onClose}
      controls={
        <>
          <button
            type="button"
            className="md-head-btn"
            onClick={handleZoomOut}
            disabled={effectiveScale <= MIN_ZOOM + 0.001}
            title={L("缩小 (-)", "Zoom out (-)")}
          >
            <Minus size={13} />
          </button>
          <button
            type="button"
            className="md-head-btn md-zoom-pct-btn"
            onClick={handleToggleFitOrActual}
            title={L(
              "点击切换 100% 原始尺寸 / 适应窗口 (双击画布也可切换)",
              "Toggle 100% actual size / fit window (or double-click canvas)",
            )}
          >
            {pct}%
          </button>
          <button
            type="button"
            className="md-head-btn"
            onClick={handleZoomIn}
            disabled={effectiveScale >= MAX_ZOOM - 0.001}
            title={L("放大 (+)", "Zoom in (+)")}
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className={`md-head-btn${isAtFit ? " is-active" : ""}`}
            onClick={handleFit}
            title={L("适应窗口 (0)", "Fit to window (0)")}
          >
            <Maximize2 size={12} />
            <span>{L("适应", "Fit")}</span>
          </button>
          {extraControls}
        </>
      }
    >
      <div
        ref={stageRef}
        className={stageClass}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={handleToggleFitOrActual}
        title={
          canPan
            ? L(
                "按住拖拽平移，Ctrl/Cmd + 滚轮缩放，双击切换尺寸",
                "Drag to pan, Ctrl/Cmd + scroll to zoom, double-click to toggle size",
              )
            : L(
                "Ctrl/Cmd + 滚轮缩放，双击切换尺寸",
                "Ctrl/Cmd + scroll to zoom, double-click to toggle size",
              )
        }
      >
        <div className="md-zoom-pad">
          <div
            className="md-zoom-surface"
            style={
              scaledWidth && scaledHeight
                ? { width: `${scaledWidth}px`, height: `${scaledHeight}px` }
                : undefined
            }
          >
            {children({ width: scaledWidth, height: scaledHeight, scale: effectiveScale })}
          </div>
        </div>
      </div>
    </LightboxShell>
  );
}
