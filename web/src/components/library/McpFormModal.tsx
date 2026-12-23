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
import { AgentHandChips } from "./LibraryAgentIcons";
import { SelectField } from "../../ui/SelectField";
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

const REDACTED_PLACEHOLDER = "••••";

function hasRedactedToken(s?: string): boolean {
  if (!s) return false;
  return s.includes(REDACTED_PLACEHOLDER) || s.toLowerCase().includes("%e2%80%a2");
}

function sanitizePrefillKV(map?: Record<string, string>): { clean?: Record<string, string>; stripped: boolean } {
  if (!map) return { clean: undefined, stripped: false };
  const clean: Record<string, string> = {};
  let stripped = false;
  for (const [k, v] of Object.entries(map)) {
    if (hasRedactedToken(k) || hasRedactedToken(v)) {
      clean[k] = "";
      stripped = true;
    } else {
      clean[k] = v;
    }
  }
  return { clean, stripped };
}

function buildMcpFormState(target: McpFormTarget): { form: McpFormState; strippedSecrets: boolean } {
  if (target.mode === "edit") {
    const srv = target.server;
    return {
      form: {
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
      },
      strippedSecrets: false,
    };
  }
  if (target.prefill) {
    const prefill = target.prefill;
    let stripped = false;
    let command = prefill.command ?? "";
    if (hasRedactedToken(command)) {
      command = "";
      stripped = true;
    }
    let url = prefill.url ?? "";
    if (hasRedactedToken(url)) {
      url = "";
      stripped = true;
    }
    const args = (prefill.args ?? []).filter((a) => {
      if (hasRedactedToken(a)) {
        stripped = true;
        return false;
      }
      return true;
    });
    const envRes = sanitizePrefillKV(prefill.env);
    const hdrRes = sanitizePrefillKV(prefill.headers);
    if (envRes.stripped || hdrRes.stripped) stripped = true;
    return {
      form: {
        editingName: null,
        name: prefill.name,
        transport: prefill.transport === "http" || prefill.transport === "sse" ? prefill.transport : "stdio",
        command,
        argsText: args.join("\n"),
        url,
        envText: formatKVLines(envRes.clean),
        headersText: formatKVLines(hdrRes.clean),
        note: "",
        local: false,
        scope: { agents: [prefill.agentId], allAgents: false },
      },
      strippedSecrets: stripped,
    };
  }
  return { form: { ...EMPTY_FORM, scope: { agents: [], allAgents: true } }, strippedSecrets: false };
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
    transport: form.transport,
    command: form.transport === "stdio" ? form.command.trim() : undefined,
    args: form.transport === "stdio" ? args : undefined,
    env: form.transport === "stdio" ? parseKVLines(form.envText) : undefined,
    url: form.transport !== "stdio" ? form.url.trim() : undefined,
    headers: form.transport !== "stdio" ? parseKVLines(form.headersText) : undefined,
    ...form.scope,
    disabled: existing?.disabled,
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
  const [prefillRedacted, setPrefillRedacted] = useState(false);
  const [loadedServer, setLoadedServer] = useState<LibraryMCPServer | undefined>(undefined);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    const initial = buildMcpFormState(target);
    setForm(initial.form);
    setPrefillRedacted(initial.strippedSecrets);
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
        setForm(buildMcpFormState({ mode: "edit", server: full }).form);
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
          {prefillRedacted && (
            <div className="lib-banner is-warn" role="status" style={{ marginBottom: 12 }}>
              <span>
                {L(
                  "已清空发现配置中的脱敏占位符，请重新填写敏感凭据或参数后再保存。",
                  "Masked placeholder values from the discovered config were cleared. Please re-enter sensitive credentials or arguments before saving.",
                )}
              </span>
            </div>
          )}
          {loadingDetail ? (
            <div className="lib-banner" role="status" style={{ marginBottom: 12 }}>
              <span>{L("正在加载 MCP 完整配置…", "Loading full MCP configuration…")}</span>
            </div>
          ) : (
            <McpFormFields form={form} mcpTargets={mcpTargets} patchForm={patchForm} />
          )}
        </div>
        <div className="lib-modal-foot is-split">
          <label className="lib-check-label">
            <input
              type="checkbox"
              checked={form.local}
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
