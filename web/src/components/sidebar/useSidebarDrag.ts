import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export interface DragStateSnapshot {
  kind: "project" | "unit";
  zoneId: string;
  key: string;
  fromIndex: number;
  groupEnd: number;
  dropSlot: number | null;
  startX: number;
  startY: number;
  lastClientY: number;
  active: boolean;
  onCommit: (reorderedSlot: number) => void;
}

export interface StartZoneDragOptions {
  kind: "project" | "unit";
  zoneId: string;
  key: string;
  fromIndex: number;
  totalInZone: number;
  onCommit: (dropSlot: number) => void;
}

export function useSidebarDrag(listRef: RefObject<HTMLDivElement | null>) {
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [draggingZone, setDraggingZone] = useState<string | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const dragStateRef = useRef<DragStateSnapshot | null>(null);
  const suppressClickRef = useRef(false);
  const autoScrollRafRef = useRef<number | null>(null);

  const computeZoneDropSlot = useCallback(
    (
      clientY: number,
      zoneId: string,
      fromIndex: number,
    ): { slot: number | null; groupEnd: number } => {
      const container = listRef.current;
      if (!container) return { slot: null, groupEnd: -1 };

      const allEls = Array.from(container.querySelectorAll<HTMLElement>("[data-drag-zone]"));
      const rows = allEls.filter((el) => el.dataset.dragZone === zoneId);
      const groupEnd = rows.length - 1;
      if (groupEnd <= 0) return { slot: null, groupEnd };

      let slot = groupEnd + 1;
      for (let i = 0; i <= groupEnd; i++) {
        const rect = rows[i].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          slot = i;
          break;
        }
      }
      if (slot === fromIndex || slot === fromIndex + 1) {
        return { slot: null, groupEnd };
      }
      return { slot, groupEnd };
    },
    [listRef],
  );

  const startZonePointerDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>, opts: StartZoneDragOptions) => {
      if (e.button !== 0 || opts.totalInZone <= 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, input, .topic-row-actions")) return;

      dragStateRef.current = {
        kind: opts.kind,
        zoneId: opts.zoneId,
        key: opts.key,
        fromIndex: opts.fromIndex,
        groupEnd: opts.totalInZone - 1,
        dropSlot: null,
        startX: e.clientX,
        startY: e.clientY,
        lastClientY: e.clientY,
        active: false,
        onCommit: opts.onCommit,
      };

      const stopAutoScroll = () => {
        if (autoScrollRafRef.current !== null) {
          cancelAnimationFrame(autoScrollRafRef.current);
          autoScrollRafRef.current = null;
        }
      };

      const stepAutoScroll = () => {
        const cur = dragStateRef.current;
        const container = listRef.current;
        if (!cur || !cur.active || !container) {
          autoScrollRafRef.current = null;
          return;
        }
        const rect = container.getBoundingClientRect();
        const edge = 28;
        let delta = 0;
        if (cur.lastClientY < rect.top + edge) {
          delta = -Math.max(2, Math.round(((rect.top + edge - cur.lastClientY) / edge) * 9));
        } else if (cur.lastClientY > rect.bottom - edge) {
          delta = Math.max(2, Math.round(((cur.lastClientY - (rect.bottom - edge)) / edge) * 9));
        }
        if (delta !== 0) {
          const prevScroll = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== prevScroll) {
            const { slot, groupEnd } = computeZoneDropSlot(
              cur.lastClientY,
              cur.zoneId,
              cur.fromIndex,
            );
            cur.groupEnd = groupEnd;
            if (slot !== cur.dropSlot) {
              cur.dropSlot = slot;
              setDropSlot(slot);
            }
          }
          autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
        } else {
          autoScrollRafRef.current = null;
        }
      };

      const onMove = (ev: PointerEvent) => {
        const cur = dragStateRef.current;
        if (!cur) return;
        cur.lastClientY = ev.clientY;
        if (!cur.active) {
          if (Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) < 5) {
            return;
          }
          cur.active = true;
          suppressClickRef.current = true;
          document.body.classList.add("is-dragging-topic");
          window.getSelection()?.removeAllRanges();
          setDraggingKey(cur.key);
          setDraggingZone(cur.zoneId);
        }
        const { slot, groupEnd } = computeZoneDropSlot(ev.clientY, cur.zoneId, cur.fromIndex);
        cur.groupEnd = groupEnd;
        if (slot !== cur.dropSlot) {
          cur.dropSlot = slot;
          setDropSlot(slot);
        }
        const container = listRef.current;
        if (container && autoScrollRafRef.current === null) {
          const rect = container.getBoundingClientRect();
          if (ev.clientY < rect.top + 28 || ev.clientY > rect.bottom - 28) {
            autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
          }
        }
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        stopAutoScroll();
        document.body.classList.remove("is-dragging-topic");

        const cur = dragStateRef.current;
        dragStateRef.current = null;
        setDraggingKey(null);
        setDraggingZone(null);
        setDropSlot(null);

        if (cur?.active) {
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
          if (ev.type === "pointerup" && cur.dropSlot !== null) {
            cur.onCommit(cur.dropSlot);
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [computeZoneDropSlot, listRef],
  );

  useEffect(() => {
    return () => {
      document.body.classList.remove("is-dragging-topic");
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
      }
    };
  }, []);

  return {
    draggingKey,
    draggingZone,
    dropSlot,
    dragStateRef,
    suppressClickRef,
    startZonePointerDrag,
  };
}
