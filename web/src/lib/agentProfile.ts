import type { Agent, AgentProfile } from "./api.ts";

export const AGENT_PROFILE_SUMMARY_MAX = 40;
export const AGENT_PROFILE_STRENGTHS_MAX = 160;
export const AGENT_PROFILE_CAUTIONS_MAX = 160;
export const AGENT_PROFILE_PERSONALITY_MAX = 120;
export const AGENT_PROFILE_MOMENTS_MAX = 240;

export function normalizeAgentProfile(profile?: Partial<AgentProfile> | null): AgentProfile {
  return {
    summary: profile?.summary ?? "",
    strengths: profile?.strengths ?? "",
    cautions: profile?.cautions ?? "",
    personality: profile?.personality ?? "",
    moments: profile?.moments ?? "",
    autoUpdate: profile?.autoUpdate ?? true,
    sources: Array.isArray(profile?.sources) ? profile.sources : [],
    updatedAt: profile?.updatedAt ?? "",
  };
}

export function hasAgentProfileContent(profile?: Partial<AgentProfile> | null): boolean {
  if (!profile) return false;
  return Boolean(
    profile.summary?.trim() ||
      profile.strengths?.trim() ||
      profile.cautions?.trim() ||
      profile.personality?.trim() ||
      profile.moments?.trim(),
  );
}

export function formatAgentProfilePromptPreview(
  agent: Pick<Agent, "id" | "displayName" | "adapter" | "model" | "reasoningEffort">,
  profile: AgentProfile,
): string {
  const summary = profile.summary.trim();
  const strengths = profile.strengths.trim().replace(/\n+/g, " ");
  const cautions = profile.cautions.trim().replace(/\n+/g, " ");
  const personality = profile.personality.trim().replace(/\n+/g, " ");
  const moments = profile.moments
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  let spec = agent.model ? `${agent.adapter} × ${agent.model}` : agent.adapter;
  if (agent.reasoningEffort?.trim()) {
    spec = `${spec} (${agent.reasoningEffort.trim()})`;
  }
  if (!summary && !strengths && !cautions && !personality && moments.length === 0) {
    return `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n（画像为空，不额外占用提示词空间）`;
  }

  const lines: string[] = [];
  if (personality || moments.length > 0) {
    lines.push("【仅注入给自己】");
    if (personality) lines.push(`- 你的性格与口吻：${personality}`);
    if (moments.length > 0) {
      lines.push("- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：");
      for (const m of moments) {
        lines.push(`  - ${m}`);
      }
    }
  }

  if (summary || strengths || cautions) {
    if (lines.length > 0) {
      lines.push("");
      lines.push("【队友名册可见】");
    }
    lines.push(
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` | ${summary ? summary.replace(/\|/g, "\\|") : "—"} |`,
    );
    if (strengths || cautions) {
      lines.push("");
      lines.push(`- **${agent.displayName}**（\`${agent.id}\`）：`);
      if (strengths) lines.push(`  - 擅长：${strengths}`);
      if (cautions) lines.push(`  - 注意：${cautions}`);
    }
  }
  return lines.join("\n");
}
