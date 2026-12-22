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

function normalizeMemberNameKey(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase();
}

export function findDuplicateMemberName(
  candidate: Pick<Agent, "id" | "name" | "displayName">,
  existingAgents: readonly Pick<Agent, "id" | "name" | "displayName">[],
): string | null {
  const candEntries: Array<{ key: string; label: string }> = [];
  const seenCand = new Set<string>();
  for (const raw of [candidate.displayName, candidate.name]) {
    const label = raw.trim().replace(/^@+/, "").trim();
    const key = normalizeMemberNameKey(raw);
    if (!key || seenCand.has(key)) continue;
    seenCand.add(key);
    candEntries.push({ key, label });
  }
  if (candEntries.length === 0) return null;

  for (const other of existingAgents) {
    if (candidate.id && other.id === candidate.id) continue;
    const otherKeys = new Set(
      [other.displayName, other.name].map(normalizeMemberNameKey).filter(Boolean),
    );
    for (const entry of candEntries) {
      if (otherKeys.has(entry.key)) {
        return entry.label;
      }
    }
  }
  return null;
}

export function pickUniqueMemberName(
  baseName: string,
  existingAgents: readonly Pick<Agent, "name" | "displayName">[],
): { displayName: string; name: string; usedBase: boolean } {
  const base = baseName.trim() || "Member";
  const used = new Set<string>();
  for (const a of existingAgents) {
    const dk = normalizeMemberNameKey(a.displayName);
    const nk = normalizeMemberNameKey(a.name);
    if (dk) used.add(dk);
    if (nk) used.add(nk);
  }
  const isFree = (display: string) => {
    const handle = deriveMentionHandle(display);
    return !used.has(normalizeMemberNameKey(display)) && !used.has(normalizeMemberNameKey(handle));
  };
  if (isFree(base)) {
    return { displayName: base, name: deriveMentionHandle(base), usedBase: true };
  }
  for (let n = 2; n < 10000; n++) {
    const display = `${base} ${n}`;
    if (isFree(display)) {
      return { displayName: display, name: deriveMentionHandle(display), usedBase: false };
    }
  }
  const fallback = `${base} ${Date.now()}`;
  return { displayName: fallback, name: deriveMentionHandle(fallback), usedBase: false };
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
  existingAgents?: readonly Pick<Agent, "id" | "name" | "displayName">[],
): { ok: true; payload: MemberSavePayload } | { ok: false; error: string } {
  const displayName = draft.displayName.trim();
  const rawName = draft.name.trim();
  if (!displayName && !rawName) {
    return { ok: false, error: tr("请填写成员名称", "Please enter a member name") };
  }
  const name = rawName || deriveMentionHandle(displayName);
  const resolvedDisplay = displayName || name;

  const nameEdited =
    !saved || resolvedDisplay !== saved.displayName || name !== saved.name;
  if (existingAgents && nameEdited) {
    const dup = findDuplicateMemberName(
      { id: draft.id, name, displayName: resolvedDisplay },
      existingAgents,
    );
    if (dup) {
      return {
        ok: false,
        error: tr(
          `成员名称「${dup}」已存在，请换一个名称`,
          `Member name "${dup}" already exists. Please choose another name.`,
        ),
      };
    }
  }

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

export interface MemberDeleteErrorState {
  agentId: string;
  message: string;
}

export function resolvePostDeleteSelectedId(
  currentSelectedId: string,
  deletedId: string,
  remainingAgents: readonly Pick<Agent, "id">[],
): string | null {
  if (currentSelectedId !== deletedId) return null;
  return remainingAgents[0]?.id ?? "";
}

export function resolveMemberDeleteError(
  err: MemberDeleteErrorState | null,
  activeAgentId: string,
): string {
  if (!err || !activeAgentId || err.agentId !== activeAgentId) return "";
  return err.message;
}

export interface RunMemberDeleteParams {
  targetId: string;
  agents: readonly Pick<Agent, "id">[];
  deletingIds: Set<string>;
  deletedIds: Set<string>;
  queuedSaves: Map<string, unknown>;
  clearSaveTimer: () => void;
  deleteAgent: (id: string) => Promise<void>;
  onAgentsChanged: () => Promise<void> | void;
  getActiveAgentId: () => string;
  isMounted: () => boolean;
  onStart: (targetId: string) => void;
  onSelectId: (nextId: string) => void;
  onError: (err: MemberDeleteErrorState) => void;
  onFinish: (targetId: string) => void;
}

export async function runMemberDelete(params: RunMemberDeleteParams): Promise<boolean> {
  const { targetId, deletingIds, deletedIds, queuedSaves } = params;
  if (!targetId || deletingIds.has(targetId)) return false;
  deletingIds.add(targetId);
  params.onStart(targetId);
  params.clearSaveTimer();
  deletedIds.add(targetId);
  queuedSaves.delete(targetId);
  try {
    const remaining = params.agents.filter((a) => a.id !== targetId);
    await params.deleteAgent(targetId);
    await params.onAgentsChanged();
    const nextSelected = resolvePostDeleteSelectedId(
      params.getActiveAgentId(),
      targetId,
      remaining,
    );
    if (params.isMounted() && nextSelected !== null) {
      params.onSelectId(nextSelected);
    }
    return true;
  } catch (e) {
    deletedIds.delete(targetId);
    if (params.isMounted()) {
      params.onError({
        agentId: targetId,
        message: e instanceof Error ? e.message : String(e),
      });
    }
    return false;
  } finally {
    deletingIds.delete(targetId);
    if (params.isMounted()) {
      params.onFinish(targetId);
    }
  }
}
