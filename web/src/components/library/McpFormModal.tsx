import { X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { editLibraryScope } from "../../lib/librarySelection";
import { AgentHandChips } from "./LibraryAgentIcons";
import { SelectField } from "../../ui/SelectField";
import {
  formatKVLines,
  getMcpTransportOptions,
  parseKVLines,
  type RunLibraryMutation,
} from "./helpers";

export type McpFormTarget =
  | { mode: "new" }
  | { mode: "edit"; server: LibraryMCPServer };

interface McpFormModalProps {
  target: McpFormTarget | null;
  data: LibraryViewData;
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  onClose: () => void;
  runMutation: RunLibraryMutation;
}

interface McpFormState {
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

const EMPTY_FORM: McpFormState = {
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

function buildMcpFormState(target: McpFormTarget): McpFormState {
  if (target.mode === "edit") {
    const srv = target.server;
    return {
      editingName: srv.name,
      name: srv.name,
      transport: srv.transport === "http" || srv.transport === "sse" ? srv.transport : "stdio",
      command: srv.command ?? "",
      argsText: (srv.args ?? []).join("\n"),
      url: srv.url ?? "",
      envText: formatKVLines(srv.env),
      headersText: formatKVLines(srv.headers),
      note: srv.note ?? "",
      local: Boolean(srv.local),
      scope: editLibraryScope(srv),
    };
  }
  return { ...EMPTY_FORM, scope: { agents: [], allAgents: true } };
}

interface McpTransportFieldsProps {
  form: McpFormState;
  patchForm: (patch: Partial<McpFormState>) => void;
}

function McpTransportFields({ form, patchForm }: McpTransportFieldsProps) {
  const { L } = useI18n();
  if (form.transport === "stdio") {
    return (
      <>
        <div className="lib-field is-full">
          <label>{L("命令（command）", "Command")}</label>
          <input
            className="lib-input is-mono-input"
            value={form.command}
            onChange={(e) => patchForm({ command: e.target.value })}
            placeholder={L("npx 或 /usr/local/bin/obscura", "npx or /usr/local/bin/obscura")}
          />
        </div>
        <div className="lib-field">
          <label>{L("参数（每行一个 arg）", "Arguments (one per line)")}</label>
          <textarea
            className="lib-textarea"
            style={{ minHeight: 84 }}
            value={form.argsText}
            onChange={(e) => patchForm({ argsText: e.target.value })}
            placeholder={"-y\nchrome-devtools-mcp@latest"}
          />
        </div>
        <div className="lib-field">
          <label>{L("环境变量（每行 KEY=VALUE）", "Environment (KEY=VALUE per line)")}</label>
          <textarea
            className="lib-textarea"
            style={{ minHeight: 84 }}
            value={form.envText}
            onChange={(e) => patchForm({ envText: e.target.value })}
            placeholder={"DO_NOT_TRACK=1\nAPI_KEY=${API_KEY}"}
          />
        </div>
      </>
    );
  }
  return (
    <>
      <div className="lib-field is-full">
        <label>{L("服务器 URL", "Server URL")}</label>
        <input
          className="lib-input is-mono-input"
          value={form.url}
          onChange={(e) => patchForm({ url: e.target.value })}
          placeholder="https://example.com/mcp"
        />
      </div>
      <div className="lib-field is-full">
        <label>{L("请求头（每行 KEY=VALUE）", "Headers (KEY=VALUE per line)")}</label>
        <textarea
          className="lib-textarea"
          style={{ minHeight: 72 }}
          value={form.headersText}
          onChange={(e) => patchForm({ headersText: e.target.value })}
          placeholder="Authorization=Bearer ${TOKEN}"
        />
      </div>
    </>
  );
}

function buildMcpServerPayload(
  form: McpFormState,
  existing?: LibraryMCPServer,
): LibraryMCPServer {
  const args = form.argsText
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    name: form.name.trim(),
    pluginId: existing?.pluginId,
    transport: form.transport,
    command: form.transport === "stdio" ? form.command.trim() : undefined,
    args: form.transport === "stdio" ? args : undefined,
    env: form.transport === "stdio" ? parseKVLines(form.envText) : undefined,
    url: form.transport !== "stdio" ? form.url.trim() : undefined,
    headers: form.transport !== "stdio" ? parseKVLines(form.headersText) : undefined,
    ...form.scope,
    startupTimeout: existing?.startupTimeout,
    callTimeout: existing?.callTimeout,
    disabled: existing?.disabled,
    pausedAgents: existing?.pausedAgents,
    routeMode: existing?.routeMode,
    note: form.note.trim() || undefined,
    local: form.local,
  };
}

function McpFormFields({
  form,
  mcpTargets,
  patchForm,
}: {
  form: McpFormState;
  mcpTargets: LibraryTargetInfo[];
  patchForm: (patch: Partial<McpFormState>) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="lib-form-grid">
      <div className="lib-field">
        <label>{L("名称", "Name")}</label>
        <input
          className="lib-input"
          value={form.name}
          disabled={Boolean(form.editingName)}
          onChange={(e) => patchForm({ name: e.target.value })}
          placeholder={L("例如：chrome-devtools", "e.g. chrome-devtools")}
        />
      </div>
      <div className="lib-field">
        <label>{L("传输方式", "Transport")}</label>
        <SelectField
          variant="field"
          ariaLabel={L("传输方式", "Transport")}
          value={form.transport}
          options={getMcpTransportOptions(L)}
          onChange={(transport) => patchForm({ transport })}
        />
      </div>

      <McpTransportFields form={form} patchForm={patchForm} />

      <div className="lib-field is-full">
        <label>{L("备注（可选）", "Note (optional)")}</label>
        <input
          className="lib-input"
          value={form.note}
          onChange={(e) => patchForm({ note: e.target.value })}
          placeholder={L("说明这个 MCP 用来做什么...", "Describe what this MCP does...")}
        />
      </div>

      <div className="lib-field is-full">
        <label>{L("分发给哪些 Agent", "Assign to agents")}</label>
        <AgentHandChips
          variant="bar"
          targets={mcpTargets}
          selected={form.scope.agents}
          allAgents={form.scope.allAgents}
          onChange={(agents, all) => patchForm({ scope: { agents, allAgents: Boolean(all) } })}
        />
      </div>
    </div>
  );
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
  const [form, setForm] = useState<McpFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  const [loadedServer, setLoadedServer] = useState<LibraryMCPServer | undefined>(undefined);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setForm(buildMcpFormState(target));
    setFormError("");
    setDetailLoadFailed(false);
    setLoadedServer(undefined);

    if (target.mode !== "edit") {
      setLoadingDetail(false);
      return;
    }

    setLoadingDetail(true);
    api
      .getLibraryMCP(target.server.name)
      .then((full) => {
        if (cancelled) return;
        setLoadedServer(full);
        setForm(buildMcpFormState({ mode: "edit", server: full }));
        setLoadingDetail(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadingDetail(false);
        setDetailLoadFailed(true);
        const detail = err instanceof Error ? err.message : String(err);
        setFormError(
          L(
            `无法读取 MCP 完整配置：${detail}`,
            `Failed to load full MCP configuration: ${detail}`,
          ),
        );
      });

    return () => {
      cancelled = true;
    };
  }, [target, L]);

  if (!target) return null;

  const patchForm = (patch: Partial<McpFormState>) => {
    if (!detailLoadFailed) setFormError("");
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSaveMCP = async () => {
    if (loadingDetail || detailLoadFailed) return;
    setFormError("");
    const existing = loadedServer ?? data.mcp.find((m) => m.name === form.editingName);
    const srv = buildMcpServerPayload(form, existing);
    const res = await runMutation(
      () => api.upsertLibraryMCP(srv),
      L(`已保存 MCP「${srv.name}」并同步`, `Saved and synced MCP "${srv.name}"`),
      { onError: setFormError },
    );
    if (res) onClose();
  };

  return (
    <div className="lib-modal-scrim" onClick={onClose}>
      <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
        <div className="lib-modal-head">
          <span className="lib-modal-title">
            {form.editingName
              ? L(`编辑 MCP · ${form.editingName}`, `Edit MCP · ${form.editingName}`)
              : L("添加 MCP 服务器", "Add MCP Server")}
          </span>
          <button type="button" className="lib-icon-btn" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="lib-modal-body">
          {formError && (
            <div className="lib-banner is-err" role="alert" style={{ marginBottom: 12 }}>
              <span>{formError}</span>
            </div>
          )}
          {loadingDetail ? (
            <div className="lib-banner" role="status" style={{ marginBottom: 12 }}>
              <span>{L("正在加载 MCP 完整配置…", "Loading full MCP configuration…")}</span>
            </div>
          ) : detailLoadFailed ? null : (
            <McpFormFields form={form} mcpTargets={mcpTargets} patchForm={patchForm} />
          )}
        </div>
        <div className="lib-modal-foot is-split">
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={form.local}
              disabled={busy || loadingDetail || detailLoadFailed}
              onChange={(e) => patchForm({ local: e.target.checked })}
            />
            <span>{L("仅本机有效（local）", "Local only")}</span>
          </label>
          <div className="lib-modal-foot-acts">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={busy || loadingDetail || detailLoadFailed || !form.name.trim()}
              onClick={() => void handleSaveMCP()}
            >
              {L("保存并同步", "Save & sync")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
