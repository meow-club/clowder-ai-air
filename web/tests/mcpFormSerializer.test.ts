import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryMCPServer } from "../src/lib/api";
import {
  buildMcpFormState,
  buildMcpServerPayload,
  hasMultilineArgs,
  hasMultilineKV,
  parseArgsLines,
  parseKVLinesExact,
} from "../src/components/library/mcpFormSerializer.ts";

function sampleStdioServer(): LibraryMCPServer {
  return {
    name: "sample-stdio",
    pluginId: "plugin-abc",
    transport: "stdio",
    command: "npx",
    args: ["--label", "", "--next"],
    env: {
      PRIVATE_KEY: "line1\nline2",
      DB_PASS: " abc ",
      EMPTY_VAL: "",
    },
    agents: ["claude", "codex"],
    allAgents: false,
    startupTimeout: 15,
    callTimeout: 45,
    local: true,
    disabled: false,
    pausedAgents: ["dsh"],
    note: "original note",
    routeMode: "direct",
  };
}

test("editing only note preserves untouched multiline env, padded secret, empty args and hidden fields", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    note: "updated note",
  };
  const payload = buildMcpServerPayload(form, existing, { note: true });

  assert.deepEqual(payload, {
    ...existing,
    note: "updated note",
  });
  // Verify nested collections are cloned rather than aliased directly.
  assert.notEqual(payload.args, existing.args);
  assert.notEqual(payload.env, existing.env);
  assert.notEqual(payload.agents, existing.agents);
  assert.notEqual(payload.pausedAgents, existing.pausedAgents);
});

test("editing one field only updates that field while leaving others verbatim", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    command: "node",
    local: false,
  };
  const payload = buildMcpServerPayload(form, existing, { command: true, local: true });

  assert.equal(payload.command, "node");
  assert.equal(payload.local, false);
  assert.deepEqual(payload.args, existing.args);
  assert.deepEqual(payload.env, existing.env);
  assert.equal(payload.note, existing.note);
  assert.equal(payload.pluginId, existing.pluginId);
  assert.equal(payload.startupTimeout, existing.startupTimeout);
  assert.equal(payload.callTimeout, existing.callTimeout);
  assert.deepEqual(payload.pausedAgents, existing.pausedAgents);
  assert.equal(payload.routeMode, existing.routeMode);
});

test("parseArgsLines and parseKVLinesExact preserve whitespace and intermediate empty entries", () => {
  assert.deepEqual(parseArgsLines("--label\r\n\r\n--next"), ["--label", "", "--next"]);
  assert.deepEqual(parseArgsLines(""), []);

  assert.deepEqual(parseKVLinesExact("DB_PASS= abc \r\n# comment\r\nTOKEN=a=b=c\r\nEMPTY="), {
    DB_PASS: " abc ",
    TOKEN: "a=b=c",
    EMPTY: "",
  });
});

test("multiline raw fields are detected for read-only mode and preserved verbatim on save", () => {
  const existing = sampleStdioServer();
  assert.equal(hasMultilineKV(existing.env), true);
  assert.equal(hasMultilineArgs(existing.args), false);
  const saved = buildMcpServerPayload(
    { ...buildMcpFormState("edit", existing), note: "edited note while env is read-only" },
    existing,
    { note: true },
  );
  assert.deepEqual(saved, { ...existing, note: "edited note while env is read-only" });

  const httpExisting: LibraryMCPServer = {
    name: "sample-http",
    transport: "http",
    url: "https://example.com/mcp",
    headers: { "X-Cert": "BEGIN\nEND" },
    agents: ["claude"],
  };
  assert.equal(hasMultilineKV(httpExisting.headers), true);
  const savedHttp = buildMcpServerPayload(
    { ...buildMcpFormState("edit", httpExisting), url: "https://example.com/v2" },
    httpExisting,
    { url: true },
  );
  assert.deepEqual(savedHttp, { ...httpExisting, url: "https://example.com/v2" });
});

test("switching transport clears fields from the previous transport family", () => {
  const existing = sampleStdioServer();
  const form = {
    ...buildMcpFormState("edit", existing),
    transport: "http" as const,
    url: "https://example.com/mcp",
    headersText: "X-Token= keep-space ",
  };
  const payload = buildMcpServerPayload(form, existing, {
    transport: true,
    url: true,
    headers: true,
  });

  assert.equal(payload.transport, "http");
  assert.equal(payload.url, "https://example.com/mcp");
  assert.deepEqual(payload.headers, { "X-Token": " keep-space " });
  assert.equal(payload.command, undefined);
  assert.equal(payload.args, undefined);
  assert.equal(payload.env, undefined);
  assert.equal(payload.startupTimeout, existing.startupTimeout);
  assert.equal(payload.callTimeout, existing.callTimeout);
  assert.equal(payload.routeMode, existing.routeMode);
});
