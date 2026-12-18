import type { MemoryMCP, MemoryRevocation, Project } from "../lib/api";

export const MEMORY_KINDS = [
  { value: "profile", label: "画像" },
  { value: "preference", label: "偏好" },
  { value: "rule", label: "规则" },
  { value: "reference", label: "参考" },
  { value: "fact", label: "事实" },
  { value: "procedure", label: "流程" },
  { value: "episode", label: "经历" },
] as const;

export type MemoryKindValue = (typeof MEMORY_KINDS)[number]["value"];

export const MEMORY_KIND_VALUES: MemoryKindValue[] = MEMORY_KINDS.map((item) => item.value);

export function isMemoryKind(value: unknown): value is MemoryKindValue {
  return typeof value === "string" && MEMORY_KIND_VALUES.includes(value as MemoryKindValue);
}

export function memoryKindLabel(kind: string): string {
  return MEMORY_KINDS.find((item) => item.value === kind)?.label ?? (kind || "未分类");
}

export function memoryScopeLabel(scope: string): string {
  switch (scope) {
    case "global":
      return "全局";
    case "project":
      return "项目";
    case "agent":
      return "成员";
    default:
      return scope || "未知范围";
  }
}

export const MEMORY_MCP_SERVER_NAME = "clowder-memory";

export interface MemoryMCPConfig {
  mcpServers: Record<string, { command: string; args: string[] }>;
}

export function buildMemoryMCPConfig(mcp: MemoryMCP): MemoryMCPConfig {
  return {
    mcpServers: {
      [MEMORY_MCP_SERVER_NAME]: {
        command: mcp.command,
        args: [...(mcp.args ?? [])],
      },
    },
  };
}

export function buildMemoryMCPJson(mcp: MemoryMCP): string {
  return JSON.stringify(buildMemoryMCPConfig(mcp), null, 2);
}

export function parseNonNegativeInt(raw: string): number | null {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function revocationKey(revocation: MemoryRevocation): string {
  return `${revocation.projectId || "*"}::${revocation.agentId || "*"}`;
}

export function normalizeMemoryProjectKey(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length <= 1) return trimmed;
  const cleaned = trimmed.replace(/[\\/]+$/, "");
  return cleaned || "/";
}

export function findMemoryProject(projects: Project[], key: string): Project | undefined {
  const norm = normalizeMemoryProjectKey(key);
  if (!norm) return undefined;
  return projects.find(
    (project) => normalizeMemoryProjectKey(project.path) === norm || project.id === norm,
  );
}

export function isProjectRevoked(revocations: MemoryRevocation[], projectKey: string): boolean {
  const norm = normalizeMemoryProjectKey(projectKey);
  if (!norm) return false;
  return revocations.some(
    (item) => normalizeMemoryProjectKey(item.projectId) === norm && !item.agentId,
  );
}

export function isAgentRevoked(revocations: MemoryRevocation[], agentId: string): boolean {
  if (!agentId) return false;
  return revocations.some((item) => item.agentId === agentId && !item.projectId);
}

export function formatMemoryDateTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}
