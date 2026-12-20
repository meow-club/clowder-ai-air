import { RefreshSpinner } from "./WorkingIndicator";
import { Check, Plus, SlidersHorizontal, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type APIProviderKeyView,
  type APIProviderPreset,
  type APIProviderTarget,
  type APIProviderView,
  type AccountsSnapshot,
  type Agent,
  type Locale,
} from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import { computeQuotaPace, quotaNotStarted } from "../lib/quotaPace";
import { quotaTime, quotaTone, useQuotaDisplay } from "../lib/quotaDisplay";
import { QuotaBar } from "./QuotaBar";
import { ProviderGlyph } from "./ProviderGlyph";
import { SelectField, type SelectOption } from "./SelectField";

function formatProtocolLabel(protocol: string, locale?: Locale): string {
  return protocol === "anthropic-messages"
    ? tr("Anthropic 兼容", "Anthropic-compatible", locale)
    : tr("OpenAI 兼容", "OpenAI-compatible", locale);
}

function keyDotClass(k: APIProviderKeyView): string {
  if (k.probe?.invalid) return "is-danger";
  if (k.active) return "is-green";
  return "is-muted";
}

function SyncHint({ targets, preset }: { targets: APIProviderTarget[]; preset: string }) {
  const { L } = useI18n();
  const [result, setResult] = useState("");
  const target = targets.find((t) => t.installed && t.unavailable);
  if (!target) return null;
  const command = preset === "opencode-go" ? target.unavailableCommand : "opencode auth login";
  return (
    <div className="acct-quota-hint" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {L(target.unavailableReason ?? "", "OpenCode 2.x cannot sync or bind per-member keys. Run the copied command in a terminal.")}
      {command && <button type="button" className="acct-sync-chip" style={{ maxWidth: "100%", height: "auto", minHeight: 25, overflowWrap: "anywhere" }} title={command} onClick={async () => {
        try {
          await navigator.clipboard.writeText(command);
          setResult(L("已复制", "Copied"));
        } catch {
          setResult(command);
        }
      }}>{result || L("复制登录命令", "Copy login command")}</button>}
    </div>
  );
}

interface APIProviderWorkspaceProps {
  provider: APIProviderView;
  onOpenCLITools: (id: string) => void;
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
  onOpenCLITools,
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
  const { L, resolvedLocale } = useI18n();
  const remaining = useQuotaDisplay();
  const [expandedKeyId, setExpandedKeyId] = useState("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [rotateKeyDraft, setRotateKeyDraft] = useState("");
  const [baseUrlDraft, setBaseUrlDraft] = useState(provider.baseUrl);
  const [modelsDraft, setModelsDraft] = useState((provider.models ?? []).join(", "));
  const [busySyncTarget, setBusySyncTarget] = useState("");
  const [busyProbeKeyIds, setBusyProbeKeyIds] = useState<Set<string>>(() => new Set());
  const [busyActiveKeyId, setBusyActiveKeyId] = useState("");
  const [confirmRemoveKeyId, setConfirmRemoveKeyId] = useState("");
  const [confirmRemoveProvider, setConfirmRemoveProvider] = useState(false);

  const modelsCsv = (provider.models ?? []).join(", ");

  useEffect(() => {
    setExpandedKeyId("");
    setConfirmRemoveKeyId("");
    setConfirmRemoveProvider(false);
  }, [provider.id]);

  useEffect(() => {
    setBaseUrlDraft(provider.baseUrl);
    setModelsDraft(modelsCsv);
  }, [provider.id, provider.baseUrl, modelsCsv]);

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
          ? L(`已将「${provider.name}」同步写入 ${target.label}`, `Synced "${provider.name}" to ${target.label}`)
          : L(`已从 ${target.label} 取消同步「${provider.name}」`, `Removed "${provider.name}" sync from ${target.label}`),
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
      onNotice(
        L(
          `「${provider.name}」已切换默认 Key 为「${k.alias}」`,
          `Set "${k.alias}" as the default key for "${provider.name}"`,
        ),
      );
      onAccountsChanged?.();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyActiveKeyId("");
    }
  };

  const handleProbeKey = async (k: APIProviderKeyView) => {
    if (busyProbeKeyIds.has(k.id)) return;
    setBusyProbeKeyIds((prev) => {
      const next = new Set(prev);
      next.add(k.id);
      return next;
    });
    onClearNotice();
    try {
      const res = await api.probeAPIProviderKey(provider.id, k.id);
      onSnapshot(res.snapshot);
      const updated = res.provider.keys.find((x) => x.id === k.id);
      if (updated?.probe?.error) {
        onError(updated.probe.error);
      } else {
        const summary = updated?.probe?.balance || updated?.probe?.status || L("连通正常", "Connected");
        onNotice(L(`「${k.alias}」检测完成 · ${summary}`, `"${k.alias}" verified · ${summary}`));
      }
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyProbeKeyIds((prev) => {
        if (!prev.has(k.id)) return prev;
        const next = new Set(prev);
        next.delete(k.id);
        return next;
      });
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
      onNotice(L(`备注已更新为「${next}」`, `Label updated to "${next}"`));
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
      onNotice(L(`已更新「${k.alias}」的密钥并重新同步`, `Updated key for "${k.alias}" and re-synced`));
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
      onNotice(L(`已更新「${provider.name}」端点配置并同步`, `Updated endpoint settings for "${provider.name}" and synced`));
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
      onNotice(L(`已移除密钥「${k.alias}」`, `Removed key "${k.alias}"`));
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
      onNotice(
        L(
          `已移除服务商「${provider.name}」并清理同步条目`,
          `Removed provider "${provider.name}" and cleaned up synced entries`,
        ),
      );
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
                {provider.baseUrl || formatProtocolLabel(provider.protocol, resolvedLocale)}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onOpenAddKey(provider)}
          >
            <Plus size={12} />
            <span>{L("添加 Key", "Add Key")}</span>
          </button>
        </div>

        <div className="acct-plat-policy">
          <div className="acct-plat-policy-left acct-sync-bar">
            <span
              className="acct-plat-policy-lbl"
              title={L(
                "勾选后，猫咖将默认 Key 增量写入对应 CLI 原生配置，不覆盖本机 OAuth 或其他服务商",
                "Clowder incrementally writes the default key into each checked CLI's native config without overwriting existing OAuth or other providers.",
              )}
            >
              {L("同步至 CLI", "Sync to CLIs")}
            </span>
            <div className="acct-sync-chips">
              {targets.map((t) => {
                if (!t.installed) return (
                  <button key={t.id} type="button" className="acct-sync-chip is-uninstalled" onClick={() => onOpenCLITools(t.id)}>
                    <HarnessGlyph adapter={t.id} size={13} />{L("安装 ", "Install ")}{t.label}
                  </button>
                );
                const on = !t.unavailable && Boolean(provider.targets?.[t.id]);
                const busy = busySyncTarget === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={t.unavailable || busySyncTarget !== ""}
                    className={`acct-sync-chip${on ? " is-on" : ""}`}
                    title={
                      t.configHint
                        ? L(
                            `${t.label}（${t.configHint}）${t.installed ? "" : " · 未检测到 CLI"}`,
                            `${t.label} (${t.configHint})${t.installed ? "" : " · CLI not detected"}`,
                          )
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
        <SyncHint targets={targets} preset={provider.preset} />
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
            <div className="acct-empty-title">{L("暂无密钥", "No keys yet")}</div>
            <div className="acct-empty-desc">
              {L(
                "添加一把 API Key 后即可自动同步到上方勾选的 CLI。",
                "Add an API key to sync it automatically to the checked CLIs above.",
              )}
            </div>
            <button
              type="button"
              className="btn primary"
              onClick={() => onOpenAddKey(provider)}
            >
              <Plus size={13} />
              <span>{L("添加 Key", "Add Key")}</span>
            </button>
          </div>
        ) : (
          provider.keys.map((k) => {
            const expanded = expandedKeyId === k.id;
            const boundAgents = boundAgentsByBindingId.get(k.bindingId) ?? [];
            const probeDisplay = k.probe?.balance || k.probe?.status || "";
            const isProbing = busyProbeKeyIds.has(k.id);
            const hasWindows = !!k.probe?.windows?.length;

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
                            {formatProtocolLabel(provider.protocol, resolvedLocale)}
                          </span>
                          {k.active && <span className="acct-chip is-blue">{L("默认", "Default")}</span>}
                          {k.probe?.invalid && <span className="acct-chip is-danger">{L("无效", "Invalid")}</span>}
                        </div>
                        <div className="acct-card-email acct-mono-sub">{k.maskedKey}</div>
                      </div>
                    </div>

                    <div className="acct-card-actions">
                      {boundAgents.length > 0 && (
                        <span
                          className="acct-bound-group"
                          title={L(
                            `独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`,
                            `Pinned to members: ${boundAgents.map((a) => a.displayName || a.name).join(", ")}`,
                          )}
                        >
                          <span className="acct-ava-stack">
                            {boundAgents.map((ag) => (
                              <span
                                key={ag.id}
                                className="acct-ava-item"
                                title={L(`独立绑定：${ag.displayName || ag.name}`, `Pinned to: ${ag.displayName || ag.name}`)}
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
                          className="btn primary btn-sm"
                          disabled={busyActiveKeyId !== ""}
                          onClick={() => void handleSetActiveKey(k)}
                        >
                          {busyActiveKeyId === k.id ? L("切换中...", "Switching…") : L("设为默认", "Set default")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn acct-card-icon-btn"
                        title={L("测通并刷新余额", "Test connection & refresh balance")}
                        disabled={isProbing}
                        onClick={() => void handleProbeKey(k)}
                      >
                        <RefreshSpinner active={isProbing} size={12} />
                      </button>
                      <button
                        type="button"
                        className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
                        title={L("编辑备注、密钥、端点与移除", "Edit label, key, endpoint, or remove")}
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

                  {hasWindows && (isProbing || k.probe?.error) ? null : k.probe?.error ? (
                    <div className="acct-quota-hint is-err">{k.probe.error}</div>
                  ) : isProbing ? (
                    <div className="acct-quota-hint">{L("正在检测连通性与余额...", "Checking connection and balance…")}</div>
                  ) : probeDisplay ? (
                    <div className="acct-q-head">
                      <span className="acct-q-name">
                        {k.probe?.balance ? L("账户余额", "Balance") : L("连通状态", "Status")}
                      </span>
                      <span className="acct-q-pct">{probeDisplay}</span>
                    </div>
                  ) : null}

                  {k.probe?.windows?.map((w) => {
                    const fill = remaining ? 100 - w.usedPercent : w.usedPercent;
                    const tone = quotaTone(w.usedPercent);
                    const pace = computeQuotaPace(w, remaining);
                    const pct = (remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) + Math.round(fill * 10) / 10 + "%";
                    return (
                      <div key={w.name} className="acct-q-win" title={pace?.tooltip}>
                        <div className="acct-q-head">
                          <span className="acct-q-name">{w.name}</span>
                          <span className={`acct-q-pct${quotaNotStarted(w) ? "" : ` is-${tone}`}`}>{quotaNotStarted(w) ? L("尚未开始", "Not started") : pct}</span>
                        </div>
                        <QuotaBar fillPct={fill} tone={tone} pace={pace} haloColor="var(--card)" />
                      </div>
                    );
                  })}
                  {hasWindows && (
                    <div className="acct-quota-footer">
                      {k.probe?.readAt && <span>{L("更新于 ", "Updated ")}{quotaTime(k.probe.readAt)}</span>}
                      {isProbing ? L("更新中…", "Updating…") : k.probe?.error && <>
                        <span title={k.probe.error}>{k.probe.invalid ? k.probe.error : L("网络异常，保留旧值", "Refresh failed, showing previous values")}</span>
                        <button type="button" onClick={() => void handleProbeKey(k)}>{L("重试", "Retry")}</button>
                      </>}
                    </div>
                  )}

                  {provider.models && provider.models.length > 0 && k.active && (
                    <div className="acct-model-tags">
                      {provider.models.slice(0, 5).map((mid) => (
                        <span key={mid} className="acct-model-tag">
                          {mid}
                        </span>
                      ))}
                      {provider.models.length > 5 && (
                        <span className="acct-model-tag">
                          {L(`+${provider.models.length - 5} 个模型`, `+${provider.models.length - 5} more`)}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {expanded && (
                  <div className="acct-card-expand">
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">{L("密钥备注", "Key label")}</span>
                      <input
                        className="acct-alias-input"
                        value={aliasDraft}
                        placeholder={L("如：日常主 Key", "e.g., Primary key")}
                        onChange={(e) => setAliasDraft(e.target.value)}
                        onBlur={() => void handleCommitAlias(k)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                    <div className="acct-exp-row">
                      <span className="acct-exp-label">{L("替换 API Key", "Replace API Key")}</span>
                      <div className="acct-inline-edit">
                        <input
                          type="password"
                          className="acct-alias-input"
                          value={rotateKeyDraft}
                          placeholder={L("留空不修改，填入新 Key 回车保存", "Leave blank to keep current, or enter a new key")}
                          onChange={(e) => setRotateKeyDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void handleRotateKey(k);
                          }}
                        />
                        {rotateKeyDraft.trim() && (
                          <button
                            type="button"
                            className="btn primary btn-sm"
                            onClick={() => void handleRotateKey(k)}
                          >
                            {L("保存", "Save")}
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
                      <span className="acct-exp-label">{L("可用模型", "Models")}</span>
                      <input
                        className="acct-alias-input acct-mono-input"
                        value={modelsDraft}
                        placeholder={L("model-a, model-b（逗号分隔）", "model-a, model-b (comma-separated)")}
                        onChange={(e) => setModelsDraft(e.target.value)}
                        onBlur={() => void handleCommitProviderMeta()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                    <div className="acct-exp-foot">
                      <span className="acct-exp-note">
                        {L(
                          "仅管理猫咖写入的条目，不覆盖本机手写 OAuth",
                          "Manages only Clowder-synced entries; never overwrites local OAuth credentials.",
                        )}
                      </span>
                      {confirmRemoveKeyId === k.id ? (
                        <div className="acct-remove-confirm">
                          <span>{L("确认移除此 Key？", "Remove this key?")}</span>
                          <button
                            type="button"
                            className="btn danger-fill btn-sm"
                            onClick={() => void handleDeleteKey(k)}
                          >
                            {L("移除", "Remove")}
                          </button>
                          <button
                            type="button"
                            className="btn ghost btn-sm"
                            onClick={() => setConfirmRemoveKeyId("")}
                          >
                            {L("取消", "Cancel")}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn danger-ghost btn-sm"
                          onClick={() => setConfirmRemoveKeyId(k.id)}
                        >
                          <Trash2 size={12} />
                          <span>{L("移除此 Key", "Remove key")}</span>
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
              <span>
                {L(
                  `确认移除整个「${provider.name}」并取消各 CLI 同步？`,
                  `Remove "${provider.name}" and unsync from all CLIs?`,
                )}
              </span>
              <button
                type="button"
                className="btn danger-fill btn-sm"
                onClick={() => void handleDeleteProvider()}
              >
                {L("确认移除", "Confirm remove")}
              </button>
              <button
                type="button"
                className="btn ghost btn-sm"
                onClick={() => setConfirmRemoveProvider(false)}
              >
                {L("取消", "Cancel")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn danger-ghost btn-sm"
              onClick={() => setConfirmRemoveProvider(true)}
            >
              <Trash2 size={12} />
              <span>{L("移除此服务商", "Remove provider")}</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}

interface AddAPIProviderFormProps {
  initialPreset?: string;
  presets: APIProviderPreset[];
  onOpenCLITools: (id: string) => void;
  targets: APIProviderTarget[];
  /** When set, adds a new key into this existing provider instead of creating a new provider. */
  existingProvider?: APIProviderView | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onError: (msg: string) => void;
  onSaved: (provider: APIProviderView, snap: AccountsSnapshot, message: string) => void;
}

export function AddAPIProviderForm({
  initialPreset,
  presets,
  onOpenCLITools,
  targets,
  existingProvider,
  busy,
  onBusyChange,
  onError,
  onSaved,
}: AddAPIProviderFormProps) {
  const { L } = useI18n();
  const apiProtocolOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: "openai-completions", label: L("OpenAI 兼容", "OpenAI-compatible") },
      { value: "anthropic-messages", label: L("Anthropic 兼容", "Anthropic-compatible") },
    ],
    [L],
  );
  const firstPreset = presets.find((p) => p.id === initialPreset) ?? presets[0];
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
      if (t.installed && !t.unavailable) m[t.id] = true;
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
      onError(L("请填写 API Key", "Please enter an API key"));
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
        onSaved(
          res.provider,
          res.snapshot,
          L(`已为「${existingProvider.name}」添加密钥`, `Added key to "${existingProvider.name}"`),
        );
      } else {
        if (presetId === "custom" && !name.trim()) {
          onError(L("请填写自定义端点名称", "Please enter a provider name"));
          onBusyChange(false);
          return;
        }
        if (presetId === "custom" && !baseUrl.trim()) {
          onError(L("请填写自定义端点的 Base URL", "Please enter a Base URL"));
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
        onSaved(
          res.provider,
          res.snapshot,
          L(`已添加服务商「${res.provider.name}」并同步`, `Added provider "${res.provider.name}" and synced`),
        );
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
          <div className="acct-field-label">{L("选择服务商或自定义兼容端点", "Choose a provider or custom endpoint")}</div>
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
              {L("服务商名称", "Provider name")}
            </label>
            <input
              id="prov-name-input"
              className="acct-text-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={L("如：自建中转站、硅基流动", "e.g., Custom gateway, SiliconFlow")}
            />
          </div>
          <div>
            <label className="acct-field-label" htmlFor="prov-proto-select">
              {L("协议类型", "Protocol")}
            </label>
            <SelectField
              id="prov-proto-select"
              variant="field"
              ariaLabel={L("协议类型", "Protocol")}
              value={protocol}
              options={apiProtocolOptions}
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
            {L("密钥备注（可选）", "Key label (optional)")}
          </label>
          <input
            id="prov-key-alias"
            className="acct-text-input"
            value={keyAlias}
            onChange={(e) => setKeyAlias(e.target.value)}
            placeholder={existingProvider ? L("如：备用 Key", "e.g., Backup key") : L("如：日常主 Key", "e.g., Primary key")}
          />
        </div>
      </div>

      {existingProvider && (
        <div className="acct-exp-row">
          <span className="acct-exp-label">{L("设为当前默认 Key 并立即同步", "Set as default key and sync immediately")}</span>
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
              {L("Base URL（官方默认已填，自定义中转站可改）", "Base URL (prefilled with official endpoint; customize if needed)")}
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
                {L("模型 ID（可选，逗号分隔）", "Model IDs (optional, comma-separated)")}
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
              <div className="acct-field-label">{L("同步写入以下 CLI", "Sync to CLIs")}</div>
              <div className="acct-sync-chips">
                {targets.map((t) => {
                  if (!t.installed) return (
                    <button key={t.id} type="button" className="acct-sync-chip is-uninstalled" onClick={() => onOpenCLITools(t.id)}>
                      <HarnessGlyph adapter={t.id} size={13} />{L("安装 ", "Install ")}{t.label}
                    </button>
                  );
                  const on = Boolean(selectedTargets[t.id]);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`acct-sync-chip${on ? " is-on" : ""}`}
                      disabled={t.unavailable}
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
              <SyncHint targets={targets} preset={presetId} />
            </div>
          )}
        </>
      )}
    </form>
  );
}
