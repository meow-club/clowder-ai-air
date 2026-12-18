import assert from "node:assert/strict";
import test from "node:test";
import {
  MEMORY_KINDS,
  MEMORY_KIND_VALUES,
  MEMORY_MCP_SERVER_NAME,
  buildMemoryMCPConfig,
  buildMemoryMCPJson,
  findMemoryProject,
  formatMemoryDateTime,
  isAgentRevoked,
  isMemoryKind,
  isProjectRevoked,
  memoryKindLabel,
  memoryScopeLabel,
  normalizeMemoryProjectKey,
  parseNonNegativeInt,
  revocationKey,
} from "../src/components/memoryViewUtils.ts";

test("memory kinds expose exactly the seven contract kinds in order", () => {
  assert.deepEqual(MEMORY_KIND_VALUES, [
    "profile",
    "preference",
    "rule",
    "reference",
    "fact",
    "procedure",
    "episode",
  ]);
  assert.equal(MEMORY_KINDS.length, 7);
  assert.equal(memoryKindLabel("profile"), "画像");
  assert.equal(memoryKindLabel("episode"), "经历");
  assert.equal(memoryKindLabel("custom"), "custom");
  assert.equal(memoryKindLabel(""), "未分类");
  assert.equal(isMemoryKind("rule"), true);
  assert.equal(isMemoryKind("unknown"), false);
});

test("memory scopes cover global, project, and agent", () => {
  assert.equal(memoryScopeLabel("global"), "全局");
  assert.equal(memoryScopeLabel("project"), "项目");
  assert.equal(memoryScopeLabel("agent"), "成员");
  assert.equal(memoryScopeLabel("other"), "other");
});

test("buildMemoryMCPJson produces shared mcpServers.clowder-memory config", () => {
  const mcp = { command: "clowder", args: ["mcp", "memory"] };
  const cfg = buildMemoryMCPConfig(mcp);
  assert.equal(MEMORY_MCP_SERVER_NAME, "clowder-memory");
  assert.deepEqual(cfg, {
    mcpServers: {
      "clowder-memory": { command: "clowder", args: ["mcp", "memory"] },
    },
  });
  const raw = buildMemoryMCPJson(mcp);
  const parsed = JSON.parse(raw) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  assert.equal(parsed.mcpServers["clowder-memory"].command, "clowder");
  assert.deepEqual(parsed.mcpServers["clowder-memory"].args, ["mcp", "memory"]);
  assert.match(raw, /\n  "mcpServers": \{/);
  // Command and args come from backend status rather than being hardcoded.
  const custom = buildMemoryMCPConfig({ command: "/opt/clowder", args: ["mcp", "memory", "--db", "x"] });
  assert.equal(custom.mcpServers["clowder-memory"].command, "/opt/clowder");
  assert.deepEqual(custom.mcpServers["clowder-memory"].args, [
    "mcp",
    "memory",
    "--db",
    "x",
  ]);
});

test("parseNonNegativeInt validates token budgets", () => {
  assert.equal(parseNonNegativeInt("0"), 0);
  assert.equal(parseNonNegativeInt(" 1500 "), 1500);
  assert.equal(parseNonNegativeInt("100000"), 100000);
  assert.equal(parseNonNegativeInt("-1"), null);
  assert.equal(parseNonNegativeInt("1.5"), null);
  assert.equal(parseNonNegativeInt("1e3"), null);
  assert.equal(parseNonNegativeInt(""), null);
  assert.equal(parseNonNegativeInt("abc"), null);
});

test("revocation helpers separate project-only and agent-only entries", () => {
  const revocations = [
    { projectId: "proj-1", agentId: "" },
    { projectId: "", agentId: "agent-1" },
    { projectId: "proj-2", agentId: "agent-2" },
  ];
  assert.equal(isProjectRevoked(revocations, "proj-1"), true);
  assert.equal(isProjectRevoked(revocations, "proj-2"), false);
  assert.equal(isProjectRevoked(revocations, "missing"), false);
  assert.equal(isAgentRevoked(revocations, "agent-1"), true);
  assert.equal(isAgentRevoked(revocations, "agent-2"), false);
  assert.equal(isAgentRevoked(revocations, "missing"), false);
  assert.equal(revocationKey(revocations[0]), "proj-1::*");
  assert.equal(revocationKey(revocations[1]), "*::agent-1");
  assert.equal(revocationKey(revocations[2]), "proj-2::agent-2");
  // Trailing slashes normalize identically to backend cleanProject.
  assert.equal(normalizeMemoryProjectKey("/repo/app/"), "/repo/app");
  assert.equal(normalizeMemoryProjectKey("C:\\repo\\app\\"), "C:\\repo\\app");
  assert.equal(
    isProjectRevoked([{ projectId: "/repo/app", agentId: "" }], "/repo/app/"),
    true,
  );
  const matched = findMemoryProject(
    [{ id: "uuid-1", name: "App", path: "/repo/app/", createdAt: "" }],
    "/repo/app",
  );
  assert.equal(matched?.id, "uuid-1");
  assert.equal(
    findMemoryProject(
      [{ id: "uuid-1", name: "App", path: "/repo/app", createdAt: "" }],
      "uuid-1",
    )?.name,
    "App",
  );
});

test("formatMemoryDateTime formats RFC3339 timestamps and preserves invalid input", () => {
  const formatted = formatMemoryDateTime("2026-12-17T06:00:00Z");
  assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatMemoryDateTime("not-a-date"), "not-a-date");
  assert.equal(formatMemoryDateTime(""), "");
});
