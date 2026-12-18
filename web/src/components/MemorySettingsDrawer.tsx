import {
  AlertTriangle,
  Brain,
  Check,
  Copy,
  RefreshCw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type MemoryAccessRequest,
  type MemoryRevocation,
  type MemoryStatus,
  type Project,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import {
  buildMemoryMCPJson,
  findMemoryProject,
  isAgentRevoked,
  isProjectRevoked,
  normalizeMemoryProjectKey,
  parseNonNegativeInt,
  revocationKey,
} from "./memoryViewUtils";
import "./MemorySettingsDrawer.css";

interface MemorySettingsDrawerProps {
  open: boolean;
  status: MemoryStatus | null;
  statusLoading: boolean;
  statusErr: string | null;
  agents: Agent[];
  projects: Project[];
  onClose: () => void;
  onStatusChange: (status: MemoryStatus) => void;
  onRefreshStatus: () => Promise<MemoryStatus>;
  onRetryStatus: () => void;
}

interface ConfigDraft {
  enabled: boolean;
  providerBindingID: string;
  model: string;
  hourlyTokens: string;
  dailyTokens: string;
}

const EMPTY_CONFIG = {
  enabled: false,
  providerBindingID: "",
  model: "",
  hourlyTokens: 0,
  dailyTokens: 0,
};

function toConfigDraft(config: typeof EMPTY_CONFIG): ConfigDraft {
  return {
    enabled: Boolean(config.enabled),
    providerBindingID: config.providerBindingID || "",
    model: config.model || "",
    hourlyTokens: String(config.hourlyTokens ?? 0),
    dailyTokens: String(config.dailyTokens ?? 0),
  };
}

function agentName(agent?: Agent): string {
  return agent?.displayName || agent?.name || "未知成员";
}

export function MemorySettingsDrawer({
  open,
  status,
  statusLoading,
  statusErr,
  agents,
  projects,
  onClose,
  onStatusChange,
  onRefreshStatus,
  onRetryStatus,
}: MemorySettingsDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [draft, setDraft] = useState<ConfigDraft>(() =>
    toConfigDraft(status?.config ?? EMPTY_CONFIG),
  );
  const [savingConfig, setSavingConfig] = useState(false);
  const [configErr, setConfigErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [accessBusy, setAccessBusy] = useState("");
  const [accessErr, setAccessErr] = useState<string | null>(null);
  const [accessNotice, setAccessNotice] = useState("");
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [copyErr, setCopyErr] = useState<string | null>(null);

  const agentMap = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const selectedProject = selectedProjectId
    ? findMemoryProject(projects, selectedProjectId) ?? null
    : null;
  const selectedAgent = selectedAgentId ? agentMap.get(selectedAgentId) ?? null : null;
  const selectedProvider = status
    ? (status.providers ?? []).find(
        (provider) => provider.bindingID === draft.providerBindingID,
      ) ?? null
    : null;
  const selectedProjectRevoked = status
    ? isProjectRevoked(status.revocations, selectedProjectId)
    : false;
  const selectedAgentRevoked = status ? isAgentRevoked(status.revocations, selectedAgentId) : false;

  useEffect(() => {
    if (!open || !status) return;
    setDraft(toConfigDraft(status.config));
    setConfigErr(null);
  }, [
    open,
    status?.config.enabled,
    status?.config.providerBindingID,
    status?.config.model,
    status?.config.hourlyTokens,
    status?.config.dailyTokens,
  ]);

  useEffect(() => {
    if (!open) setSaved(false);
  }, [open]);

  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 1800);
    return () => window.clearTimeout(timer);
  }, [saved]);

  useEffect(() => {
    if (selectedProjectId && !findMemoryProject(projects, selectedProjectId)) {
      setSelectedProjectId("");
    }
  }, [projects, selectedProjectId]);

  useEffect(() => {
    if (selectedAgentId && !agents.some((agent) => agent.id === selectedAgentId)) {
      setSelectedAgentId("");
    }
  }, [agents, selectedAgentId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusTimer = window.setTimeout(() => closeBtnRef.current?.focus(), 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const root = panelRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, [open, onClose]);

  const patchDraft = useCallback((patch: Partial<ConfigDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setSaved(false);
    setConfigErr(null);
  }, []);

  const handleSaveConfig = async () => {
    if (!status) return;
    const hourlyTokens = parseNonNegativeInt(draft.hourlyTokens);
    const dailyTokens = parseNonNegativeInt(draft.dailyTokens);
    if (hourlyTokens === null || dailyTokens === null) {
      setConfigErr("预算必须填写非负整数（0 表示不设上限）");
      return;
    }
    const model = draft.model.trim();
    if (draft.enabled && !draft.providerBindingID) {
      setConfigErr("启用自动摘要前请选择共享账号池服务商");
      return;
    }
    if (draft.enabled && !model) {
      setConfigErr("启用自动摘要前请选择或填写摘要模型");
      return;
    }
    setSavingConfig(true);
    setConfigErr(null);
    try {
      const next = await api.updateMemoryConfig({
        enabled: draft.enabled,
        providerBindingID: draft.providerBindingID,
        model,
        hourlyTokens,
        dailyTokens,
      });
      onStatusChange(next);
      setSaved(true);
    } catch (e) {
      setConfigErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAccess = async (body: MemoryAccessRequest, okText: string) => {
    const busyKey = body.projectId
      ? `project:${body.projectId}:${body.agentId}`
      : `agent:${body.agentId}`;
    setAccessBusy(busyKey);
    setAccessErr(null);
    setAccessNotice("");
    try {
      await api.setMemoryAccess(body);
      try {
        await onRefreshStatus();
      } catch (refreshErr) {
        const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
        setAccessErr(`访问权限已更新，但刷新状态失败：${msg}`);
        return;
      }
      setAccessNotice(okText);
    } catch (e) {
      setAccessErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAccessBusy("");
    }
  };

  const handleToggleProjectAccess = async () => {
    if (!selectedProjectId || !status) return;
    const revoked = !selectedProjectRevoked;
    await handleAccess(
      { projectId: selectedProjectId, agentId: "", revoked },
      revoked ? "已撤销该项目访问" : "已恢复该项目访问",
    );
  };

  const handleToggleAgentAccess = async () => {
    if (!selectedAgentId || !status) return;
    const revoked = !selectedAgentRevoked;
    await handleAccess(
      { projectId: "", agentId: selectedAgentId, revoked },
      revoked ? "已撤销该成员访问" : "已恢复该成员访问",
    );
  };

  const handleRestoreRevocation = async (revocation: MemoryRevocation) => {
    if (!status) return;
    await handleAccess(
      {
        projectId: revocation.projectId,
        agentId: revocation.agentId,
        revoked: false,
      },
      "已恢复访问权限",
    );
  };

  const handleCopyMcpJson = async () => {
    if (!status) return;
    setCopyErr(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("当前环境不支持剪贴板");
      }
      await navigator.clipboard.writeText(buildMemoryMCPJson(status.mcp));
      setCopiedMcp(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedMcp(false), 1800);
    } catch (e) {
      setCopiedMcp(false);
      setCopyErr(e instanceof Error ? e.message : String(e));
    }
  };

  if (!open) return null;

  const isDirty = status
    ? draft.enabled !== status.config.enabled ||
      draft.providerBindingID !== status.config.providerBindingID ||
      draft.model !== status.config.model ||
      draft.hourlyTokens !== String(status.config.hourlyTokens) ||
      draft.dailyTokens !== String(status.config.dailyTokens)
    : false;
  const mcpJson = status ? buildMemoryMCPJson(status.mcp) : "";
  const providers = status?.providers ?? [];
  const revocations = status?.revocations ?? [];

  const renderRevocationLabel = (revocation: MemoryRevocation) => {
    const project = revocation.projectId
      ? findMemoryProject(projects, revocation.projectId)
      : undefined;
    const agent = revocation.agentId ? agentMap.get(revocation.agentId) : undefined;
    const parts: string[] = [];
    if (revocation.projectId) parts.push(`项目 ${project?.name || revocation.projectId}`);
    if (revocation.agentId) parts.push(`成员 ${agentName(agent)}`);
    return parts.length > 0 ? parts.join(" · ") : "全局撤权";
  };

  return (
    <div className="mem-drawer-layer">
      <div className="mem-drawer-scrim" onMouseDown={onClose} />
      <aside
        ref={panelRef}
        id="memory-settings-drawer"
        className="mem-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mem-drawer-title"
        tabIndex={-1}
      >
        <div className="mem-drawer-head">
          <div className="mem-drawer-head-left">
            <span className="mem-drawer-ico">
              <Brain size={15} />
            </span>
            <div className="mem-drawer-head-txt">
              <span id="mem-drawer-title" className="mem-drawer-title">
                长期记忆设置
              </span>
              <span className="mem-drawer-sub">独立 memory.db · 默认不自动摘要</span>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="icon-btn"
            aria-label="关闭长期记忆设置"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="mem-drawer-body thin-scroll">
          {statusErr && (
            <div className="mem-banner is-err" role="alert">
              <span>读取状态失败：{statusErr}</span>
              <button type="button" className="mem-btn is-ghost" onClick={onRetryStatus}>
                重试
              </button>
            </div>
          )}

          {!status ? (
            <div className="mem-drawer-state">
              {statusLoading ? (
                <>
                  <RefreshCw size={16} className="is-spinning" />
                  <span>正在读取长期记忆状态…</span>
                </>
              ) : (
                <>
                  <span>暂未读取到长期记忆状态</span>
                  <button type="button" className="mem-btn" onClick={onRetryStatus}>
                    重新读取
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <section className="mem-drawer-sec" aria-label="自动摘要设置">
                <div className="mem-drawer-sec-head">
                  <span>自动做梦与摘要</span>
                  <span>{status.config.enabled ? "已开启" : "默认关闭"}</span>
                </div>
                <div className="mem-group">
                  <div className="mem-drawer-row">
                    <div className="mem-drawer-row-copy">
                      <span className="mem-drawer-row-title">启用自动摘要</span>
                      <span className="mem-drawer-row-hint">
                        {draft.enabled
                          ? "已开启，非私聊内容会送往所选服务商"
                          : "关闭时不会自动摘要聊天内容"}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={draft.enabled}
                      aria-label={draft.enabled ? "关闭自动摘要" : "启用自动摘要"}
                      className={`mem-switch${draft.enabled ? " is-on" : ""}`}
                      disabled={savingConfig}
                      onClick={() => patchDraft({ enabled: !draft.enabled })}
                    />
                  </div>

                  <div className="mem-drawer-div" />

                  <div className="mem-warn-row">
                    <AlertTriangle size={14} className="mem-warn-ico" />
                    <span>
                      启用后自动摘要会将非私聊内容送往所选服务商；私聊内容不会发送。
                    </span>
                  </div>

                  <div className="mem-drawer-div" />

                  <div className="mem-drawer-field">
                    <label htmlFor="mem-provider-select">共享账号池服务商</label>
                    {providers.length === 0 ? (
                      <div className="mem-drawer-empty">
                        共享账号池暂无可用服务商，请先在「设置 → 账号 → API 服务商」添加密钥。
                      </div>
                    ) : (
                      <>
                        <select
                          id="mem-provider-select"
                          className="mem-input mem-select-full"
                          value={draft.providerBindingID}
                          disabled={savingConfig}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            const nextProvider = providers.find(
                              (provider) => provider.bindingID === nextId,
                            );
                            const currentModel = draft.model.trim();
                            const prevModels = selectedProvider?.models ?? [];
                            const shouldReplaceModel =
                              currentModel.length === 0 || prevModels.includes(currentModel);
                            patchDraft({
                              providerBindingID: nextId,
                              model: shouldReplaceModel
                                ? nextProvider?.models[0] ?? ""
                                : draft.model,
                            });
                          }}
                        >
                          <option value="">选择服务商…</option>
                          {draft.providerBindingID &&
                            !providers.some(
                              (provider) => provider.bindingID === draft.providerBindingID,
                            ) && (
                              <option value={draft.providerBindingID}>
                                {draft.providerBindingID}（当前绑定不在共享账号池）
                              </option>
                            )}
                          {providers.map((provider) => (
                            <option key={provider.bindingID} value={provider.bindingID}>
                              {provider.label}（{provider.bindingID}）
                            </option>
                          ))}
                        </select>
                        <div className="mem-field-hint">
                          密钥由共享账号池托管，仅以脱敏形式使用，不会在此展示明文 Key。
                        </div>
                        {selectedProvider && selectedProvider.models.length > 0 && (
                          <div className="mem-model-hint">
                            可选模型：{selectedProvider.models.join(" · ")}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="mem-drawer-div" />

                  <div className="mem-drawer-field">
                    <label htmlFor="mem-model-input">摘要模型</label>
                    <input
                      id="mem-model-input"
                      className="mem-input mem-input-mono"
                      list="mem-model-options"
                      value={draft.model}
                      disabled={savingConfig}
                      placeholder="选择或输入自定义模型名"
                      onChange={(e) => patchDraft({ model: e.target.value })}
                    />
                    <datalist id="mem-model-options">
                      {(selectedProvider?.models ?? []).map((model) => (
                        <option key={model} value={model} />
                      ))}
                    </datalist>
                    <div className="mem-field-hint">可从列表选择，也可手动输入自填模型。</div>
                  </div>

                  <div className="mem-drawer-div" />

                  <div className="mem-budget-grid">
                    <div className="mem-drawer-field">
                      <label htmlFor="mem-hourly-input">每小时预算（tokens）</label>
                      <input
                        id="mem-hourly-input"
                        className="mem-input mem-input-num"
                        type="number"
                        min={0}
                        step={1000}
                        inputMode="numeric"
                        value={draft.hourlyTokens}
                        disabled={savingConfig}
                        onChange={(e) => patchDraft({ hourlyTokens: e.target.value })}
                      />
                    </div>
                    <div className="mem-drawer-field">
                      <label htmlFor="mem-daily-input">每日预算（tokens）</label>
                      <input
                        id="mem-daily-input"
                        className="mem-input mem-input-num"
                        type="number"
                        min={0}
                        step={1000}
                        inputMode="numeric"
                        value={draft.dailyTokens}
                        disabled={savingConfig}
                        onChange={(e) => patchDraft({ dailyTokens: e.target.value })}
                      />
                    </div>
                  </div>

                  {configErr && (
                    <div className="mem-drawer-msg" role="alert">
                      <div className="mem-inline-err">{configErr}</div>
                    </div>
                  )}

                  <div className="mem-drawer-div" />

                  <div className="mem-drawer-save-row">
                    <span className="mem-saved-note">
                      {saved ? "已保存" : isDirty ? "有未保存修改" : ""}
                    </span>
                    <button
                      type="button"
                      className="mem-btn is-primary"
                      disabled={savingConfig || !isDirty}
                      onClick={() => void handleSaveConfig()}
                    >
                      {savingConfig ? "保存中…" : "保存设置"}
                    </button>
                  </div>
                </div>
              </section>

              <section className="mem-drawer-sec" aria-label="访问撤权">
                <div className="mem-drawer-sec-head">
                  <span>访问撤权</span>
                  <span>{revocations.length} 项生效</span>
                </div>
                <div className="mem-group">
                  <div className="mem-drawer-field mem-access-block">
                    <label htmlFor="mem-project-select">按项目撤权</label>
                    <div className="mem-access-row">
                      <select
                        id="mem-project-select"
                        className="mem-input mem-select-grow"
                        value={selectedProjectId}
                        disabled={Boolean(accessBusy)}
                        onChange={(e) => {
                          setSelectedProjectId(e.target.value);
                          setAccessErr(null);
                          setAccessNotice("");
                        }}
                      >
                        <option value="">选择项目…</option>
                        {projects.map((project) => (
                          <option
                            key={project.id}
                            value={normalizeMemoryProjectKey(project.path)}
                          >
                            {project.name} · {project.path}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className={`mem-btn${selectedProjectRevoked ? "" : " is-danger"}`}
                        disabled={!selectedProjectId || Boolean(accessBusy)}
                        onClick={() => void handleToggleProjectAccess()}
                      >
                        {selectedProjectRevoked ? "恢复该项目" : "撤销该项目"}
                      </button>
                    </div>
                    {projects.length === 0 && (
                      <div className="mem-drawer-empty">暂无项目可选。</div>
                    )}
                    {selectedProjectId && (
                      <div className="mem-field-hint mem-mono">
                        项目路径：{selectedProject ? selectedProject.path : selectedProjectId}
                      </div>
                    )}
                  </div>

                  <div className="mem-drawer-div" />

                  <div className="mem-drawer-field mem-access-block">
                    <span className="mem-field-label">按成员撤权</span>
                    {agents.length === 0 ? (
                      <div className="mem-drawer-empty">暂无成员可选。</div>
                    ) : (
                      <>
                        <div
                          className="mem-avatar-grid"
                          role="group"
                          aria-label="选择要撤权的成员"
                        >
                          {agents.map((agent) => {
                            const selected = selectedAgentId === agent.id;
                            const revoked = isAgentRevoked(status.revocations, agent.id);
                            return (
                              <button
                                key={agent.id}
                                type="button"
                                className={`mem-avatar-btn${selected ? " is-selected" : ""}${
                                  revoked ? " is-revoked" : ""
                                }`}
                                aria-pressed={selected}
                                aria-label={`${agentName(agent)}${revoked ? "（已撤权）" : ""}`}
                                title={`${agentName(agent)} · ${agent.id}${revoked ? " · 已撤权" : ""}`}
                                disabled={Boolean(accessBusy)}
                                onClick={() => {
                                  setSelectedAgentId(selected ? "" : agent.id);
                                  setAccessErr(null);
                                  setAccessNotice("");
                                }}
                              >
                                <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                                {selected && (
                                  <span className="mem-avatar-check">
                                    <Check size={10} />
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                        {selectedAgent && (
                          <div className="mem-selected-agent">
                            <AgentAvatar agent={selectedAgent} size={AVATAR_SIZE.compact} />
                            <div className="mem-selected-agent-txt">
                              <span>{agentName(selectedAgent)}</span>
                              <span className="mem-mono">成员 ID：{selectedAgent.id}</span>
                            </div>
                            <button
                              type="button"
                              className={`mem-btn${selectedAgentRevoked ? "" : " is-danger"}`}
                              disabled={Boolean(accessBusy)}
                              onClick={() => void handleToggleAgentAccess()}
                            >
                              {selectedAgentRevoked ? "恢复该成员" : "撤销该成员"}
                            </button>
                          </div>
                        )}
                        {selectedAgentId && !selectedAgent && (
                          <div className="mem-field-hint mem-mono">成员 ID：{selectedAgentId}</div>
                        )}
                      </>
                    )}
                  </div>

                  {accessErr && (
                    <>
                      <div className="mem-drawer-div" />
                      <div className="mem-drawer-msg" role="alert">
                        <div className="mem-inline-err">{accessErr}</div>
                      </div>
                    </>
                  )}

                  {accessNotice && !accessErr && (
                    <>
                      <div className="mem-drawer-div" />
                      <div className="mem-drawer-msg mem-access-ok" role="status">
                        {accessNotice}
                      </div>
                    </>
                  )}

                  <div className="mem-drawer-div" />

                  <div className="mem-drawer-field">
                    <span className="mem-field-label">已撤权名单</span>
                    {revocations.length === 0 ? (
                      <div className="mem-drawer-empty">暂无撤权项目或成员。</div>
                    ) : (
                      <div className="mem-revoke-list">
                        {revocations.map((revocation) => {
                          const agent = revocation.agentId
                            ? agentMap.get(revocation.agentId)
                            : undefined;
                          return (
                            <div key={revocationKey(revocation)} className="mem-revoke-row">
                              <div className="mem-revoke-who">
                                {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.chip} />}
                                <div className="mem-revoke-txt">
                                  <span>{renderRevocationLabel(revocation)}</span>
                                  <span className="mem-mono">
                                    {revocation.projectId
                                      ? `projectId=${revocation.projectId}`
                                      : ""}
                                    {revocation.projectId && revocation.agentId ? " · " : ""}
                                    {revocation.agentId
                                      ? `agentId=${revocation.agentId}`
                                      : ""}
                                  </span>
                                </div>
                              </div>
                              <button
                                type="button"
                                className="mem-btn"
                                disabled={Boolean(accessBusy)}
                                onClick={() => void handleRestoreRevocation(revocation)}
                              >
                                {accessBusy ===
                                (revocation.projectId
                                  ? `project:${revocation.projectId}:${revocation.agentId}`
                                  : `agent:${revocation.agentId}`)
                                  ? "恢复中…"
                                  : "恢复"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </section>

              <section className="mem-drawer-sec" aria-label="外部 CLI 共用 MCP">
                <div className="mem-drawer-sec-head">
                  <span>外部 CLI 共用 MCP</span>
                  <span>{status.installed ? "已安装" : "未安装"}</span>
                </div>
                <div className="mem-group">
                  <div className="mem-drawer-field">
                    <span className="mem-field-label">复制到外部 CLI 的 mcpServers 配置</span>
                    <pre className="mem-mcp-pre">{mcpJson}</pre>
                    <div className="mem-mcp-actions">
                      <button
                        type="button"
                        className="mem-btn is-primary"
                        onClick={() => void handleCopyMcpJson()}
                      >
                        {copiedMcp ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedMcp ? "已复制 MCP JSON" : "复制 MCP JSON"}</span>
                      </button>
                    </div>
                    <div className="mem-field-hint mem-mono">
                      clowder-memory · {status.mcp.command} {status.mcp.args.join(" ")}
                    </div>
                    {copyErr && (
                      <div className="mem-inline-err" role="alert">
                        {copyErr}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
