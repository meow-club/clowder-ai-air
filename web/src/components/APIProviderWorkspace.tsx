import { Check, Plus, RefreshCw, SlidersHorizontal, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type APIProviderKeyView,
  type APIProviderPreset,
  type APIProviderTarget,
  type APIProviderView,
  type AccountsSnapshot,
  type Agent,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import { ProviderGlyph } from "./ProviderGlyph";
import { SelectField, type SelectOption } from "./SelectField";

const API_PROTOCOL_OPTIONS: SelectOption<string>[] = [
  { value: "openai-completions", label: "OpenAI 兼容" },
  { value: "anthropic-messages", label: "Anthropic 兼容" },
];

function formatProtocolLabel(protocol: string): string {
  return protocol === "anthropic-messages" ? "Anthropic 兼容" : "OpenAI 兼容";
}

function keyDotClass(k: APIProviderKeyView): string {
  if (k.probe?.invalid) return "is-danger";
  if (k.active) return "is-green";
  return "is-muted";
}

interface APIProviderWorkspaceProps {
  provider: APIProviderView;
  targets: APIProviderTarget[];
  agents: Agent[];
  notice: string;
  errMsg: string;
  onClearNotice: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
  onSnapshot: (snap: AccountsSnapshot) => void;
  onOpenAddKey: (provider: APIProviderView) => void;
  onProviderDeleted: (snap: AccountsSnapshot) => void;
  onAccountsChanged?: () => void;
}

export function APIProviderWorkspace({
  provider,
  targets,
  agents,
  notice,
  errMsg,
  onClearNotice,
  onNotice,
  onError,
  onSnapshot,
  onOpenAddKey,
  onProviderDeleted,
  onAccountsChanged,
}: APIProviderWorkspaceProps) {
  const [expandedKeyId, setExpandedKeyId] = useState("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [rotateKeyDraft, setRotateKeyDraft] = useState("");
  const [baseUrlDraft, setBaseUrlDraft] = useState(provider.baseUrl);
  const [modelsDraft, setModelsDraft] = useState((provider.models ?? []).join(", "));
  const [busySyncTarget, setBusySyncTarget] = useState("");
  const [busyProbeKeyId, setBusyProbeKeyId] = useState("");
  const [busyActiveKeyId, setBusyActiveKeyId] = useState("");
  const [confirmRemoveKeyId, setConfirmRemoveKeyId] = useState("");
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState(false);

  useEffect(() => {
    setExpandedKeyId("");
    setConfirmRemoveKeyId("");
    setConfirmRemoveProvider(false);
    setBaseUrlDraft(provider.baseUrl);
    setModelsDraft((provider.models ?? []).join(", "));
  }, [provider.id, provider.baseUrl, provider.models]);

  const expandedKey = useMemo(
    () => provider.keys.find((k) => k.id === expandedKeyId) ?? null,
    [provider.keys, expandedKeyId],
  );

  useEffect(() => {
    if (!expandedKey) {
      setAliasDraft("");
      setRotateKeyDraft("");
      return;
    }
    setAliasDraft(expandedKey.alias);
    setRotateKeyDraft("");
    setConfirmRemoveKeyId("");
  }, [expandedKey?.id, expandedKey?.alias]);

  const boundAgentsByBindingId = useMemo(() => {
    const m = new Map<string, Agent[]>();
    for (const ag of agents) {
      const bid = (ag.accountId ?? "").trim();
      if (!ag.available || !bid) continue;
      const list = m.get(bid);
      if (list) list.push(ag);
      else m.set(bid, [ag]);
    }
    return m;
  }, [agents]);

  const handleToggleTarget = async (target: APIProviderTarget) => {
    if (busySyncTarget) return;
    setBusySyncTarget(target.id);
    onClearNotice();
    const nextTargets: Record<string, boolean> = { ...(provider.targets ?? {}) };
    const nextOn = !Boolean(nextTargets[target.id]);
    nextTargets[target.id] = nextOn;
    try {
      const res = await api.updateAPIProvider(provider.id, { targets: nextTargets });
      onSnapshot(res.snapshot);
      onNotice(
        nextOn
          ? `已将「${provider.name}」同步写入 ${target.label}`
          : `已从 ${target.label} 取消同步「${provider.name}」`,
      );
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusySyncTarget("");
    }
  };

  const handleSetActiveKey = async (k: APIProviderKeyView) => {
    if (busyActiveKeyId) return;
    setBusyActiveKeyId(k.id);
    onClearNotice();
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { active: true });
      onSnapshot(res.snapshot);
      onNotice(`「${provider.name}」已切换默认 Key 为「${k.alias}」`);
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyActiveKeyId("");
    }
  };

  const handleProbeKey = async (k: APIProviderKeyView) => {
    if (busyProbeKeyId) return;
    setBusyProbeKeyId(k.id);
    onClearNotice();
    try {
      const res = await api.probeAPIProviderKey(provider.id, k.id);
      onSnapshot(res.snapshot);
      const updated = res.provider.keys.find((x) => x.id === k.id);
      if (updated?.probe?.error) {
        onError(updated.probe.error);
      } else {
        const summary = updated?.probe?.balance || updated?.probe?.status || "连通正常";
        onNotice(`「${k.alias}」检测完成 · ${summary}`);
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProbeKeyId("");
    }
  };

  const handleCommitAlias = async (k: APIProviderKeyView) => {
    const next = aliasDraft.trim();
    if (!next || next === k.alias) {
      setAliasDraft(k.alias);
      return;
    }
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { alias: next });
      onSnapshot(res.snapshot);
      onNotice(`备注已更新为「${next}」`);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
      setAliasDraft(k.alias);
    }
  };

  const handleRotateKey = async (k: APIProviderKeyView) => {
    const next = rotateKeyDraft.trim();
    if (!next) return;
    try {
      const res = await api.updateAPIProviderKey(provider.id, k.id, { apiKey: next });
      onSnapshot(res.snapshot);
      setRotateKeyDraft("");
      onNotice(`已更新「${k.alias}」的密钥并重新同步`);
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCommitProviderMeta = async () => {
    const nextURL = baseUrlDraft.trim();
    const nextModels = modelsDraft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const sameURL = nextURL === provider.baseUrl;
    const sameModels = nextModels.join(",") === (provider.models ?? []).join(",");
    if (sameURL && sameModels) return;
    try {
      const res = await api.updateAPIProvider(provider.id, {
        baseUrl: nextURL,
        models: nextModels,
      });
      onSnapshot(res.snapshot);
      onNotice(`已更新「${provider.name}」端点配置并同步`);
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteKey = async (k: APIProviderKeyView) => {
    try {
      const res = await api.deleteAPIProviderKey(provider.id, k.id);
      onSnapshot(res.snapshot);
      setConfirmRemoveKeyId("");
      setExpandedKeyId("");
      onNotice(`已移除密钥「${k.alias}」`);
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
      setConfirmRemoveKeyId("");
    }
  };

  const handleDeleteProvider = async () => {
    try {
      const res = await api.deleteAPIProvider(provider.id);
      setConfirmRemoveProvider(false);
      onProviderDeleted(res.snapshot);
      onNotice(`已移除服务商「${provider.name}」并清理同步条目`);
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
      setConfirmRemoveProvider(false);
    }
  };

  return (
    <>
      <div className="acct-plat-head">
        <div className="acct-plat-top">
          <div className="acct-plat-id">
            <div className="acct-plat-icon">
              <ProviderGlyph preset={provider.preset} size={18} />
            </div>
            <div className="acct-plat-txt">
              <div className="acct-plat-title">{provider.name}</div>
              <div className="acct-plat-sub acct-mono-sub" title={provider.baseUrl}>
                {provider.baseUrl || formatProtocolLabel(provider.protocol)}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() => onOpenAddKey(provider)}
          >
            <Plus size={12} />
            <span>添加 Key</span>
          </button>
        </div>

        <div className="acct-plat-policy">
          <div className="acct-plat-policy-left acct-sync-bar">
            <span
              className="acct-plat-policy-lbl"
              title="勾选后，猫咖将默认 Key 增量写入对应 CLI 原生配置，不覆盖本机 OAuth 或其他服务商"
            >
              同步至 CLI
            </span>
            <div className="acct-sync-chips">
              {targets.map((t) => {
                const on = Boolean(provider.targets?.[t.id]);
                const busy = busySyncTarget === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={busySyncTarget !== ""}
                    className={`acct-sync-chip${on ? " is-on" : ""}${!t.installed ? " is-uninstalled" : ""}`}
                    title={
                      t.configHint
                        ? `${t.label}（${t.configHint}）${t.installed ? "" : " · 未检测到 CLI"}`
                        : t.label
                    }
                    onClick={() => void handleToggleTarget(t)}
                  >
                    <HarnessGlyph adapter={t.id} size={13} />
                    <span>{t.label.replace(/\s*\(DSH\)$/, "")}</span>
                    {on && (
                      <span className="acct-sync-chk" aria-hidden="true">
                        <Check size={8} strokeWidth={3} />
                      </span>
                    )}
                    {busy && <span className="acct-muted-val">...</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="acct-body">
        {(notice || errMsg) && (
          <div className={`acct-banner${errMsg ? " is-err" : " is-ok"}`}>
            <span>{errMsg || notice}</span>
            <button type="button" className="acct-banner-x" onClick={onClearNotice}>
              <X size={12} />
            </button>
          </div>
        )}

        {provider.keys.length === 0 ? (
          <div className="acct-empty">
            <div className="acct-empty-title">暂无密钥</div>
            <div className="acct-empty-desc">添加一把 API Key 后即可自动同步到上方勾选的 CLI。</div>
            <button
              type="button"
              className="btn primary"
              onClick={() => onOpenAddKey(provider)}
            >
              <Plus size={13} />
              <span>添加 Key</span>
            </button>
          </div>
        ) : (
          provider.keys.map((k) => {
            const expanded = expandedKeyId === k.id;
            const boundAgents = boundAgentsByBindingId.get(k.bindingId) ?? [];
            const probeDisplay = k.probe?.balance || k.probe?.status || "";
            const isProbing = busyProbeKeyId === k.id;

            return (
              <div key={k.id} className="acct-card">
                <div className="acct-card-main">
                  <div className="acct-card-top">
                    <div className="acct-card-who">
                      <span className={`acct-dot ${keyDotClass(k)}`} />
                      <div className="acct-card-name-wrap">
                        <div className="acct-card-name-line">
                          <span className="acct-card-name" title={k.alias}>
                            {k.alias}
                          </span>
                          <span className="acct-chip is-neutral">
                            {formatProtocolLabel(provider.protocol)}
                          </span>
                          {k.active && <span className="acct-chip is-blue">默认</span>}
                          {k.probe?.invalid && <span className="acct-chip is-danger">无效</span>}
                        </div>
                        <div className="acct-card-email acct-mono-sub">{k.maskedKey}</div>
                      </div>
                    </div>

                    <div className="acct-card-actions">
                      {boundAgents.length > 0 && (
                        <span
                          className="acct-bound-group"
                          title={`独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`}
                        >
                          <span className="acct-ava-stack">
                            {boundAgents.map((ag) => (
                              <span
                                key={ag.id}
                                className="acct-ava-item"
                                title={`独立绑定：${ag.displayName || ag.name}`}
                              >
                                <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                              </span>
                            ))}
                          </span>
                        </span>
                      )}
                      {!k.active && (
                        <button
                          type="button"
                          className="btn primary xs"
                          disabled={busyActiveKeyId !== ""}
                          onClick={() => void handleSetActiveKey(k)}
                        >
                          {busyActiveKeyId === k.id ? "切换中..." : "设为默认"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn acct-card-icon-btn"
                        title="测通并刷新余额"
                        disabled={isProbing}
                        onClick={() => void handleProbeKey(k)}
                      >
                        <RefreshCw size={12} className={isProbing ? "is-spinning" : ""} />
                      </button>
                      <button
                        type="button"
                        className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
                        title="编辑备注、密钥、端点与移除"
                        aria-expanded={expanded}
                        onClick={() => {
                          setExpandedKeyId((prev) => (prev === k.id ? "" : k.id));
                          setConfirmRemoveKeyId("");
                        }}
                      >
                        <SlidersHorizontal size={13} />
                      </button>
                    </div>
                  </div>

                  {k.probe?.error ? (
                    <div className="acct-quota-hint is-err">{k.probe.error}</div>
                  ) : isProbing ? (
                    <div className="acct-quota-hint">正在检测连通性与余额...</div>
                  ) : probeDisplay ? (
                    <div className="acct-q-head">
                      <span className="acct-q-name">
                        {k.probe?.balance ? "账户余额" : "连通状态"}
                      </span>
                      <span className="acct-q-pct">{probeDisplay}</span>
                    </div>
                  ) : null}

                  {provider.models && provider.models.length > 0 && k.active && (
                    <div className="acct-model-tags">
                      {provider.models.slice(0, 5).map((mid) => (
                        <span key={mid} className="acct-model-tag">
                          {mid}
                        </span>
                      ))}
                      {provider.models.length > 5 && (
                        <span className="acct-model-tag">
                          +{provider.models.length - 5} 个模型
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {expanded && (
                  <div className="acct-card-expand">
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">密钥备注</span>
                      <input
                        className="acct-alias-input"
                        value={aliasDraft}
                        placeholder="如：日常主 Key"
                        onChange={(e) => setAliasDraft(e.target.value)}
                        onBlur={() => void handleCommitAlias(k)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">替换 API Key</span>
                      <div className="acct-inline-edit">
                        <input
                          type="password"
                          className="acct-alias-input"
                          value={rotateKeyDraft}
                          placeholder="留空不修改，填入新 Key 回车保存"
                          onChange={(e) => setRotateKeyDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void handleRotateKey(k);
                          }}
                        />
                        {rotateKeyDraft.trim() && (
                          <button
                            type="button"
                            className="btn primary xs"
                            onClick={() => void handleRotateKey(k)}
                          >
                            保存
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">Base URL</span>
                      <input
                        className="acct-alias-input acct-mono-input"
                        value={baseUrlDraft}
                        placeholder="https://api.deepseek.com"
                        onChange={(e) => setBaseUrlDraft(e.target.value)}
                        onBlur={() => void handleCommitProviderMeta()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">可用模型</span>
                      <input
                        className="acct-alias-input acct-mono-input"
                        value={modelsDraft}
                        placeholder="model-a, model-b（逗号分隔）"
                        onChange={(e) => setModelsDraft(e.target.value)}
                        onBlur={() => void handleCommitProviderMeta()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                    <div className="acct-exp-foot">
                      <span className="acct-exp-note">
                        仅管理猫咖写入的条目，不覆盖本机手写 OAuth
                      </span>
                      {confirmRemoveKeyId === k.id ? (
                        <div className="acct-remove-confirm">
                          <span>确认移除此 Key？</span>
                          <button
                            type="button"
                            className="btn danger xs"
                            onClick={() => void handleDeleteKey(k)}
                          >
                            移除
                          </button>
                          <button
                            type="button"
                            className="btn ghost xs"
                            onClick={() => setConfirmRemoveKeyId("")}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn danger-ghost xs"
                          onClick={() => setConfirmRemoveKeyId(k.id)}
                        >
                          <Trash2 size={12} />
                          <span>移除此 Key</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}

        <div className="acct-prov-footer">
          {confirmRemoveProvider ? (
            <div className="acct-remove-confirm">
              <span>确认移除整个「{provider.name}」并取消各 CLI 同步？</span>
              <button
                type="button"
                className="btn danger xs"
                onClick={() => void handleDeleteProvider()}
              >
                确认移除
              </button>
              <button
                type="button"
                className="btn ghost xs"
                onClick={() => setConfirmRemoveProvider(false)}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn danger-ghost xs"
              onClick={() => setConfirmRemoveProvider(true)}
            >
              <Trash2 size={12} />
              <span>移除此服务商</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}

interface AddAPIProviderFormProps {
  presets: APIProviderPreset[];
  targets: APIProviderTarget[];
  /** When set, adds a new key into this existing provider instead of creating a new provider. */
  existingProvider?: APIProviderView | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onError: (msg: string) => void;
  onSaved: (provider: APIProviderView, snap: AccountsSnapshot, message: string) => void;
}

export function AddAPIProviderForm({
  presets,
  targets,
  existingProvider,
  busy,
  onBusyChange,
  onError,
  onSaved,
}: AddAPIProviderFormProps) {
  const firstPreset = presets[0];
  const [presetId, setPresetId] = useState(firstPreset?.id || "deepseek");
  const [name, setName] = useState(firstPreset?.name || "");
  const [protocol, setProtocol] = useState(firstPreset?.protocol || "openai-completions");
  const [baseUrl, setBaseUrl] = useState(firstPreset?.defaultBaseUrl || "");
  const [modelsText, setModelsText] = useState((firstPreset?.defaultModels ?? []).join(", "));
  const [apiKey, setApiKey] = useState("");
  const [keyAlias, setKeyAlias] = useState("");
  const [makeActive, setMakeActive] = useState(true);
  const [selectedTargets, setSelectedTargets] = useState<Record<string, boolean>>(() => {
    const m: Record<string, boolean> = {};
    for (const t of targets) {
      if (t.installed) m[t.id] = true;
    }
    return m;
  });

  const currentPreset = useMemo(
    () => presets.find((p) => p.id === presetId) ?? firstPreset,
    [presets, presetId, firstPreset],
  );

  const selectPreset = (p: APIProviderPreset) => {
    setPresetId(p.id);
    setName(p.id === "custom" ? "" : p.name);
    setProtocol(p.protocol || "openai-completions");
    setBaseUrl(p.defaultBaseUrl || "");
    setModelsText((p.defaultModels ?? []).join(", "));
    onError("");
  };

  const toggleTarget = (id: string) => {
    setSelectedTargets((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSubmit = async () => {
    if (!apiKey.trim()) {
      onError("请填写 API Key");
      return;
    }
    onBusyChange(true);
    onError("");
    try {
      if (existingProvider) {
        const res = await api.addAPIProviderKey(existingProvider.id, {
          alias: keyAlias.trim(),
          apiKey: apiKey.trim(),
          active: makeActive,
        });
        onSaved(res.provider, res.snapshot, `已为「${existingProvider.name}」添加密钥`);
      } else {
        if (presetId === "custom" && !name.trim()) {
          onError("请填写自定义端点名称");
          onBusyChange(false);
          return;
        }
        if (presetId === "custom" && !baseUrl.trim()) {
          onError("请填写自定义端点的 Base URL");
          onBusyChange(false);
          return;
        }
        const models = modelsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const res = await api.createAPIProvider({
          preset: presetId,
          name: name.trim(),
          protocol,
          baseUrl: baseUrl.trim(),
          models,
          targets: selectedTargets,
          keyAlias: keyAlias.trim(),
          apiKey: apiKey.trim(),
        });
        onSaved(res.provider, res.snapshot, `已添加服务商「${res.provider.name}」并同步`);
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <form
      id="acct-add-provider-form"
      className="acct-submodal-body-inner"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      {!existingProvider && (
        <div>
          <div className="acct-field-label">选择服务商或自定义兼容端点</div>
          <div className="acct-cli-grid">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`acct-cli-chip${presetId === p.id ? " is-active" : ""}`}
                onClick={() => selectPreset(p)}
              >
                <ProviderGlyph preset={p.id} size={13} />
                <span>{p.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!existingProvider && presetId === "custom" && (
        <div className="acct-two-col">
          <div>
            <label className="acct-field-label" htmlFor="prov-name-input">
              服务商名称
            </label>
            <input
              id="prov-name-input"
              className="acct-text-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：自建中转站、硅基流动"
            />
          </div>
          <div>
            <label className="acct-field-label" htmlFor="prov-proto-select">
              协议类型
            </label>
            <SelectField
              id="prov-proto-select"
              variant="field"
              ariaLabel="协议类型"
              value={protocol}
              options={API_PROTOCOL_OPTIONS}
              onChange={setProtocol}
            />
          </div>
        </div>
      )}

      <div className="acct-two-col">
        <div>
          <label className="acct-field-label" htmlFor="prov-apikey-input">
            API Key
          </label>
          <input
            id="prov-apikey-input"
            type="password"
            className="acct-text-input"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={currentPreset?.keyPlaceholder || "sk-..."}
          />
        </div>
        <div>
          <label className="acct-field-label" htmlFor="prov-key-alias">
            密钥备注（可选）
          </label>
          <input
            id="prov-key-alias"
            className="acct-text-input"
            value={keyAlias}
            onChange={(e) => setKeyAlias(e.target.value)}
            placeholder={existingProvider ? "如：备用 Key" : "如：日常主 Key"}
          />
        </div>
      </div>

      {existingProvider && (
        <div className="acct-exp-row">
          <span className="acct-exp-label">设为当前默认 Key 并立即同步</span>
          <button
            type="button"
            role="switch"
            aria-checked={makeActive}
            className={`acct-toggle sm${makeActive ? " is-on" : ""}`}
            onClick={() => setMakeActive((v) => !v)}
          />
        </div>
      )}

      {!existingProvider && (
        <>
          <div>
            <label className="acct-field-label" htmlFor="prov-baseurl-input">
              Base URL（官方默认已填，自定义中转站可改）
            </label>
            <input
              id="prov-baseurl-input"
              className="acct-text-input acct-mono-input"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.example.com/v1"
            />
          </div>

          {presetId === "custom" && (
            <div>
              <label className="acct-field-label" htmlFor="prov-models-input">
                模型 ID（可选，逗号分隔）
              </label>
              <input
                id="prov-models-input"
                className="acct-text-input acct-mono-input"
                value={modelsText}
                onChange={(e) => setModelsText(e.target.value)}
                placeholder="deepseek-v4-pro, claude-sonnet-4-6"
              />
            </div>
          )}

          {targets.length > 0 && (
            <div>
              <div className="acct-field-label">同步写入以下 CLI</div>
              <div className="acct-sync-chips">
                {targets.map((t) => {
                  const on = Boolean(selectedTargets[t.id]);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`acct-sync-chip${on ? " is-on" : ""}${!t.installed ? " is-uninstalled" : ""}`}
                      onClick={() => toggleTarget(t.id)}
                    >
                      <HarnessGlyph adapter={t.id} size={13} />
                      <span>{t.label.replace(/\s*\(DSH\)$/, "")}</span>
                      {on && (
                        <span className="acct-sync-chk" aria-hidden="true">
                          <Check size={8} strokeWidth={3} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </form>
  );
}
