import type { Agent, AgentProfile } from "./api.ts";
import { tr } from "./i18n.ts";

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
    return tr(
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n（画像为空，不额外占用提示词空间）`,
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` |\n(Empty profile — takes no extra prompt tokens)`,
    );
  }

  const lines: string[] = [];
  if (personality || moments.length > 0) {
    lines.push(tr("【仅注入给自己】", "[Self-only]"));
    if (personality) lines.push(tr(`- 你的性格与口吻：${personality}`, `- Your personality & voice: ${personality}`));
    if (moments.length > 0) {
      lines.push(
        tr(
          "- 你和主人的相处片段与共同梗（自然承接，不要像背规则一样生硬复述）：",
          "- Shared moments & inside jokes with the user (carry naturally, never recite like rules):",
        ),
      );
      for (const m of moments) {
        lines.push(`  - ${m}`);
      }
    }
  }

  if (summary || strengths || cautions) {
    if (lines.length > 0) {
      lines.push("");
      lines.push(tr("【队友名册可见】", "[Visible to teammates]"));
    }
    lines.push(
      `| \`${agent.id}\` | ${agent.displayName} | \`${spec}\` | ${summary ? summary.replace(/\|/g, "\\|") : "—"} |`,
    );
    if (strengths || cautions) {
      lines.push("");
      lines.push(tr(`- **${agent.displayName}**（\`${agent.id}\`）：`, `- **${agent.displayName}** (\`${agent.id}\`):`));
      if (strengths) lines.push(tr(`  - 擅长：${strengths}`, `  - Strengths: ${strengths}`));
      if (cautions) lines.push(tr(`  - 注意：${cautions}`, `  - Watch-outs: ${cautions}`));
    }
  }
  return lines.join("\n");
}
