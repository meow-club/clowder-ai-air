import type { Message, ToolEvent, Usage, WorkCardRef } from "./api.ts";

export type TopicStreamEvent =
  | { type: "message_created"; message: Message }
  | {
      type: "delta";
      delta: {
        messageId: string;
        agentId: string;
        kind: "text" | "thinking";
        text: string;
        stepId?: string;
        rev?: number;
        timestamp?: string;
      };
    }
  | {
      type: "tool_event";
      data: {
        messageId: string;
        agentId: string;
        event: ToolEvent;
        rev?: number;
      };
    }
  | {
      type: "tool_progress";
      data: {
        messageId: string;
        agentId: string;
        toolUseId: string;
        output: string;
        rev?: number;
        timestamp?: string;
      };
    }
  | {
      type: "message_works_updated";
      data: { messageId: string; workRefs: WorkCardRef[] };
    }
  | {
      type: "message_usage_updated";
      data: { messageId: string; usage: Usage };
    }
  | { type: "message_done"; message: Message }
  | { type: "message_deleted"; messageId: string };

function isEmptyStreaming(m: Message): boolean {
  return (
    m.status === "streaming" &&
    !m.content &&
    !m.thinking &&
    !(m.toolEvents && m.toolEvents.length > 0)
  );
}

export function sortTimelineMessages(list: Message[]): Message[] {
  return [...list].sort((a, b) => {
    const aWait = isEmptyStreaming(a) ? 1 : 0;
    const bWait = isEmptyStreaming(b) ? 1 : 0;
    if (aWait !== bWait) return aWait - bWait;
    return a.seq - b.seq;
  });
}

export function applyTopicStreamEvent(items: Message[], ev: TopicStreamEvent): Message[] {
  switch (ev.type) {
    case "message_created": {
      const exists = items.some((x) => x.id === ev.message.id);
      const next = exists
        ? items.map((x) => (x.id === ev.message.id ? ev.message : x))
        : [...items, ev.message];
      return sortTimelineMessages(next);
    }
    case "delta": {
      const d = ev.delta;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== d.messageId) return m;
        if (m.status !== "streaming") return m;
        if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
        changed = true;
        const nextRev = typeof d.rev === "number" ? d.rev : m.streamRev;
        if (d.kind === "thinking") {
          const nextThinking = (m.thinking ?? "") + d.text;
          if (!d.text) {
            return { ...m, thinking: nextThinking, streamRev: nextRev };
          }
          const existing = m.toolEvents ?? [];
          const targetId = d.stepId;
          let nextEvents = existing;
          if (targetId) {
            const deltaTs = d.timestamp || new Date().toISOString();
            const deltaMs = Date.parse(deltaTs);
            const idx = existing.findIndex((x) => x.type === "thinking" && x.id === targetId);
            if (idx >= 0) {
              nextEvents = existing.map((x, i) => {
                if (i !== idx) return x;
                const startMs = Date.parse(x.timestamp);
                const dur =
                  Number.isFinite(startMs) && Number.isFinite(deltaMs) && deltaMs > startMs
                    ? Math.round(deltaMs - startMs)
                    : x.durationMs;
                return {
                  ...x,
                  output: (x.output ?? "") + d.text,
                  durationMs: dur,
                };
              });
            } else {
              nextEvents = [
                ...existing,
                {
                  id: targetId,
                  type: "thinking",
                  toolName: "Thinking",
                  output: d.text,
                  status: "ok",
                  textOffset: m.content.length,
                  timestamp: deltaTs,
                },
              ];
            }
          }
          return { ...m, thinking: nextThinking, toolEvents: nextEvents, streamRev: nextRev };
        }
        return { ...m, content: m.content + d.text, streamRev: nextRev };
      });
      return changed ? next : items;
    }
    case "tool_event": {
      const d = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== d.messageId) return m;
        if (m.status !== "streaming") return m;
        if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
        changed = true;
        return {
          ...m,
          toolEvents: [...(m.toolEvents ?? []), d.event],
          streamRev: typeof d.rev === "number" ? d.rev : m.streamRev,
        };
      });
      return changed ? next : items;
    }
    case "tool_progress": {
      const d = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== d.messageId) return m;
        if (m.status !== "streaming") return m;
        if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
        const existing = m.toolEvents ?? [];
        let targetIdx = -1;
        if (d.toolUseId) {
          for (let i = existing.length - 1; i >= 0; i -= 1) {
            const te = existing[i];
            if (te.id !== d.toolUseId) continue;
            if (te.type === "tool_result") return m;
            if (te.type === "tool_use") {
              targetIdx = i;
              break;
            }
          }
        } else {
          const completed = new Set<string>();
          for (let i = existing.length - 1; i >= 0; i -= 1) {
            const te = existing[i];
            if (te.type === "tool_result") {
              if (te.id) completed.add(te.id);
              else break;
              continue;
            }
            if (te.type === "tool_use") {
              if (te.id && completed.has(te.id)) continue;
              targetIdx = i;
              break;
            }
          }
        }
        if (targetIdx < 0) return m;
        changed = true;
        const nextEvents = existing.map((te, idx) =>
          idx === targetIdx ? { ...te, output: d.output } : te,
        );
        return {
          ...m,
          toolEvents: nextEvents,
          streamRev: typeof d.rev === "number" ? d.rev : m.streamRev,
        };
      });
      return changed ? next : items;
    }
    case "message_works_updated": {
      const { messageId, workRefs } = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== messageId) return m;
        if (workRefs.length < (m.workRefs?.length ?? 0)) return m;
        changed = true;
        return { ...m, workRefs };
      });
      return changed ? next : items;
    }
    case "message_usage_updated": {
      const { messageId, usage } = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== messageId) return m;
        changed = true;
        return { ...m, usage: { ...(m.usage ?? {}), ...usage } };
      });
      return changed ? next : items;
    }
    case "message_done": {
      const done = ev.message;
      const exists = items.some((m) => m.id === done.id);
      const next = exists
        ? items.map((m) => (m.id === done.id ? done : m))
        : [...items, done];
      return sortTimelineMessages(next);
    }
    case "message_deleted": {
      if (!items.some((m) => m.id === ev.messageId)) return items;
      return items.filter((m) => m.id !== ev.messageId);
    }
  }
}

export function reconcileTopicMessagesSnapshot(
  snapshot: Message[],
  bufferedEvents: TopicStreamEvent[],
): Message[] {
  let next = sortTimelineMessages(snapshot);
  for (const ev of bufferedEvents) {
    next = applyTopicStreamEvent(next, ev);
  }
  return next;
}
