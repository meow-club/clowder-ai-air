import type {
  LibraryDiscoveredSkillGroup,
  LibraryDiscoveredSkillVariant,
  LibraryProblem,
  LibraryTargetInfo,
} from "../../lib/api";

export function safeSkillVariantAgents(
  variant?: Pick<LibraryDiscoveredSkillVariant, "agents"> | null,
): string[] {
  return Array.isArray(variant?.agents) ? variant.agents : [];
}

export function canTakeoverSkillVariant(
  group: Pick<LibraryDiscoveredSkillGroup, "inLibrary" | "agents">,
  variant: Pick<LibraryDiscoveredSkillVariant, "compareIncomplete" | "sameAsLibrary"> | undefined,
  selectedAgents: string[],
  busy: boolean,
): boolean {
  if (busy || group.inLibrary || !variant) return false;
  if (variant.compareIncomplete || variant.sameAsLibrary) return false;
  const available = Array.isArray(group.agents) ? group.agents : [];
  const validCount = selectedAgents.filter((id) => available.includes(id)).length;
  return validCount > 0;
}

export function collectFailedSkillAgents(
  problems: LibraryProblem[] | undefined,
  targets: LibraryTargetInfo[],
  skillName: string,
  candidateAgents?: string[],
): Set<string> {
  const failed = new Set<string>();
  if (!problems?.length) return failed;
  const candidateSet = candidateAgents ? new Set(candidateAgents) : null;
  const targetById = new Map(targets.map((t) => [t.id, t]));
  for (const p of problems) {
    if (p.kind !== "skill") continue;
    const item = (p.item ?? "").trim();
    const matchesSkill =
      item === skillName ||
      (p.path ? p.path.endsWith(`/${skillName}`) || p.path.endsWith(`\\${skillName}`) : false);
    if (!matchesSkill) continue;
    const ids = p.agents?.length ? p.agents : p.scope ? [p.scope] : [];
    for (const id of ids) {
      if (candidateSet && !candidateSet.has(id)) continue;
      if (targetById.has(id) || candidateSet?.has(id)) {
        failed.add(id);
      }
    }
  }
  return failed;
}

export function collectUnmanagedSkillAgents(
  problems: LibraryProblem[] | undefined,
  targets: LibraryTargetInfo[],
  skillName: string,
  candidateAgents?: string[],
): Set<string> {
  const unmanaged = problems?.filter((p) => p.code === "skill_unmanaged");
  return collectFailedSkillAgents(unmanaged, targets, skillName, candidateAgents);
}

export function formatSkillSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function filterDiscoveredSkillGroups(
  groups: LibraryDiscoveredSkillGroup[] | undefined,
  query: string,
  agentFilter: string,
): LibraryDiscoveredSkillGroup[] {
  const q = query.trim().toLowerCase();
  return (groups ?? []).filter((g) => {
    if (g.inLibrary) return false;
    if (agentFilter !== "all" && !(g.agents ?? []).includes(agentFilter)) {
      return false;
    }
    if (!q) return true;
    if ((g.name ?? "").toLowerCase().includes(q)) return true;
    return (g.variants ?? []).some((v) => (v.description ?? "").toLowerCase().includes(q));
  });
}
