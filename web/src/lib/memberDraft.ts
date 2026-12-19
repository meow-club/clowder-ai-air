import type { Agent, ModelOption } from "./api";
import { tr } from "./i18n.ts";

export interface MemberSavePayload {
  name?: string;
  displayName?: string;
  customName?: boolean;
  avatar: string;
  color: string;
  adapter: Agent["adapter"];
  accountId: string;
  model: string;
  reasoningEffort: string;
  codexServiceTier: NonNullable<Agent["codexServiceTier"]>;
  aliases: string[];
  available: boolean;
}

export function deriveMentionHandle(displayName: string): string {
  return displayName.trim().replace(/\s+/g, "-");
}

export function parseMemberAliases(aliasesText: string): string[] {
  return aliasesText
    .split(/[,，\s]+/)
    .map((s) => s.trim().replace(/^@/, ""))
    .filter(Boolean);
}

export function buildMemberUpdatePayload(
  draft: Agent,
  aliasesText: string,
  saved?: Agent,
): { ok: true; payload: MemberSavePayload } | { ok: false; error: string } {
  const displayName = draft.displayName.trim();
  const rawName = draft.name.trim();
  if (!displayName && !rawName) {
    return { ok: false, error: tr("请填写成员名称", "Please enter a member name") };
  }
  const name = rawName || deriveMentionHandle(displayName);
  const resolvedDisplay = displayName || name;

  const basePayload: MemberSavePayload = {
    avatar: draft.avatar,
    color: draft.color,
    adapter: draft.adapter,
    accountId: (draft.accountId ?? "").trim(),
    model: draft.model,
    reasoningEffort: draft.reasoningEffort ?? "",
    codexServiceTier: draft.adapter === "codex" ? draft.codexServiceTier ?? "" : "",
    aliases: parseMemberAliases(aliasesText),
    available: draft.available,
  };

  if (saved) {
    const nameEdited =
      resolvedDisplay !== saved.displayName || name !== saved.name;
    if (!saved.customName && !nameEdited) {
      // Omit name/displayName when user did not touch name on a default-following member
      // so cross-tab locale/style switches never accidentally lock a stale default name.
      return { ok: true, payload: basePayload };
    }
    return {
      ok: true,
      payload: {
        ...basePayload,
        name,
        displayName: resolvedDisplay,
        customName: saved.customName || nameEdited,
      },
    };
  }

  return {
    ok: true,
    payload: {
      ...basePayload,
      name,
      displayName: resolvedDisplay,
    },
  };
}

export function hasMemberChanges(payload: MemberSavePayload, saved: Agent): boolean {
  if (
    (payload.displayName !== undefined && payload.displayName !== saved.displayName) ||
    (payload.name !== undefined && payload.name !== saved.name) ||
    payload.avatar !== saved.avatar ||
    payload.color !== saved.color ||
    payload.adapter !== saved.adapter ||
    payload.accountId !== (saved.accountId ?? "") ||
    payload.model !== saved.model ||
    payload.codexServiceTier !== (saved.codexServiceTier ?? "") ||
    payload.reasoningEffort !== (saved.reasoningEffort ?? "") ||
    payload.available !== saved.available
  ) {
    return true;
  }
  if (payload.aliases.length !== saved.aliases.length) {
    return true;
  }
  return payload.aliases.some((alias, idx) => alias !== saved.aliases[idx]);
}

export function reorderAgentIds(ids: string[], fromIndex: number, toIndex: number): string[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= ids.length ||
    toIndex >= ids.length ||
    fromIndex === toIndex
  ) {
    return ids.slice();
  }
  const next = ids.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function applyAgentOrder<T extends { id: string }>(
  items: T[],
  orderedIds: string[] | null,
): T[] {
  if (!orderedIds || orderedIds.length === 0) return items;
  const byId = new Map(items.map((item) => [item.id, item]));
  const result: T[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      result.push(item);
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) {
      result.push(item);
    }
  }
  return result;
}

export function supportsFast(model: ModelOption | null): boolean | undefined {
  return model?.serviceTiers?.some((tier) => tier === "priority" || tier === "fast");
}
