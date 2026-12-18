import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  computeSheetDragOffset,
  computeSheetScrimOpacity,
  resolveSheetDragRelease,
} from "../lib/mobileSheet";
import "./MobileBottomSheet.css";

interface MobileBottomSheetProps {
  open: boolean;
  onClose: () => void;
  dismissible?: boolean;
  expandable?: boolean;
  initialExpanded?: boolean;
  ariaLabel?: string;
  header: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}

interface DragTracker {
  active: boolean;
  source: "handle" | "body";
  startY: number;
  startX: number;
  lastY: number;
  lastTime: number;
  velocity: number;
  lockedVertical: boolean;
  rejected: boolean;
}

/**
 * Interactive mobile bottom sheet with real finger-tracking gestures:
 * - Drag handle or header bar smoothly downward to dismiss, or upward to expand near full-height.
 * - Dragging downward from the top of the scrollable body seamlessly hands off into sheet dismissal.
 * - Tapping the handle toggles between default height and expanded height (when expandable).
 */
export function MobileBottomSheet({
  open,
  onClose,
  dismissible = true,
  expandable = true,
  initialExpanded = false,
  ariaLabel,
  header,
  children,
  footer,
  className = "",
}: MobileBottomSheetProps) {
  const sheetRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(initialExpanded);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [closing, setClosing] = useState(false);
  const dragOffsetRef = useRef(0);
  const didDragRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const dragRef = useRef<DragTracker | null>(null);

  useEffect(() => {
    if (open) {
      setExpanded(initialExpanded);
      setDragOffsetY(0);
      dragOffsetRef.current = 0;
      setDragging(false);
      setClosing(false);
    }
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [open, initialExpanded]);

  const animateClose = useCallback(() => {
    if (!dismissible || closing) return;
    setClosing(true);
    setDragging(false);
    const height = sheetRef.current?.getBoundingClientRect().height || 480;
    setDragOffsetY(height + 36);
    dragOffsetRef.current = height + 36;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      setDragOffsetY(0);
      dragOffsetRef.current = 0;
      onClose();
    }, 165);
  }, [dismissible, closing, onClose]);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        animateClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, dismissible, animateClose]);

  const startDrag = useCallback((clientX: number, clientY: number, source: "handle" | "body") => {
    if (closing) return;
    didDragRef.current = false;
    dragRef.current = {
      active: true,
      source,
      startX: clientX,
      startY: clientY,
      lastY: clientY,
      lastTime: performance.now(),
      velocity: 0,
      lockedVertical: source === "handle",
      rejected: false,
    };
  }, [closing]);

  const moveDrag = useCallback(
    (clientX: number, clientY: number, preventDefault?: () => void) => {
      const tr = dragRef.current;
      if (!tr || !tr.active || tr.rejected) return;

      const rawDx = clientX - tr.startX;
      const rawDy = clientY - tr.startY;

      if (!tr.lockedVertical) {
        if (Math.abs(rawDx) > 8 && Math.abs(rawDx) > Math.abs(rawDy)) {
          tr.rejected = true;
          return;
        }
        if (Math.abs(rawDy) < 6) {
          return;
        }
        if (tr.source === "body") {
          const bodyEl = bodyRef.current;
          // Only hijack body scroll when already at top and pulling downward
          if (rawDy <= 0 || (bodyEl && bodyEl.scrollTop > 1)) {
            tr.rejected = true;
            return;
          }
          // Re-anchor startY so the sheet doesn't jump by the initial slop
          tr.startY = clientY;
        }
        tr.lockedVertical = true;
      }

      const now = performance.now();
      const dt = Math.max(1, now - tr.lastTime);
      const instantVel = (clientY - tr.lastY) / dt;
      tr.velocity = tr.velocity * 0.45 + instantVel * 0.55;
      tr.lastY = clientY;
      tr.lastTime = now;

      const deltaY = clientY - tr.startY;
      if (tr.source === "body" && deltaY <= 0) {
        dragOffsetRef.current = 0;
        setDragOffsetY(0);
        setDragging(false);
        return;
      }

      if (Math.abs(deltaY) >= 6) {
        didDragRef.current = true;
      }
      const nextOffset = computeSheetDragOffset(deltaY, {
        dismissible,
        expandable,
        expanded,
      });
      if (preventDefault) preventDefault();
      if (!dragging) setDragging(true);
      dragOffsetRef.current = nextOffset;
      setDragOffsetY(nextOffset);
    },
    [dismissible, expandable, expanded, dragging],
  );

  const endDrag = useCallback(() => {
    const tr = dragRef.current;
    dragRef.current = null;
    if (!tr || !tr.active || tr.rejected || !tr.lockedVertical) {
      setDragging(false);
      return;
    }

    const offsetY = dragOffsetRef.current;
    const height = sheetRef.current?.getBoundingClientRect().height || 440;
    const decision = resolveSheetDragRelease({
      offsetY,
      velocityPxPerMs: tr.velocity,
      sheetHeight: height,
      dismissible,
      expandable,
      expanded,
    });

    if (decision.action === "dismiss") {
      animateClose();
      return;
    }

    setDragging(false);
    setDragOffsetY(0);
    dragOffsetRef.current = 0;
    if (decision.action === "expand") {
      setExpanded(true);
    } else if (decision.action === "collapse") {
      setExpanded(false);
    }
  }, [dismissible, expandable, expanded, animateClose]);

  // Pointer handlers for handle & header (supports mouse + pen + touch seamlessly)
  const handleChromePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Do not hijack clicks on interactive buttons/inputs inside the header
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select")) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    startDrag(e.clientX, e.clientY, "handle");
  };

  const handleChromePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current?.active || dragRef.current.source !== "handle") return;
    moveDrag(e.clientX, e.clientY);
  };

  const handleChromePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current?.active || dragRef.current.source !== "handle") return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    endDrag();
  };

  // Touch handlers for body top-overscroll handoff
  const handleBodyTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) return;
    const bodyEl = bodyRef.current;
    if (bodyEl && bodyEl.scrollTop > 1) return;
    const t = e.touches[0];
    startDrag(t.clientX, t.clientY, "body");
  };

  const handleBodyTouchMove = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1 || !dragRef.current?.active || dragRef.current.source !== "body") {
      return;
    }
    const t = e.touches[0];
    moveDrag(t.clientX, t.clientY, () => {
      if (e.cancelable) e.preventDefault();
    });
  };

  const handleBodyTouchEnd = () => {
    if (dragRef.current?.source === "body") {
      endDrag();
    }
  };

  if (!open) return null;

  const sheetHeight = sheetRef.current?.getBoundingClientRect().height || 460;
  const scrimOpacity = closing ? 0 : computeSheetScrimOpacity(dragOffsetY, sheetHeight);
  const sheetStyle: CSSProperties = {
    transform: dragOffsetY !== 0 ? `translate3d(0, ${dragOffsetY}px, 0)` : undefined,
    transition: dragging
      ? "none"
      : closing
        ? "transform 165ms cubic-bezier(0.32, 0.72, 0, 1)"
        : "transform 220ms cubic-bezier(0.22, 1, 0.36, 1), max-height 220ms cubic-bezier(0.22, 1, 0.36, 1)",
  };
  const scrimStyle: CSSProperties = {
    opacity: scrimOpacity,
    transition: dragging ? "none" : "opacity 170ms ease",
  };

  return (
    <div
      className="m-bs-scrim"
      style={scrimStyle}
      onClick={() => {
        if (dismissible) animateClose();
      }}
    >
      <section
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={`m-bs-sheet${expanded ? " is-expanded" : ""}${dragging ? " is-dragging" : ""}${className ? ` ${className}` : ""}`}
        style={sheetStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="m-bs-chrome"
          onPointerDown={handleChromePointerDown}
          onPointerMove={handleChromePointerMove}
          onPointerUp={handleChromePointerUp}
          onPointerCancel={handleChromePointerUp}
        >
          <div
            className="m-bs-handle-wrap"
            onClick={() => {
              if (didDragRef.current) {
                didDragRef.current = false;
                return;
              }
              if (expandable) {
                setExpanded((v) => !v);
              } else if (dismissible) {
                animateClose();
              }
            }}
            role="presentation"
          >
            <div className="m-bs-handle" />
          </div>
          <div className="m-bs-head">{header}</div>
        </div>

        <div
          ref={bodyRef}
          className="m-bs-body"
          onTouchStart={handleBodyTouchStart}
          onTouchMove={handleBodyTouchMove}
          onTouchEnd={handleBodyTouchEnd}
          onTouchCancel={handleBodyTouchEnd}
        >
          {children}
        </div>

        {footer && <div className="m-bs-footer">{footer}</div>}
      </section>
    </div>
  );
}
