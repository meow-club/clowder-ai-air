import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent } from "../../lib/api";
import { applyAgentOrder, reorderAgentIds } from "../../lib/memberDraft";

export interface MemberDragState {
  id: string;
  fromIndex: number;
  toIndex: number;
  deltaY: number;
  stepHeight: number;
}

export interface UseMemberDragReorderOptions {
  agents: Agent[];
  onAgentsChangedRef: React.RefObject<(nextAgents?: Agent[]) => Promise<void> | void>;
  onError: (msg: string) => void;
}

export function useMemberDragReorder({
  agents,
  onAgentsChangedRef,
  onError,
}: UseMemberDragReorderOptions) {
  const [optimisticOrderIds, setOptimisticOrderIds] = useState<string[] | null>(null);
  const [dragState, setDragState] = useState<MemberDragState | null>(null);

  const mountedRef = useRef(true);
  const memberScrollRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const reorderSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      dragCleanupRef.current?.();
      mountedRef.current = false;
    };
  }, []);

  const displayedAgents = useMemo(
    () => applyAgentOrder(agents, optimisticOrderIds),
    [agents, optimisticOrderIds],
  );

  const commitAgentOrder = useCallback(
    async (nextIds: string[]) => {
      const seq = ++reorderSeqRef.current;
      setOptimisticOrderIds(nextIds);
      onErrorRef.current("");
      try {
        const updated = await api.reorderAgents(nextIds);
        await onAgentsChangedRef.current(updated);
        if (mountedRef.current && seq === reorderSeqRef.current) {
          setOptimisticOrderIds(null);
        }
      } catch (e) {
        if (mountedRef.current && seq === reorderSeqRef.current) {
          setOptimisticOrderIds(null);
          onErrorRef.current(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [onAgentsChangedRef],
  );

  const handleMemberPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, id: string, fromIndex: number) => {
      if (e.button !== 0 || displayedAgents.length < 2) return;
      dragCleanupRef.current?.();

      const container = memberScrollRef.current;
      const rows = container
        ? Array.from(container.querySelectorAll<HTMLElement>("[data-member-row-id]"))
        : [];
      let stepHeight = 52;
      if (rows.length >= 2) {
        const step = rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top;
        if (step > 0) stepHeight = step;
      } else if (rows.length === 1) {
        const h = rows[0].getBoundingClientRect().height;
        if (h > 0) stepHeight = h + 2;
      }

      const startX = e.clientX;
      const startY = e.clientY;
      const startScrollTop = container?.scrollTop ?? 0;
      const currentOrder = displayedAgents.map((item) => item.id);
      let activated = false;
      let latestToIndex = fromIndex;

      const onMove = (ev: PointerEvent) => {
        if (!activated) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          activated = true;
          suppressClickRef.current = true;
          document.body.classList.add("is-reordering-members");
        }
        const scrollDelta = (container?.scrollTop ?? 0) - startScrollTop;
        const rawDeltaY = ev.clientY - startY + scrollDelta;
        const minDelta = -fromIndex * stepHeight;
        const maxDelta = (currentOrder.length - 1 - fromIndex) * stepHeight;
        const clampedDeltaY = Math.max(minDelta, Math.min(maxDelta, rawDeltaY));
        const toIndex = Math.max(
          0,
          Math.min(currentOrder.length - 1, Math.round(fromIndex + clampedDeltaY / stepHeight)),
        );
        latestToIndex = toIndex;
        setDragState({ id, fromIndex, toIndex, deltaY: clampedDeltaY, stepHeight });
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        dragCleanupRef.current = null;
        document.body.classList.remove("is-reordering-members");
        setDragState(null);
        if (activated) {
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
          if (commit && latestToIndex !== fromIndex) {
            void commitAgentOrder(reorderAgentIds(currentOrder, fromIndex, latestToIndex));
          }
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      dragCleanupRef.current = () => finish(false);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [commitAgentOrder, displayedAgents],
  );

  return {
    displayedAgents,
    dragState,
    memberScrollRef,
    suppressClickRef,
    commitAgentOrder,
    handleMemberPointerDown,
  };
}
