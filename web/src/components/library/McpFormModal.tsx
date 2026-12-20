import { X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type LibraryDiscoveredMCP,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { editLibraryScope } from "../../lib/librarySelection";
import { AgentHandChips } from "../LibraryAgentIcons";
import { SelectField } from "../SelectField";
import {
  formatKVLines,
  getMcpTransportOptions,
  parseKVLines,
  type RunLibraryMutation,
} from "./helpers";

export type McpFormTarget =
  | { mode: "new"; prefill?: LibraryDiscoveredMCP }
  | { mode: "edit"; server: LibraryMCPServer };

interface McpFormModalProps {
  target: McpFormTarget | null;
  data: LibraryViewData;
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  onClose: () => void;
  runMutation: RunLibraryMutation;
}

export function McpFormModal({
  target,
  data,
  mcpTargets,
  busy,
  onClose,
  runMutation,
}: McpFormModalProps) {
  const { L } = useI18n();
  const [mcpEditingName, setMcpEditingName] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [mcpURL, setMcpURL] = useState("");
  const [mcpEnvText, setMcpEnvText] = useState("");
  const [mcpHeadersText, setMcpHeadersText] = useState("");
  const [mcpNote, setMcpNote] = useState("");
  const [mcpLocal, setMcpLocal] = useState(false);
  const [mcpScope, setMcpScope] = useState({ agents: [] as string[], allAgents: false });

  useEffect(() => {
    if (!target) return;
    if (target.mode === "edit") {
      const srv = target.server;
      setMcpEditingName(srv.name);
      setMcpName(srv.name);
      setMcpTransport(srv.transport === "http" || srv.transport === "sse" ? srv.transport : "stdio");
      setMcpCommand(srv.command ?? "");
      setMcpArgsText((srv.args ?? []).join("\n"));
      setMcpURL(srv.url ?? "");
      setMcpEnvText(formatKVLines(srv.env));
      setMcpHeadersText(formatKVLines(srv.headers));
      setMcpNote(srv.note ?? "");
      setMcpLocal(Boolean(srv.local));
      setMcpScope(editLibraryScope(srv));
    } else if (target.prefill) {
      const prefill = target.prefill;
      setMcpEditingName(null);
      setMcpName(prefill.name);
      setMcpTransport(prefill.transport === "http" || prefill.transport === "sse" ? prefill.transport : "stdio");
      setMcpCommand(prefill.command ?? "");
      setMcpArgsText((prefill.args ?? []).join("\n"));
      setMcpURL(prefill.url ?? "");
      setMcpEnvText(formatKVLines(prefill.env));
      setMcpHeadersText(formatKVLines(prefill.headers));
      setMcpNote("");
      setMcpLocal(false);
      setMcpScope({ agents: [prefill.agentId], allAgents: false });
    } else {
      setMcpEditingName(null);
      setMcpName("");
      setMcpTransport("stdio");
      setMcpCommand("");
      setMcpArgsText("");
      setMcpURL("");
      setMcpEnvText("");
      setMcpHeadersText("");
      setMcpNote("");
      setMcpLocal(false);
      setMcpScope({ agents: [], allAgents: true });
    }
  }, [target]);

  const mcpFormOpen = Boolean(target);
  const setMcpFormOpen = (open: boolean) => {
    if (!open) onClose();
  };

  const handleSaveMCP = async () => {
    const args = mcpArgsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const srv: LibraryMCPServer = {
      name: mcpName.trim(),
      transport: mcpTransport,
      command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
      args: mcpTransport === "stdio" ? args : undefined,
      env: mcpTransport === "stdio" ? parseKVLines(mcpEnvText) : undefined,
      url: mcpTransport !== "stdio" ? mcpURL.trim() : undefined,
      headers: mcpTransport !== "stdio" ? parseKVLines(mcpHeadersText) : undefined,
      ...mcpScope,
      disabled: data.mcp.find((m) => m.name === mcpEditingName)?.disabled,
      routeMode: data.mcp.find((m) => m.name === mcpEditingName)?.routeMode,
      note: mcpNote.trim() || undefined,
      local: mcpLocal,
    };
    const res = await runMutation(
      () => api.upsertLibraryMCP(srv),
      L(`已保存 MCP「${srv.name}」并同步`, `Saved and synced MCP "${srv.name}"`),
    );
    if (res) onClose();
  };

  return (
    <>
  {/* MCP Add / Edit Modal (Magpie sheet style) */}
  {mcpFormOpen && (
    <div className="lib-modal-scrim" onClick={() => setMcpFormOpen(false)}>
      <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
        <div className="lib-modal-head">
          <span className="lib-modal-title">
            {mcpEditingName ? L(`编辑 MCP · ${mcpEditingName}`, `Edit MCP · ${mcpEditingName}`) : L("添加 MCP 服务器", "Add MCP Server")}
          </span>
          <button type="button" className="lib-icon-btn" onClick={() => setMcpFormOpen(false)}>
            <X size={15} />
          </button>
        </div>
        <div className="lib-modal-body">
          <div className="lib-form-grid">
            <div className="lib-field">
              <label>{L("名称", "Name")}</label>
              <input
                className="lib-input"
                value={mcpName}
                disabled={Boolean(mcpEditingName)}
                onChange={(e) => setMcpName(e.target.value)}
                placeholder={L("例如：chrome-devtools", "e.g. chrome-devtools")}
              />
            </div>
            <div className="lib-field">
              <label>{L("传输方式", "Transport")}</label>
              <SelectField
                variant="field"
                ariaLabel={L("传输方式", "Transport")}
                value={mcpTransport}
                options={getMcpTransportOptions(L)}
                onChange={setMcpTransport}
              />
            </div>

            {mcpTransport === "stdio" ? (
              <>
                <div className="lib-field is-full">
                  <label>{L("命令（command）", "Command")}</label>
                  <input
                    className="lib-input is-mono-input"
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder={L("npx 或 /usr/local/bin/obscura", "npx or /usr/local/bin/obscura")}
                  />
                </div>
                <div className="lib-field">
                  <label>{L("参数（每行一个 arg）", "Arguments (one per line)")}</label>
                  <textarea
                    className="lib-textarea"
                    style={{ minHeight: 84 }}
                    value={mcpArgsText}
                    onChange={(e) => setMcpArgsText(e.target.value)}
                    placeholder={"-y\nchrome-devtools-mcp@latest"}
                  />
                </div>
                <div className="lib-field">
                  <label>{L("环境变量（每行 KEY=VALUE）", "Environment (KEY=VALUE per line)")}</label>
                  <textarea
                    className="lib-textarea"
                    style={{ minHeight: 84 }}
                    value={mcpEnvText}
                    onChange={(e) => setMcpEnvText(e.target.value)}
                    placeholder={"DO_NOT_TRACK=1\nAPI_KEY=${API_KEY}"}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="lib-field is-full">
                  <label>{L("服务器 URL", "Server URL")}</label>
                  <input
                    className="lib-input is-mono-input"
                    value={mcpURL}
                    onChange={(e) => setMcpURL(e.target.value)}
                    placeholder="https://example.com/mcp"
                  />
                </div>
                <div className="lib-field is-full">
                  <label>{L("请求头（每行 KEY=VALUE）", "Headers (KEY=VALUE per line)")}</label>
                  <textarea
                    className="lib-textarea"
                    style={{ minHeight: 72 }}
                    value={mcpHeadersText}
                    onChange={(e) => setMcpHeadersText(e.target.value)}
                    placeholder="Authorization=Bearer ${TOKEN}"
                  />
                </div>
              </>
            )}

            <div className="lib-field is-full">
              <label>{L("备注（可选）", "Note (optional)")}</label>
              <input
                className="lib-input"
                value={mcpNote}
                onChange={(e) => setMcpNote(e.target.value)}
                placeholder={L("说明这个 MCP 用来做什么...", "Describe what this MCP does...")}
              />
            </div>

            <div className="lib-field is-full">
              <label>{L("分发给哪些 Agent", "Assign to agents")}</label>
              <AgentHandChips
                variant="bar"
                targets={mcpTargets}
                selected={mcpScope.agents}
                allAgents={mcpScope.allAgents}
                onChange={(agents, all) => setMcpScope({ agents, allAgents: Boolean(all) })}
              />
            </div>
          </div>
        </div>
        <div className="lib-modal-foot is-split">
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={mcpLocal}
              onChange={(e) => setMcpLocal(e.target.checked)}
            />
            <span>{L("仅本机有效（local）", "Local only")}</span>
          </label>
          <div className="lib-modal-foot-acts">
            <button type="button" className="btn ghost btn-sm" onClick={() => setMcpFormOpen(false)}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={busy || !mcpName.trim()}
              onClick={() => void handleSaveMCP()}
            >
              {L("保存并同步", "Save & sync")}
            </button>
          </div>
        </div>
      </div>
    </div>
  )}
    </>
  );
}
