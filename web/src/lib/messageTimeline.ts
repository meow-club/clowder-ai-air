import type { Message, ToolEvent } from "./api.ts";

export type MessageTimelineBlock =
  | {
      kind: "steps";
      id: string;
      events: ToolEvent[];
      includeLegacyThinking: boolean;
      hasTrailingContent: boolean;
      hasPendingTools: boolean;
      isLastSteps: boolean;
      elapsedMs?: number;
    }
  | {
      kind: "text";
      id: string;
      text: string;
      isLastText: boolean;
    }
  | {
      kind: "steer";
      id: string;
      senderName: string;
      preview: string;
      refMessageId?: string;
      timestamp: string;
    };

function parseTimestampMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Formats a duration in milliseconds for process step summaries and individual rows.
 * Rounds total seconds cleanly so boundaries like 59.95s or 1m59.6s never render as "60.0s" or "1m60s".
 */
export function formatStepDuration(ms?: number): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

/**
 * Computes the wall-clock elapsed duration for a steps group from the preceding timeline anchor
 * (message creation or previous phase end) through the last event completion in the group.
 * Returns elapsedMs=undefined when no event timestamps are available so legacy callers can fall back.
 */
export function computeStepsElapsedMs(
  events: ToolEvent[],
  anchorMs: number | null,
): { elapsedMs?: number; startMs: number | null; endMs: number | null } {
  let minStart: number | null = null;
  let maxEnd: number | null = null;

  for (const ev of events) {
    const ts = parseTimestampMs(ev.timestamp);
    if (ts === null) continue;
    const dur =
      typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0
        ? ev.durationMs
        : 0;
    let evStart: number;
    let evEnd: number;
    if (ev.type === "tool_result") {
      evEnd = ts;
      evStart = ts - dur;
    } else {
      evStart = ts;
      evEnd = ts + dur;
    }
    if (minStart === null || evStart < minStart) minStart = evStart;
    if (maxEnd === null || evEnd > maxEnd) maxEnd = evEnd;
  }

  if (minStart === null || maxEnd === null) {
    return { elapsedMs: undefined, startMs: null, endMs: null };
  }

  const startMs = anchorMs !== null ? Math.min(anchorMs, minStart) : minStart;
  const span = Math.round(maxEnd - startMs);
  return {
    elapsedMs: span > 0 ? span : undefined,
    startMs,
    endMs: maxEnd,
  };
}

/**
 * Splits a single agent message into an interleaved chronological timeline of
 * prose segments, process/tool groups, and human steer dividers.
 * Legacy messages (without textOffset metadata) degrade cleanly to [steps, text].
 */
export function buildMessageTimeline(
  message: Pick<Message, "content" | "thinking" | "toolEvents"> &
    Partial<Pick<Message, "createdAt">>,
): MessageTimelineBlock[] {
  const content = message.content ?? "";
  const events = message.toolEvents ?? [];
  const hasLegacyThinking = Boolean(
    message.thinking &&
      message.thinking.trim().length > 0 &&
      !events.some((ev) => ev.type === "thinking"),
  );

  const blocks: MessageTimelineBlock[] = [];
  const toolOwnerBlock = new Map<string, Extract<MessageTimelineBlock, { kind: "steps" }>>();
  const pendingToolIds = new Set<string>();
  let pendingSteps: ToolEvent[] = [];
  let cursor = 0;
  let stepsCounter = 0;
  let textCounter = 0;

  const flushSteps = () => {
    const includeLegacy = stepsCounter === 0 && hasLegacyThinking;
    if (pendingSteps.length === 0 && !includeLegacy) {
      return;
    }
    const block: Extract<MessageTimelineBlock, { kind: "steps" }> = {
      kind: "steps",
      id: `steps-${stepsCounter++}`,
      events: pendingSteps,
      includeLegacyThinking: includeLegacy,
      hasTrailingContent: false,
      hasPendingTools: false,
      isLastSteps: false,
    };
    for (const id of pendingToolIds) {
      toolOwnerBlock.set(id, block);
    }
    pendingToolIds.clear();
    pendingSteps = [];
    blocks.push(block);
  };

  const emitTextSlice = (endOffset: number) => {
    const clamped = Math.max(cursor, Math.min(endOffset, content.length));
    if (clamped <= cursor) return;
    const slice = content.slice(cursor, clamped);
    cursor = clamped;
    const trimmed = slice.trim();
    if (!trimmed) return;
    flushSteps();
    blocks.push({
      kind: "text",
      id: `text-${textCounter++}`,
      text: trimmed,
      isLastText: false,
    });
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === "tool_result" && ev.id) {
      const owner = toolOwnerBlock.get(ev.id);
      if (owner) {
        owner.events.push(ev);
        continue;
      }
      if (pendingToolIds.has(ev.id)) {
        pendingSteps.push(ev);
        continue;
      }
    }

    if (typeof ev.textOffset === "number" && ev.textOffset > cursor) {
      emitTextSlice(ev.textOffset);
    }

    if (ev.type === "steer") {
      flushSteps();
      blocks.push({
        kind: "steer",
        id: ev.id || `steer-${blocks.length}`,
        senderName: (ev.input ?? "").trim(),
        preview: (ev.output ?? "").trim(),
        refMessageId: ev.refMessageId || undefined,
        timestamp: ev.timestamp,
      });
      continue;
    }

    if (ev.type === "tool_use" && ev.id) {
      pendingToolIds.add(ev.id);
    }
    pendingSteps.push(ev);
  }

  flushSteps();

  if (cursor < content.length) {
    const tail = content.slice(cursor).trim();
    if (tail.length > 0) {
      blocks.push({
        kind: "text",
        id: `text-${textCounter++}`,
        text: tail,
        isLastText: false,
      });
    }
  }

  let seenTrailingContent = false;
  let markedLastSteps = false;
  let markedLastText = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "text") {
      if (!markedLastText) {
        b.isLastText = true;
        markedLastText = true;
      }
      seenTrailingContent = true;
    } else if (b.kind === "steer") {
      seenTrailingContent = true;
    } else if (b.kind === "steps") {
      b.hasTrailingContent = seenTrailingContent;
      b.hasPendingTools = stepsBlockHasPendingTools(b.events);
      if (!markedLastSteps) {
        b.isLastSteps = true;
        markedLastSteps = true;
      }
    }
  }

  let anchorMs = parseTimestampMs(message.createdAt);
  for (const b of blocks) {
    if (b.kind === "steer") {
      const steerTs = parseTimestampMs(b.timestamp);
      if (steerTs !== null) {
        anchorMs = anchorMs === null ? steerTs : Math.max(anchorMs, steerTs);
      }
    } else if (b.kind === "steps") {
      const span = computeStepsElapsedMs(b.events, anchorMs);
      b.elapsedMs = span.elapsedMs;
      if (span.endMs !== null) {
        anchorMs = anchorMs === null ? span.endMs : Math.max(anchorMs, span.endMs);
      }
    }
  }

  return blocks;
}

function stepsBlockHasPendingTools(events: ToolEvent[]): boolean {
  const pending: Array<{ id: string; toolName: string }> = [];
  for (const ev of events) {
    if (ev.type === "tool_use") {
      pending.push({ id: ev.id ?? "", toolName: ev.toolName ?? "" });
    } else if (ev.type === "tool_result") {
      let matchIdx = -1;
      if (ev.id) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].id === ev.id) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx < 0) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (!ev.toolName || pending[i].toolName === ev.toolName) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx >= 0) {
        pending.splice(matchIdx, 1);
      }
    }
  }
  return pending.length > 0;
}
