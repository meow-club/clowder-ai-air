export function stripHandoffMarkdown(raw: string): string {
  return raw
    .replace(/^[ \t]*(?:>[ \t]*)*(?:(?:#{1,6}|[-+*]|\d+[.)])[ \t]+)?/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__|\*|~~)(\S.*?)(?:\1)/g, "$2")
    .replace(/`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildHandoffPreview(raw: string): string {
  return stripHandoffMarkdown(raw);
}

export function formatTooltipExcerpt(raw: string, maxChars = 160): string {
  const chars = Array.from(buildHandoffPreview(raw));
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : chars.join("");
}

export function resolveVisibleThenNotify(thenNotify?: string): string | undefined {
  const id = thenNotify?.trim();
  return id && id.toLowerCase() !== "human" ? id : undefined;
}

export function hasHandoffGoal(goal?: string): boolean {
  return Boolean(goal?.trim());
}
