import type { Agent, FriendCat } from "../../lib/api";

export const ME_SELECTION = "__me__";

const RE_SHORT_INVITE =
  /(?:^|[^A-Z0-9])CAT[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})(?:$|[^A-Z0-9])/i;
const RE_COMPACT_INVITE = /clowder-f2:\/\/([A-Za-z0-9_-]+)/i;
const RE_LEGACY_INVITE = /clowder-friend:\/\/v1\?d=([A-Za-z0-9_-]+)/i;

export function detectInviteInput(raw: string): {
  kind: "empty" | "short" | "compact" | "legacy" | "unknown";
  normalized: string;
} {
  const s = raw.trim();
  if (!s) return { kind: "empty", normalized: "" };
  const compactMatch = s.match(RE_COMPACT_INVITE);
  if (compactMatch) return { kind: "compact", normalized: `clowder-f2://${compactMatch[1]}` };
  const legacyMatch = s.match(RE_LEGACY_INVITE);
  if (legacyMatch) return { kind: "legacy", normalized: `clowder-friend://v1?d=${legacyMatch[1]}` };
  const shortMatch = s.match(RE_SHORT_INVITE);
  if (shortMatch) {
    return {
      kind: "short",
      normalized: `CAT-${shortMatch[1].toUpperCase()}-${shortMatch[2].toUpperCase()}`,
    };
  }
  return { kind: "unknown", normalized: s };
}

export function shellQuote(raw: string): string {
  return "'" + raw.replace(/'/g, "'\\''") + "'";
}

export function friendCatToAgent(cat: FriendCat): Agent {
  return {
    id: cat.id || cat.name,
    name: cat.name,
    displayName: cat.name,
    customName: true,
    avatar: cat.avatar || "",
    color: cat.color || "#3186FF",
    adapter: cat.adapter || "antigravity",
    accountId: "",
    model: "",
    reasoningEffort: "",
    aliases: [],
    profile: {
      summary: cat.role || "",
      strengths: "",
      cautions: "",
      personality: "",
      moments: "",
      autoUpdate: false,
      sources: [],
    },
    available: true,
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}
