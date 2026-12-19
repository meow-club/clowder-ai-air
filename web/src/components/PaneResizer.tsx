import { useEffect, useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import { paneDragWidth } from "../lib/paneWidth";
import "./PaneResizer.css";

interface PaneResizerProps {
  /** Which side of the workspace the resized pane lives on.
   *  "left": dragging right widens the pane.
   *  "right": dragging left widens the pane.
   */
  side: "left" | "right";
  variant: "gutter" | "edge" | "reading";
  width: number;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  label: string;
  onChange: (nextWidth: number) => void;
  onCommit: (finalWidth: number) => void;
  onReset: () => void;
}

const KEYBOARD_STEP_PX = 16;
const KEYBOARD_FAST_STEP_PX = 32;

export function PaneResizer({
  side,
  variant,
  width,
  defaultWidth,
  minWidth,
  maxWidth,
  label,
  onChange,
  onCommit,
  onReset,
}: PaneResizerProps) {
  const { L } = useI18n();
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    moved: boolean;
  } | null>(null);

  const clamp = (value: number) =>
    Math.max(minWidth, Math.min(Math.max(minWidth, maxWidth), Math.round(value)));

  useEffect(() => {
    if (!dragging) return;
    document.body.classList.add("is-col-resizing");
    return () => {
      document.body.classList.remove("is-col-resizing");
    };
  }, [dragging]);

  const finishDrag = (el: HTMLDivElement | null, pointerId?: number) => {
    const st = dragRef.current;
    if (!st) return;
    if (pointerId !== undefined && st.pointerId !== pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (el && el.hasPointerCapture(st.pointerId)) {
      try {
        el.releasePointerCapture(st.pointerId);
      } catch {
        // Ignore if capture was already lost
      }
    }
    if (variant === "reading") el?.style.removeProperty("--marker-y");
    if (st.moved) {
      onCommit(st.latestWidth);
    }
  };

  const reading = variant === "reading";
  const variantClass = reading ? "is-reading" : variant === "gutter" ? "is-gutter" : "is-edge";

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={minWidth}
      aria-valuemax={Math.max(minWidth, maxWidth)}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      title={L(`${label}（双击恢复默认）`, `${label} (double-click to reset)`)}
      className={`pane-resizer ${variantClass}${dragging ? " is-dragging" : ""}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startWidth: width,
          latestWidth: width,
          moved: false,
        };
        setDragging(true);
      }}
      onPointerLeave={(e) => {
        if (reading && !dragRef.current) e.currentTarget.style.removeProperty("--marker-y");
      }}
      onPointerMove={(e) => {
        if (reading) {
          const el = e.currentTarget;
          el.style.setProperty("--marker-y", (e.clientY - el.getBoundingClientRect().top) + "px");
        }
        const st = dragRef.current;
        if (!st || st.pointerId !== e.pointerId) return;
        const delta = e.clientX - st.startX;
        const next = clamp(paneDragWidth(st.startWidth, delta, side, reading));
        if (next !== st.latestWidth) {
          st.latestWidth = next;
          st.moved = true;
          onChange(next);
        }
      }}
      onPointerUp={(e) => {
        finishDrag(e.currentTarget, e.pointerId);
      }}
      onPointerCancel={(e) => {
        finishDrag(e.currentTarget, e.pointerId);
      }}
      onLostPointerCapture={(e) => {
        finishDrag(e.currentTarget);
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        dragRef.current = null;
        setDragging(false);
        onReset();
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? KEYBOARD_FAST_STEP_PX : KEYBOARD_STEP_PX;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          const dir = e.key === "ArrowRight" ? 1 : -1;
          const signedDelta = (side === "left" !== reading ? 1 : -1) * dir * step;
          const next = clamp(width + signedDelta);
          onChange(next);
          onCommit(next);
        } else if (e.key === "Home" || e.key === "0") {
          e.preventDefault();
          if (reading) return onReset();
          const next = clamp(defaultWidth);
          onChange(next);
          onCommit(next);
        }
      }}
    />
  );
}
