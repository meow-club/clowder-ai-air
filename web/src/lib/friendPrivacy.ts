import type { Approval, Message } from "./api/topicsTypes.ts";

export const REPLY_POLICY_ASK_BEFORE_SEND = "ask_before_send" as const;
export const REPLY_POLICY_AUTO = "auto" as const;
export const MAX_SHARE_NOTE_RUNES = 200;
export const FRIEND_SEND_ACTION_TYPE = "friend.send" as const;

export type FriendReplyPolicy =
  | typeof REPLY_POLICY_ASK_BEFORE_SEND
  | typeof REPLY_POLICY_AUTO;

export type FriendDeliveryState = "delivered" | "offline" | "unknown";

export interface FriendDeliveryResult {
  deliveryState: FriendDeliveryState;
  friendDeviceId?: string;
  friendName?: string;
  targetCat?: string;
  threadId?: string;
  topicId?: string;
  via?: string;
  latencyMs?: number;
  offline?: boolean;
  error?: string;
}

export type FriendOwnerTrustKind =
  | "desktop"
  | "mobile"
  | "attached_desktop"
  | "web";

export interface FriendOwnerTrustState {
  trusted: boolean;
  kind: FriendOwnerTrustKind;
}

/**
 * Matches backend EffectiveReplyPolicy:
 * legacy friends without stored policy default to "auto";
 * unknown non-empty values fail closed to "ask_before_send".
 */
export function effectiveReplyPolicy(raw?: string | null): FriendReplyPolicy {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "" || norm === REPLY_POLICY_AUTO) return REPLY_POLICY_AUTO;
  if (norm === REPLY_POLICY_ASK_BEFORE_SEND) return REPLY_POLICY_ASK_BEFORE_SEND;
  return REPLY_POLICY_ASK_BEFORE_SEND;
}

/** Counts Unicode code points (runes), matching Go len([]rune(s)). */
export function countUnicodeRunes(text: string): number {
  return Array.from(text).length;
}

/**
 * Replaces CR/LF line breaks with spaces and strips control characters while
 * preserving trailing/leading spaces during active editing.
 */
export function sanitizeShareNoteInput(raw: string): string {
  const normalizedBreaks = raw.replace(/\r\n/g, " ").replace(/[\r\n]/g, " ");
  let out = "";
  for (const ch of normalizedBreaks) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += ch;
  }
  return out;
}

/** Canonical normalization before saving (matches backend NormalizeShareNote). */
export function normalizeShareNoteForSave(raw: string): string {
  return sanitizeShareNoteInput(raw).trim();
}

export function isFriendSendApproval(
  approval: Pick<Approval, "actionType"> | null | undefined,
): boolean {
  return approval?.actionType === FRIEND_SEND_ACTION_TYPE;
}

export function parseFriendDeliveryResult(
  execResultJson?: string | null,
): FriendDeliveryResult | null {
  if (!execResultJson || typeof execResultJson !== "string") return null;
  try {
    const parsed = JSON.parse(execResultJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const state = parsed.deliveryState;
    if (state !== "delivered" && state !== "offline" && state !== "unknown") {
      return null;
    }
    return {
      deliveryState: state,
      friendDeviceId: typeof parsed.friendDeviceId === "string" ? parsed.friendDeviceId : undefined,
      friendName: typeof parsed.friendName === "string" ? parsed.friendName : undefined,
      targetCat: typeof parsed.targetCat === "string" ? parsed.targetCat : undefined,
      threadId: typeof parsed.threadId === "string" ? parsed.threadId : undefined,
      topicId: typeof parsed.topicId === "string" ? parsed.topicId : undefined,
      via: typeof parsed.via === "string" ? parsed.via : undefined,
      latencyMs: typeof parsed.latencyMs === "number" ? parsed.latencyMs : undefined,
      offline: typeof parsed.offline === "boolean" ? parsed.offline : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch {
    return null;
  }
}

export function resolveFriendApprovalDeliveryState(
  approval: Pick<Approval, "actionType" | "status" | "execStatus" | "execResultJson">,
): FriendDeliveryState | null {
  if (!isFriendSendApproval(approval) || approval.status !== "approved") {
    return null;
  }
  const parsed = parseFriendDeliveryResult(approval.execResultJson);
  if (parsed) return parsed.deliveryState;
  return null;
}

export function isFriendDMMessage(
  m: Pick<Message, "peerTopicId" | "eventMeta">,
): boolean {
  return (
    Boolean(m.peerTopicId?.startsWith("friend:")) ||
    m.eventMeta?.eventType === "friend_message"
  );
}

/**
 * True when a DM message belongs to the currently viewed dedicated friend topic
 * (`topic.externalKey === "clowder:" + msg.peerTopicId`), so it should render
 * as a flat glass-box row instead of being folded into `dm-fold`.
 */
export function isFlatFriendTopicMessage(
  m: Pick<Message, "channel" | "peerTopicId" | "eventMeta">,
  topicExternalKey?: string | null,
): boolean {
  if (m.channel !== "dm") return false;
  const ext = topicExternalKey?.trim();
  const peer = m.peerTopicId?.trim();
  if (!ext || !peer) return false;
  return ext === `clowder:${peer}`;
}

export function parseFriendDeviceIdFromPeerTopic(peerTopicId?: string | null): string | null {
  if (!peerTopicId) return null;
  const trimmed = peerTopicId.trim();
  if (!trimmed.startsWith("friend:")) return null;
  const id = trimmed.slice("friend:".length).trim();
  return id || null;
}

export function resolveFriendOwnerTrustState(input: {
  isRemote: boolean;
  isDesktop: boolean;
  canApproveFriendActions?: boolean | null;
  desktopMode?: "embedded" | "attached" | null;
}): FriendOwnerTrustState {
  if (input.isRemote) {
    return { trusted: true, kind: "mobile" };
  }
  if (input.isDesktop) {
    if (input.canApproveFriendActions === true) {
      return { trusted: true, kind: "desktop" };
    }
    return { trusted: false, kind: "attached_desktop" };
  }
  return { trusted: false, kind: "web" };
}
