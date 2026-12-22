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
