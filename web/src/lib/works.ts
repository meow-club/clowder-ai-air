import type { Message, Work, WorkCardRef } from "./api.ts";

export function workQuote(work: Work, version: number): string {
  return `关于作品「${work.title}」（slug: \`${work.slug}\`, v${version}）：`;
}

function workTimestampMs(iso: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Return up to `limit` most recently updated works, falling back to original order on ties.
 */
export function pickRecentWorks(works: readonly Work[], limit = 3): Work[] {
  if (limit <= 0 || works.length === 0) return [];
  return [...works]
    .sort((a, b) => {
      const diff = workTimestampMs(b.updatedAt) - workTimestampMs(a.updatedAt);
      if (diff !== 0) return diff;
      return workTimestampMs(b.createdAt) - workTimestampMs(a.createdAt);
    })
    .slice(0, limit);
}

/**
 * Collect deduplicated work card refs attached to a message, preferring `workRefs`
 * while staying backward-compatible with legacy singular `workRef` system rows.
 */
export function collectMessageWorkRefs(
  msg: Pick<Message, "workRef" | "workRefs">,
): WorkCardRef[] {
  const refs = new Map<string, WorkCardRef>();
  for (const ref of [...(msg.workRefs ?? []), msg.workRef]) {
    if (!ref?.workId) continue;
    const previous = refs.get(ref.workId);
    if (!previous || ref.version > previous.version) refs.set(ref.workId, ref);
  }
  return [...refs.values()];
}

/** Plan cards before windowing. Keep the newest snapshot on the reply, even if
 * a standalone system row carries the newer version. Never rewrite stored messages. */
export function collectTimelineWorkRefs(messages: readonly Message[]) {
  const byMessage = new Map<string, WorkCardRef[]>();
  const turn = new Map<string, { owner: Message; ref: WorkCardRef }>();
  const standalone = new Map<string, string>();
  const redirects = new Map<string, string>();

  function flush() {
    for (const { owner, ref } of turn.values()) {
      const refs = byMessage.get(owner.id) ?? [];
      refs.push(ref);
      byMessage.set(owner.id, refs);
    }
    // Published versions retain the original system message ID for “回原话题”.
    for (const [id, workId] of standalone) {
      const target = turn.get(workId)?.owner.id;
      if (target && !byMessage.has(id)) redirects.set(id, target);
    }
    standalone.clear();
    turn.clear();
  }

  for (const m of messages) {
    if (m.channel === "dm") continue;
    if (m.senderType !== "agent" && m.senderType !== "system") {
      flush(); // A user message, external event or schedule starts a new turn.
      continue;
    }
    if (!m.workRef && !m.workRefs?.length) continue;
    for (const ref of collectMessageWorkRefs(m)) {
      if (m.senderType === "system" && !m.content && !m.approvalId && !m.decision) {
        standalone.set(m.id, ref.workId);
      }
      const card = turn.get(ref.workId);
      if (!card) {
        turn.set(ref.workId, { owner: m, ref });
        continue;
      }
      if (m.senderType === "agent" && (card.owner.senderType === "system" || m.content.trim())) {
        card.owner = m;
      }
      if (ref.version > card.ref.version) card.ref = ref;
    }
  }
  flush();
  return { byMessage, redirects };
}
