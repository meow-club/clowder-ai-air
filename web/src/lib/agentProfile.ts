import type { Agent, AgentProfile } from "./api.ts";

export const AGENT_PROFILE_SUMMARY_MAX = 40;
export const AGENT_PROFILE_STRENGTHS_MAX = 160;
export const AGENT_PROFILE_CAUTIONS_MAX = 160;

export function normalizeAgentProfile(profile?: AgentProfile | null): AgentProfile {
  return {
    summary: profile?.summary ?? "",
    strengths: profile?.strengths ?? "",
    cautions: profile?.cautions ?? "",
    autoUpdate: profile?.autoUpdate ?? true,
    sources: Array.isArray(profile?.sources) ? profile.sources : [],
    updatedAt: profile?.updatedAt ?? "",
  };
}

export function hasAgentProfileContent(profile?: AgentProfile | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.summary?.trim() || profile.strengths?.trim() || profile.cautions?.trim(),
  );
}

export function formatAgentProfilePromptPreview(
  agent: Pick<Agent, "id" | "displayName" | "adapter" | "model" | "reasoningEffort">,
  profile: AgentProfile,
): string {
  const summary = profile.summary.trim();
  const strengths = profile.strengths.trim().replace(/\n+/g, " ");
  const cautions = profile.cautions.trim().replace(/\n+/g, " ");
  let spec = agent.model ? `${agent.adapter} × ${agent.model}` : agent.adapter;
  if (agent.reasoningEffort?.trim()) {
    spec = `${spec} (${agent.reasoningEffort.trim()})`;
  }
  if (!summary && !strengths && !cautions) {
    return `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n（画像为空，不额外占用提示词空间）`;
  }
  const lines = [
    `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` | ${summary ? summary.replace(/\|/g, "\\|") : "—"} |`,
  ];
  if (strengths || cautions) {
    lines.push("");
    lines.push(`- **${agent.displayName}**（\`${agent.id}\`）：`);
    if (strengths) lines.push(`  - 擅长：${strengths}`);
    if (cautions) lines.push(`  - 注意：${cautions}`);
  }
  return lines.join("\n");
}
