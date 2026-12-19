import { api } from "../../lib/api";
import { isToolSnapshot } from "../../lib/topicImages";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Maximize2,
  Minus,
  Plus,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { createPortal } from "react-dom";
import { openExternalLink } from "../../lib/openRouter";
import { useI18n } from "../../lib/i18n";
import { buildSafeDownloadHref } from "../../lib/mobileSheet";
import type { LightboxImageItem } from "../../lib/topicImages";
import { SaveWorkButton } from "../SaveWork";
import { useFileActions } from "../FileContextMenu";
import { RelayImage, useRelayMediaUrl } from "../RelayImage";
import { computeFitScale } from "./svgNormalize";
import "./ImageLightbox.css";

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 5;
const ZOOM_STEP = 1.25;

function clampZoom(v: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(v * 1000) / 1000));
}

export interface ImageLightboxProps {
  src: string;
  alt?: string;
  fileRef?: string;
  /** Optional ordered gallery list enabling left/right switching & bottom filmstrip. */
  items?: LightboxImageItem[];
  /** Starting index within `items` (auto-matched by `src` when omitted). */
  initialIndex?: number;
  onOpenFile?: (fileRef: string) => void;
  hideSaveWork?: boolean;
  onClose: () => void;
}

export function ImageLightbox({
  src,
  alt,
  fileRef,
  items,
  initialIndex,
  hideSaveWork,
  onOpenFile,
  onClose,
}: ImageLightboxProps) {
  const { L } = useI18n();
  const galleryItems = useMemo<LightboxImageItem[]>(() => {
    if (items && items.length > 0) return items;
    return [{ src, alt, fileRef }];
  }, [items, src, alt, fileRef]);

  const resolvedInitialIndex = useMemo(() => {
    if (
      typeof initialIndex === "number" &&
      initialIndex >= 0 &&
      initialIndex < galleryItems.length
    ) {
      return initialIndex;
    }
    const matched = galleryItems.findIndex((it) => it.src === src);
    return matched >= 0 ? matched : 0;
  }, [galleryItems, initialIndex, src]);

  const [activeIndex, setActiveIndex] = useState(resolvedInitialIndex);
  const [copied, setCopied] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const [manualScale, setManualScale] = useState<number | null>(null);
  const [canPan, setCanPan] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [desktopTopInset, setDesktopTopInset] = useState(0);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const suppressCloseClickRef = useRef(false);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);

  const touchSwipeRef = useRef<{
    startX: number;
    startY: number;
    multiTouch: boolean;
  } | null>(null);

  const pendingAnchorRef = useRef<{
    ratio: number;
    anchorX: number;
    anchorY: number;
    prevScrollLeft: number;
    prevScrollTop: number;
  } | null>(null);

  // Keep the desktop titlebar (macOS traffic lights / Windows caption buttons / drag region)
  // unobstructed by starting the lightbox overlay cleanly beneath `.desktop-titlebar`.
  useLayoutEffect(() => {
    const measure = () => {
      const bar = document.querySelector<HTMLElement>(".desktop-titlebar");
      const h = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
      setDesktopTopInset((prev) => (prev === h ? prev : h));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Sync activeIndex when caller switches opening target
  useEffect(() => {
    setActiveIndex(resolvedInitialIndex);
    setManualScale(null);
    setCopied(false);
  }, [resolvedInitialIndex, src]);

  const safeIndex = Math.max(0, Math.min(activeIndex, galleryItems.length - 1));
  const activeItem = galleryItems[safeIndex] ?? { src, alt, fileRef };
  const isMulti = galleryItems.length > 1;
  const hasPrev = safeIndex > 0;
  const hasNext = safeIndex < galleryItems.length - 1;

  const fileActions = useFileActions();
  const { resolvedUrl } = useRelayMediaUrl(activeItem.src);
  const effectiveSrc = resolvedUrl || activeItem.src;

  useEffect(() => {
    setNaturalSize(null);
    setManualScale(null);
    setCopied(false);
  }, [effectiveSrc]);

  // Recover dimensions immediately if image was already browser-cached before onLoad fires.
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize((prev) =>
        prev && prev.width === img.naturalWidth && prev.height === img.naturalHeight
          ? prev
          : { width: img.naturalWidth, height: img.naturalHeight },
      );
    }
  }, [effectiveSrc]);

  // Keep active thumbnail centered inside the bottom filmstrip.
  useEffect(() => {
    if (!isMulti) return;
    const strip = stripRef.current;
    if (!strip) return;
    const activeBtn = strip.querySelector<HTMLElement>('[data-active="true"]');
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
    }
  }, [isMulti, safeIndex]);

  // Lightly warm browser cache for immediate neighbors (direct non-relay URLs).
  useEffect(() => {
    if (!isMulti || typeof Image === "undefined") return;
    const neighbors = [galleryItems[safeIndex - 1], galleryItems[safeIndex + 1]];
    for (const item of neighbors) {
      if (!item?.src) continue;
      if (item.src.startsWith("http") || item.src.startsWith("/api/") || item.src.startsWith("blob:")) {
        const pre = new Image();
        pre.src = item.src;
      }
    }
  }, [galleryItems, isMulti, safeIndex]);

  const effectiveScale = manualScale ?? fitScale;
  const scaledWidth =
    naturalSize && naturalSize.width > 0
      ? Math.max(1, Math.round(naturalSize.width * effectiveScale))
      : null;
  const scaledHeight =
    naturalSize && naturalSize.height > 0
      ? Math.max(1, Math.round(naturalSize.height * effectiveScale))
      : null;

  const recalcFit = useCallback(() => {
    const stage = stageRef.current;
    if (!stage || !naturalSize?.width || !naturalSize?.height) return;
    const narrow = stage.clientWidth <= 640;
    const padX = narrow ? 32 : isMulti ? 156 : 72;
    const padY = narrow ? 20 : 36;
    const availW = narrow
      ? Math.max(120, stage.clientWidth - padX)
      : Math.max(120, Math.min(stage.clientWidth - padX, 1140));
    const availH = Math.max(120, stage.clientHeight - padY);
    const next = computeFitScale(naturalSize.width, naturalSize.height, availW, availH, {
      minScale: MIN_ZOOM,
      maxFitScale: 1,
    });
    setFitScale((prev) => (Math.abs(prev - next) < 0.002 ? prev : next));
  }, [isMulti, naturalSize]);

  useLayoutEffect(() => {
    recalcFit();
    const stage = stageRef.current;
    if (!stage) return;
    const ro = new ResizeObserver(recalcFit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [recalcFit]);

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

  const handlePrev = useCallback(() => {
    setActiveIndex((prev) => (prev > 0 ? prev - 1 : prev));
  }, []);

  const handleNext = useCallback(() => {
    setActiveIndex((prev) => (prev < galleryItems.length - 1 ? prev + 1 : prev));
  }, [galleryItems.length]);

  // Unified keyboard navigation: Esc, ArrowLeft/Right, +, -, 0, 1
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft") {
        if (isMulti) {
          e.preventDefault();
          e.stopPropagation();
          handlePrev();
        }
      } else if (e.key === "ArrowRight") {
        if (isMulti) {
          e.preventDefault();
          e.stopPropagation();
          handleNext();
        }
      } else if (e.key === "+" || e.key === "=") {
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
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, isMulti, handlePrev, handleNext, handleZoomIn, handleZoomOut, handleFit, zoomTo]);

  // Direct mouse-wheel / trackpad-pinch zoom around cursor on the image stage.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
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
      moved: false,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || !stage || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
    }
    stage.scrollLeft = drag.scrollLeft - dx;
    stage.scrollTop = drag.scrollTop - dy;
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const stage = stageRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.moved) {
      suppressCloseClickRef.current = true;
      window.setTimeout(() => {
        suppressCloseClickRef.current = false;
      }, 0);
    }
    dragRef.current = null;
    setDragging(false);
    if (stage?.hasPointerCapture(e.pointerId)) {
      stage.releasePointerCapture(e.pointerId);
    }
  };

  const handleTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!isMulti || canPan) {
      touchSwipeRef.current = null;
      return;
    }
    if (e.touches.length !== 1) {
      touchSwipeRef.current = { startX: 0, startY: 0, multiTouch: true };
      return;
    }
    const t = e.touches[0];
    touchSwipeRef.current = { startX: t.clientX, startY: t.clientY, multiTouch: false };
  };

  const handleTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    const swipe = touchSwipeRef.current;
    touchSwipeRef.current = null;
    if (!swipe || swipe.multiTouch || !isMulti || canPan) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - swipe.startX;
    const dy = t.clientY - swipe.startY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      if (dx < 0) handleNext();
      else handlePrev();
    }
  };

  const handleBackdropClick = () => {
    if (suppressCloseClickRef.current) return;
    onClose();
  };

  const handleCopyImage = async () => {
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return;
      const resp = await fetch(effectiveSrc);
      const blob = await resp.blob();
      const pngBlob =
        blob.type === "image/png"
          ? blob
          : await new Promise<Blob>((resolve, reject) => {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.onload = () => {
                const canvas = document.createElement("canvas");
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                const ctx = canvas.getContext("2d");
                if (!ctx) {
                  reject(new Error("canvas unavailable"));
                  return;
                }
                ctx.drawImage(img, 0, 0);
                canvas.toBlob(
                  (out) => (out ? resolve(out) : reject(new Error("toBlob failed"))),
                  "image/png",
                );
              };
              img.onerror = () => reject(new Error("image load failed"));
              img.src = URL.createObjectURL(blob);
            });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard write unavailable or blocked
    }
  };

  const [resolved, setResolved] = useState<{ src: string; path: string }>();
  const { src: imageSrc, fileRef: original } = activeItem;
  useEffect(() => {
    if (!isToolSnapshot(imageSrc)) return;
    let cancelled = false;
    api.resolveToolImage(imageSrc, original).then(
      ({ path }) => { if (!cancelled) setResolved({ src: imageSrc, path }); },
      () => { if (!cancelled) setResolved(undefined); },
    );
    return () => { cancelled = true; };
  }, [imageSrc, original]);
  const activeFileRef = isToolSnapshot(imageSrc)
    ? (resolved?.src === imageSrc ? resolved.path : original)
    : original;
  const displayTitle = activeItem.alt || L("图片预览", "Image preview");
  const downloadHref = buildSafeDownloadHref(effectiveSrc);
  const isAtFit = manualScale === null || Math.abs(effectiveScale - fitScale) < 0.015;
  const pct = Math.round(effectiveScale * 100);

  const stageClass = [
    "img-lb-stage",
    canPan ? "is-pannable" : "",
    dragging ? "is-dragging" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <div
      className="md-lightbox-backdrop img-lb-backdrop"
      style={desktopTopInset > 0 ? { top: `${desktopTopInset}px` } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      onClick={handleBackdropClick}
    >
      {/* Top Floating Meta + Actions (no heavy solid modal bar) */}
      <div className="img-lb-top">
        <div className="img-lb-meta" onClick={(e) => e.stopPropagation()}>
          <span className="img-lb-name" title={displayTitle}>
            {displayTitle}
          </span>
          {isMulti && (
            <span className="img-lb-counter">
              {safeIndex + 1} / {galleryItems.length}
            </span>
          )}
        </div>

        <div className="img-lb-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="img-lb-btn img-lb-hide-mobile"
            onClick={handleZoomOut}
            disabled={effectiveScale <= MIN_ZOOM + 0.001}
            title={L("缩小 (-)", "Zoom out (-)")}
            aria-label={L("缩小", "Zoom out")}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="img-lb-btn img-lb-pct img-lb-hide-mobile"
            onClick={handleToggleFitOrActual}
            title={L("切换 100% 原始尺寸 / 适应窗口", "Toggle 100% actual size / fit window")}
            aria-label={L(`当前缩放 ${pct}%`, `Current zoom ${pct}%`)}
          >
            {pct}%
          </button>
          <button
            type="button"
            className="img-lb-btn img-lb-hide-mobile"
            onClick={handleZoomIn}
            disabled={effectiveScale >= MAX_ZOOM - 0.001}
            title={L("放大 (+)", "Zoom in (+)")}
            aria-label={L("放大", "Zoom in")}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className={`img-lb-btn img-lb-hide-mobile${isAtFit ? " is-active" : ""}`}
            onClick={handleFit}
            title={L("适应窗口 (0)", "Fit to window (0)")}
            aria-label={L("适应窗口", "Fit to window")}
          >
            <Maximize2 size={13} />
          </button>

          <span className="img-lb-sep img-lb-hide-mobile" aria-hidden="true" />

          {typeof ClipboardItem !== "undefined" && (
            <button
              type="button"
              className={`img-lb-btn${copied ? " is-copied" : ""}`}
              onClick={() => void handleCopyImage()}
              title={copied ? L("已复制图片", "Image copied") : L("复制图片", "Copy image")}
              aria-label={copied ? L("已复制图片", "Image copied") : L("复制图片", "Copy image")}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          )}
          <a
            href={downloadHref}
            download={activeItem.alt || "image"}
            className="img-lb-btn"
            title={L("下载图片", "Download image")}
            aria-label={L("下载图片", "Download image")}
          >
            <Download size={14} />
          </a>
          {!hideSaveWork && <SaveWorkButton className="img-lb-btn" source={{ src: activeItem.src, name: activeItem.alt || L("图片", "Image") }} />}
          {activeFileRef && fileActions && (
            <>
              <button
                type="button"
                className="img-lb-btn img-lb-hide-mobile"
                onClick={() => void fileActions.revealInFileManager(activeFileRef)}
                title={fileActions.revealLabel}
                aria-label={fileActions.revealLabel}
              >
                <FolderOpen size={14} />
              </button>
              <button
                type="button"
                className="img-lb-btn img-lb-hide-mobile"
                onClick={() => void fileActions.openInDefaultApp(activeFileRef)}
                title={L("用默认应用打开", "Open in default app")}
                aria-label={L("用默认应用打开", "Open in default app")}
              >
                <ExternalLink size={14} />
              </button>
            </>
          )}
          {activeFileRef && onOpenFile && (
            <button
              type="button"
              className="img-lb-btn img-lb-hide-mobile"
              onClick={() => {
                onClose();
                onOpenFile(activeFileRef);
              }}
              title={L("在标签页中打开", "Open in tab")}
              aria-label={L("在标签页中打开", "Open in tab")}
            >
              <FileCode2 size={14} />
            </button>
          )}
          {!activeFileRef && /^https?:\/\//i.test(activeItem.src) && (
            <button
              type="button"
              className="img-lb-btn img-lb-hide-mobile"
              onClick={() => void openExternalLink(activeItem.src)}
              title={L("在浏览器中打开原图", "Open original in browser")}
              aria-label={L("在浏览器中打开原图", "Open original in browser")}
            >
              <ExternalLink size={14} />
            </button>
          )}

          <span className="img-lb-sep" aria-hidden="true" />

          <button
            type="button"
            className="img-lb-btn"
            onClick={onClose}
            title={L("关闭 (Esc)", "Close (Esc)")}
            aria-label={L("关闭图片预览", "Close image preview")}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      {/* Main Frameless Image Stage + Left/Right Navigation */}
      <div
        className="img-lb-stage-wrap"
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {isMulti && (
          <button
            type="button"
            className="img-lb-nav is-prev"
            disabled={!hasPrev}
            onClick={(e) => {
              e.stopPropagation();
              handlePrev();
            }}
            title={L("上一张 (←)", "Previous (←)")}
            aria-label={L("上一张图片", "Previous image")}
          >
            <ChevronLeft size={20} />
          </button>
        )}

        <div
          ref={stageRef}
          className={stageClass}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div className="img-lb-pad">
            <div
              className="img-lb-surface"
              style={
                scaledWidth && scaledHeight
                  ? { width: `${scaledWidth}px`, height: `${scaledHeight}px` }
                  : undefined
              }
            >
              <img
                ref={imgRef}
                key={effectiveSrc}
                src={effectiveSrc}
                alt={activeItem.alt || ""}
                draggable={false}
                className={`img-lb-img${scaledWidth && scaledHeight ? " is-sized" : ""}`}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  handleToggleFitOrActual();
                }}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
                onContextMenu={(e) => {
                  if (!activeFileRef || !fileActions) return;
                  fileActions.openContextMenu(e, {
                    fileRef: activeFileRef,
                    label: activeItem.alt,
                    imageSrc: activeItem.src,
                  });
                }}
              />
            </div>
          </div>
        </div>

        {isMulti && (
          <button
            type="button"
            className="img-lb-nav is-next"
            disabled={!hasNext}
            onClick={(e) => {
              e.stopPropagation();
              handleNext();
            }}
            title={L("下一张 (→)", "Next (→)")}
            aria-label={L("下一张图片", "Next image")}
          >
            <ChevronRight size={20} />
          </button>
        )}
      </div>

      {/* Bottom Multi-Image Filmstrip Rail (auto-hidden for single images) */}
      {isMulti && (
        <div className="img-lb-strip-wrap">
          <div
            ref={stripRef}
            className="img-lb-strip"
            role="tablist"
            aria-label={L("图片缩略图列表", "Image thumbnails")}
            onClick={(e) => e.stopPropagation()}
            onWheel={(e) => {
              const el = stripRef.current;
              if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
              e.preventDefault();
              el.scrollLeft += e.deltaY;
            }}
          >
            {galleryItems.map((item, idx) => {
              const isActive = idx === safeIndex;
              const label = item.alt || L(`图片 ${idx + 1}`, `Image ${idx + 1}`);
              return (
                <button
                  key={`${item.src}-${idx}`}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-active={isActive ? "true" : undefined}
                  className={`img-lb-thumb${isActive ? " is-active" : ""}`}
                  title={label}
                  aria-label={L(
                    `切换到 ${label} (${idx + 1}/${galleryItems.length})`,
                    `Switch to ${label} (${idx + 1}/${galleryItems.length})`,
                  )}
                  onClick={() => setActiveIndex(idx)}
                >
                  <RelayImage src={item.src} alt={label} loading="lazy" />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
