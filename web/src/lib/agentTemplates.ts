import type { Agent, AgentProfile, DetectedHarness, RoleTemplate, TeamPreset } from "./api.ts";

export interface ReadyTemplateCLI {
  id: string;
  label: string;
  authStatus?: string;
  accountId?: string;
  accountLabel?: string;
  viaBoundAccount?: boolean;
}

export interface PlannedTeamMember {
  key: string;
  role: RoleTemplate;
  adapter: string;
  adapterLabel: string;
  displayName: string;
  accountId?: string;
  accountLabel?: string;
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
 * Resolves ready CLIs shared by AddMemberTemplateModal and TeamPresetModal:
 * 1) Installed host CLIs whose authStatus !== "logged_out" (logged_in strictly precedes unknown).
 * 2) Host-logged-out CLIs that already have a ready member bound to a valid accountId.
 */
export function resolveReadyTemplateCLIs(
  harnesses: readonly Pick<DetectedHarness, "id" | "label" | "installed" | "authStatus">[],
  existingAgents: readonly (Pick<Agent, "adapter" | "available" | "runtimeUnavailable" | "accountId"> & { accountLabel?: string })[] = [],
): ReadyTemplateCLI[] {
  const boundByAdapter = new Map<string, { accountId: string; accountLabel?: string }>();
  for (const a of existingAgents) {
    const adp = (a.adapter || "").trim().toLowerCase();
    const accId = (a.accountId || "").trim();
    if (!adp || !accId || !a.available || a.runtimeUnavailable) continue;
    if (!boundByAdapter.has(adp)) {
      boundByAdapter.set(adp, { accountId: accId, accountLabel: a.accountLabel?.trim() || undefined });
    }
  }

  const loggedIn: ReadyTemplateCLI[] = [];
  const unknown: ReadyTemplateCLI[] = [];
  for (const h of harnesses) {
    if (!h.installed) continue;
    const adp = h.id.trim().toLowerCase();
    const bound = boundByAdapter.get(adp);
    if (h.authStatus === "logged_out") {
      if (bound) {
        loggedIn.push({
          id: h.id,
          label: h.label,
          authStatus: "logged_in",
          accountId: bound.accountId,
          accountLabel: bound.accountLabel,
          viaBoundAccount: true,
        });
      }
      continue;
    }
    const item: ReadyTemplateCLI = {
      id: h.id,
      label: h.label,
      authStatus: h.authStatus,
    };
    if (h.authStatus === "logged_in") loggedIn.push(item);
    else unknown.push(item);
  }
  return [...loggedIn, ...unknown];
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
 * Carries accountId when the CLI is usable via an existing bound account.
 */
export function planTeamPreset(params: {
  preset: TeamPreset;
  roles: readonly RoleTemplate[];
  readyHarnesses: readonly ReadyTemplateCLI[];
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
      key: `${preset.id}:${idx}:${role.id}`,
      role,
      adapter: h.id,
      adapterLabel: h.label,
      displayName,
      accountId: h.accountId,
      accountLabel: h.accountLabel,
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

export interface LibraryTargetLike {
  id: string;
  name: string;
  installed?: boolean;
  canInstructions?: boolean;
}

export interface A2ACollabScope {
  mode: "none" | "picked" | "all";
  targetLabels: string[];
  externalSyncLabels: string[];
}

/**
 * Resolves the effective scope of a2a-collab across three distinct states:
 * - "none": explicitly picked=true with zero target CLIs (backend injects nowhere).
 * - "picked": explicitly picked=true with specific target CLIs (+ intersection with external sync).
 * - "all": !picked (including not-yet-restored); applies in Clowder multi-member runtime,
 *   plus external CLI global file sync only for globalInstrAgents.
 */
export function resolveA2ACollabScope(params: {
  instrSets?: readonly LibraryInstrSetLike[];
  targets?: readonly LibraryTargetLike[];
  globalInstrAgents?: readonly string[];
}): A2ACollabScope {
  const { instrSets = [], targets = [], globalInstrAgents = [] } = params;
  const targetName = new Map(targets.map((t) => [t.id.toLowerCase(), t.name || t.id]));
  const mapLabels = (ids: readonly string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of ids) {
      const k = id.trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(targetName.get(k) || id);
    }
    return out;
  };

  const existing = instrSets.find((s) => s.id === A2A_COLLAB_ID);
  const globalSet = new Set(globalInstrAgents.map((id) => id.trim().toLowerCase()).filter(Boolean));
  const explicitIDs = (existing?.agents ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean);
  const hasExplicitAgents = explicitIDs.length > 0;

  if (existing?.picked && !hasExplicitAgents) {
    return { mode: "none", targetLabels: [], externalSyncLabels: [] };
  }
  if (existing?.picked || hasExplicitAgents) {
    return {
      mode: "picked",
      targetLabels: mapLabels(explicitIDs),
      externalSyncLabels: mapLabels(explicitIDs.filter((id) => globalSet.has(id))),
    };
  }

  return {
    mode: "all",
    targetLabels: [],
    externalSyncLabels: mapLabels(globalInstrAgents),
  };
}

export function shouldUnlockTeamPlan(state: TeamExecutionState): boolean {
  return state.completedKeys.size === 0 && !state.membersDone;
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

export interface TeamExecutionState {
  completedKeys: Set<string>;
  createdNames: string[];
  membersDone: boolean;
}

export function createEmptyTeamExecutionState(): TeamExecutionState {
  return { completedKeys: new Set<string>(), createdNames: [], membersDone: false };
}

/**
 * Executes a team preset incrementally and preserves completed steps so retries
 * never duplicate already-created members (or re-create members when only the
 * optional playbook step failed).
 */
export async function executeTeamPresetStepwise(params: {
  plan: readonly PlannedTeamMember[];
  state: TeamExecutionState;
  enablePlaybook: boolean;
  playbookAlreadyOn: boolean;
  createMember: (item: PlannedTeamMember) => Promise<{ displayName?: string }>;
  enablePlaybookFn: () => Promise<"already_on" | "enabled" | "restored_and_enabled">;
}): Promise<{
  state: TeamExecutionState;
  playbookStatus?: "already_on" | "enabled" | "restored_and_enabled";
  error?: string;
}> {
  const nextState: TeamExecutionState = {
    completedKeys: new Set(params.state.completedKeys),
    createdNames: [...params.state.createdNames],
    membersDone: params.state.membersDone,
  };
  try {
    if (!nextState.membersDone) {
      for (const item of params.plan) {
        if (nextState.completedKeys.has(item.key)) continue;
        const created = await params.createMember(item);
        nextState.completedKeys.add(item.key);
        nextState.createdNames.push(created.displayName || item.displayName);
      }
      nextState.membersDone = true;
    }
    let playbookStatus: "already_on" | "enabled" | "restored_and_enabled" | undefined;
    if (params.enablePlaybook && !params.playbookAlreadyOn) {
      playbookStatus = await params.enablePlaybookFn();
    }
    return { state: nextState, playbookStatus };
  } catch (e) {
    return {
      state: nextState,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
