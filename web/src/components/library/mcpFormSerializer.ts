import type { LibraryMCPServer } from "../../lib/api";
import { editLibraryScope } from "../../lib/librarySelection.ts";
import { formatKVLines } from "./helpers.ts";

export type McpEditableField =
  | "name"
  | "transport"
  | "command"
  | "args"
  | "env"
  | "url"
  | "headers"
  | "note"
  | "local"
  | "scope";

export type McpDirtyFields = Partial<Record<McpEditableField, true>>;

export interface McpFormState {
  editingName: string | null;
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  argsText: string;
  url: string;
  envText: string;
  headersText: string;
  note: string;
  local: boolean;
  scope: { agents: string[]; allAgents: boolean };
}

export const EMPTY_MCP_FORM: McpFormState = {
  editingName: null,
  name: "",
  transport: "stdio",
  command: "",
  argsText: "",
  url: "",
  envText: "",
  headersText: "",
  note: "",
  local: false,
  scope: { agents: [], allAgents: false },
};

export function hasMultilineValue(s?: string): boolean {
  return Boolean(s && (s.includes("\n") || s.includes("\r")));
}

export function hasMultilineKV(map?: Record<string, string>): boolean {
  if (!map) return false;
  return Object.entries(map).some(([k, v]) => hasMultilineValue(k) || hasMultilineValue(v));
}

export function hasMultilineArgs(args?: string[]): boolean {
  if (!args) return false;
  return args.some((a) => hasMultilineValue(a));
}

/**
 * Parse one argument per line while preserving leading/trailing whitespace and
 * intermediate empty arguments.
 */
export function parseArgsLines(raw: string): string[] {
  const norm = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (norm === "") return [];
  return norm.split("\n");
}

/**
 * Parse KEY=VALUE lines while keeping value whitespace verbatim after the first "=".
 */
export function parseKVLinesExact(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const norm = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  for (const line of norm.split("\n")) {
    if (line === "" || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1);
    if (k) out[k] = v;
  }
  return out;
}

export function buildMcpFormState(
  mode: "new" | "edit",
  server?: LibraryMCPServer,
): McpFormState {
  if (mode === "edit" && server) {
    return {
      editingName: server.name,
      name: server.name,
      transport: server.transport === "http" || server.transport === "sse" ? server.transport : "stdio",
      command: server.command ?? "",
      argsText: (server.args ?? []).join("\n"),
      url: server.url ?? "",
      envText: formatKVLines(server.env),
      headersText: formatKVLines(server.headers),
      note: server.note ?? "",
      local: Boolean(server.local),
      scope: editLibraryScope(server),
    };
  }
  return { ...EMPTY_MCP_FORM, scope: { agents: [], allAgents: true } };
}

export function findLossyEditedFields(
  existing: LibraryMCPServer | undefined,
  dirty: McpDirtyFields,
  transport: "stdio" | "http" | "sse",
): ("args" | "env" | "headers")[] {
  if (!existing) return [];
  const lossy: ("args" | "env" | "headers")[] = [];
  if (transport === "stdio") {
    if (dirty.args && hasMultilineArgs(existing.args)) lossy.push("args");
    if (dirty.env && hasMultilineKV(existing.env)) lossy.push("env");
  } else if (dirty.headers && hasMultilineKV(existing.headers)) {
    lossy.push("headers");
  }
  return lossy;
}

function normalizeTransport(raw?: string): "stdio" | "http" | "sse" {
  return raw === "http" || raw === "sse" ? raw : "stdio";
}

function cloneMap(map?: Record<string, string>): Record<string, string> | undefined {
  if (!map) return undefined;
  return { ...map };
}

/**
 * Build the API payload for create or edit.
 * In edit mode, untouched fields are copied verbatim from the GET baseline so
 * unrelated edits (e.g. changing note) never truncate multiline values, trim
 * leading/trailing whitespace, or drop empty arguments.
 */
export function buildMcpServerPayload(
  form: McpFormState,
  existing?: LibraryMCPServer,
  dirty: McpDirtyFields = {},
): LibraryMCPServer {
  if (!form.editingName || !existing) {
    return {
      name: form.name.trim(),
      pluginId: existing?.pluginId,
      transport: form.transport,
      command: form.transport === "stdio" ? form.command.trim() : undefined,
      args: form.transport === "stdio" ? parseArgsLines(form.argsText) : undefined,
      env: form.transport === "stdio" ? parseKVLinesExact(form.envText) : undefined,
      url: form.transport !== "stdio" ? form.url.trim() : undefined,
      headers: form.transport !== "stdio" ? parseKVLinesExact(form.headersText) : undefined,
      ...form.scope,
      startupTimeout: existing?.startupTimeout,
      callTimeout: existing?.callTimeout,
      disabled: existing?.disabled,
      pausedAgents: existing?.pausedAgents ? [...existing.pausedAgents] : undefined,
      routeMode: existing?.routeMode,
      note: form.note.trim() || undefined,
      local: form.local,
    };
  }

  const prevTransport = normalizeTransport(existing.transport);
  const nextTransport = dirty.transport ? form.transport : prevTransport;
  const switchedFamily = (prevTransport === "stdio") !== (nextTransport === "stdio");

  const payload: LibraryMCPServer = {
    name: dirty.name ? form.name.trim() : existing.name,
    pluginId: existing.pluginId,
    transport: nextTransport,
    agents: dirty.scope ? [...form.scope.agents] : [...(existing.agents ?? [])],
    allAgents: dirty.scope ? form.scope.allAgents : existing.allAgents,
    startupTimeout: existing.startupTimeout,
    callTimeout: existing.callTimeout,
    local: dirty.local ? form.local : existing.local,
    disabled: existing.disabled,
    pausedAgents: existing.pausedAgents ? [...existing.pausedAgents] : undefined,
    note: dirty.note ? form.note.trim() || undefined : existing.note,
    routeMode: existing.routeMode,
  };

  if (nextTransport === "stdio") {
    payload.command = dirty.command || switchedFamily ? form.command.trim() : existing.command;
    payload.args = dirty.args
      ? parseArgsLines(form.argsText)
      : switchedFamily
        ? parseArgsLines(form.argsText)
        : existing.args
          ? [...existing.args]
          : undefined;
    payload.env = dirty.env
      ? parseKVLinesExact(form.envText)
      : switchedFamily
        ? parseKVLinesExact(form.envText)
        : cloneMap(existing.env);
    if (switchedFamily) {
      payload.url = undefined;
      payload.headers = undefined;
    }
  } else {
    if (switchedFamily) {
      payload.command = undefined;
      payload.args = undefined;
      payload.env = undefined;
    }
    payload.url = dirty.url || switchedFamily ? form.url.trim() : existing.url;
    payload.headers = dirty.headers
      ? parseKVLinesExact(form.headersText)
      : switchedFamily
        ? parseKVLinesExact(form.headersText)
        : cloneMap(existing.headers);
  }

  return payload;
}
