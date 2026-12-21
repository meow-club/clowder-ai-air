import type { Agent, AgentProfile, DetectedHarness, RoleTemplate, TeamPreset } from "./api.ts";

export interface PlannedTeamMember {
  role: RoleTemplate;
  adapter: string;
  adapterLabel: string;
  displayName: string;
}

const A2A_COLLAB_ID = "a2a-collab";

export function normalizeTemplateNameKey(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().toLowerCase();
}

/**
 * Generates a unique member name that avoids case-insensitive / leading-@ collisions
 * with existing members (matching server validateAgentNameUnique).
 */
export function pickUniqueTemplateName(baseName: string, existingNames: readonly string[]): string {
  const base = baseName.trim();
  if (!base) return "";
  const taken = new Set(existingNames.map(normalizeTemplateNameKey).filter(Boolean));
  if (!taken.has(normalizeTemplateNameKey(base))) return base;
  let n = 2;
  while (taken.has(normalizeTemplateNameKey(`${base} ${n}`))) n += 1;
  return `${base} ${n}`;
}

/**
 * True when any of the 3 fields overwritten by a role template (summary, strengths, cautions)
 * already contain text. Used to gate the explicit replace-confirmation preview.
 */
export function hasTemplateTargetFields(profile?: Partial<AgentProfile> | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.summary?.trim() ||
    profile.strengths?.trim() ||
    profile.cautions?.trim(),
  );
}

/**
 * Checks whether the current ready roster still looks like a blank first-time setup
 * (at least one ready agent and none of them have role profile content yet).
 */
export function isOnboardingStarterBlank(agents: readonly Agent[]): boolean {
  const ready = agents.filter((a) => a.available && !a.runtimeUnavailable);
  if (ready.length === 0) return false;
  return ready.every((a) => !hasTemplateTargetFields(a.profile) && !a.profile?.personality?.trim());
}

/**
 * Builds the ordered team creation preview for Plan B presets.
 * - 1 ready CLI: creates multi-role clones on that CLI with customName=true and unique names.
 * - >=2 ready CLIs: rotates across ready CLIs in order.
 * Existing members are never modified or removed.
 */
export function planTeamPreset(params: {
  preset: TeamPreset;
  roles: readonly RoleTemplate[];
  readyHarnesses: readonly Pick<DetectedHarness, "id" | "label">[];
  existingAgents: readonly Pick<Agent, "name" | "displayName">[];
  defaultNameForAdapter?: (adapter: string, fallbackLabel: string) => string;
}): PlannedTeamMember[] {
  const { preset, roles, readyHarnesses, existingAgents, defaultNameForAdapter } = params;
  if (readyHarnesses.length === 0) return [];
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const takenNames: string[] = [];
  for (const a of existingAgents) {
    if (a.name) takenNames.push(a.name);
    if (a.displayName) takenNames.push(a.displayName);
  }
  const planned: PlannedTeamMember[] = [];
  preset.roleIds.forEach((roleId, idx) => {
    const role = roleById.get(roleId);
    if (!role) return;
    const h = readyHarnesses[idx % readyHarnesses.length];
    const adapterBase = defaultNameForAdapter ? defaultNameForAdapter(h.id, h.label) : h.label;
    const rawName = `${adapterBase} ${role.shortLabel || role.label}`.trim();
    const displayName = pickUniqueTemplateName(rawName, takenNames);
    takenNames.push(displayName);
    planned.push({
      role,
      adapter: h.id,
      adapterLabel: h.label,
      displayName,
    });
  });
  return planned;
}

export function buildProfileFromTemplate(role: RoleTemplate): {
  summary: string;
  strengths: string;
  cautions: string;
} {
  return {
    summary: role.summary,
    strengths: role.strengths,
    cautions: role.cautions,
  };
}

export interface LibraryInstrSetLike {
  id: string;
  on: boolean;
  name?: string;
  text?: string;
  agents?: string[];
  picked?: boolean;
}

/**
 * Ensures the built-in a2a-collab instruction set exists and is enabled.
 * Only called when the user explicitly opts in via the TeamPresetModal checkbox.
 */
export async function enableA2ACollabPlaybook(deps: {
  getLibrary: () => Promise<{ instrSets: LibraryInstrSetLike[] }>;
  restoreBuiltin: (id: string) => Promise<{ set?: LibraryInstrSetLike } | unknown>;
  updateInstrSet: (id: string, body: { on: boolean }) => Promise<unknown>;
}): Promise<"already_on" | "enabled" | "restored_and_enabled"> {
  const lib = await deps.getLibrary();
  const existing = lib.instrSets.find((s) => s.id === A2A_COLLAB_ID);
  if (existing?.on) return "already_on";
  if (!existing) {
    await deps.restoreBuiltin(A2A_COLLAB_ID);
    await deps.updateInstrSet(A2A_COLLAB_ID, { on: true });
    return "restored_and_enabled";
  }
  await deps.updateInstrSet(A2A_COLLAB_ID, { on: true });
  return "enabled";
}
