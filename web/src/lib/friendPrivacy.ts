import type { Message } from "./api/topicsTypes.ts";

export const MAX_SHARE_NOTE_RUNES = 200;
export function countUnicodeRunes(text: string): number {
  return Array.from(text).length;
}

export function sanitizeShareNoteInput(raw: string): string {
  return raw.replace(/\r\n?|\n/g, " ").replace(/\p{Cc}/gu, "");
}

/** Canonical normalization before saving (matches backend NormalizeShareNote). */
export function normalizeShareNoteForSave(raw: string): string {
  return sanitizeShareNoteInput(raw).trim();
}

export function effectiveReplyPolicy(value?: string) {
  return !value || value === "auto" ? "auto" : "ask_before_send";
}

export function parseFriendDeviceIdFromPeerTopic(peer?: string) {
  return peer?.startsWith("friend:") ? peer.slice(7).trim() : "";
}

export function isFriendDMMessage(m: Pick<Message, "peerTopicId" | "eventMeta">) {
  return !!parseFriendDeviceIdFromPeerTopic(m.peerTopicId) || m.eventMeta?.eventType === "friend_message";
}

export function isFlatFriendTopicMessage(
  m: Pick<Message, "channel" | "peerTopicId" | "eventMeta">,
  key?: string,
) {
  if (!key?.startsWith("clowder:friend:")) return false;
  if (m.channel !== "dm") return m.eventMeta?.eventType === "friend_message";
  return !!parseFriendDeviceIdFromPeerTopic(m.peerTopicId) && key === "clowder:" + m.peerTopicId;
}
