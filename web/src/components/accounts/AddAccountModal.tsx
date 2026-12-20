import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  type APIProviderPreset,
  type APIProviderTarget,
  type APIProviderView,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type LoginFlowSnapshot,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { missingLoginCLI } from "../../lib/loginFlowView";
import { AddAPIProviderForm } from "../APIProviderWorkspace";
import { HarnessGlyph } from "../AgentAvatar";
import { ProviderGlyph } from "../ProviderGlyph";
import { OAuthLoginFlowPanel } from "./OAuthLoginFlowPanel";
import {
  defaultAddModeFor,
  type AddEntityKind,
  type AddModalRequest,
  type AddTabMode,
} from "./accountUtils";

export interface AddAccountModalProps {
  request: AddModalRequest;
  snap: AccountsSnapshot | null;
  adapterMap: Map<string, AdapterAccountCapability>;
  addableAdapters: AdapterAccountCapability[];
  providerPresets: APIProviderPreset[];
  providerTargets: APIProviderTarget[];
  onClose: () => void;
  onOpenCLITools: (id: string) => void;
  onApplySnap: (next: AccountsSnapshot) => void;
  onSelectAdapter: (adapterId: string) => void;
  onSelectProvider: (providerId: string) => void;
  onReloadAccounts: (preferAdapter?: string, forceRefresh?: boolean) => Promise<void>;
  onImportMagpie: () => Promise<{ imported: number; message?: string }>;
  onNotice: (msg: string) => void;
  onAccountsChanged?: () => void;
}

export function AddAccountModal({
  request,
  snap,
  adapterMap,
  addableAdapters,
  providerPresets,
  providerTargets,
  onClose,
  onOpenCLITools,
  onApplySnap,
  onSelectAdapter,
  onSelectProvider,
  onReloadAccounts,
  onImportMagpie,
  onNotice,
  onAccountsChanged,
}: AddAccountModalProps) {
  const { L } = useI18n();
  const initialCap = adapterMap.get(request.adapterId) ?? addableAdapters[0];
  const initialMode: AddTabMode = (() => {
    if (request.mode === "oauth" && !initialCap?.canOAuthAdd) return defaultAddModeFor(initialCap);
    if (request.mode === "token" && !initialCap?.canTokenAdd) return defaultAddModeFor(initialCap);
    return request.mode ?? defaultAddModeFor(initialCap);
  })();

  const [addEntityKind, setAddEntityKind] = useState<AddEntityKind>(request.entityKind);
  const [addAdapter, setAddAdapter] = useState<string>(request.adapterId);
  const [addMode, setAddMode] = useState<AddTabMode>(initialMode);
  const [addAlias, setAddAlias] = useState(request.presetAlias);
  const [addMethod, setAddMethod] = useState<string>(initialCap?.loginMethods?.[0]?.id ?? "");
  const [addToken, setAddToken] = useState("");
  const [addFlow, setAddFlow] = useState<LoginFlowSnapshot | null>(null);
  const [addErr, setAddErr] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [lastAddOutput, setLastAddOutput] = useState("");
  const [showAddOutput, setShowAddOutput] = useState(false);

  const activeFlowIdRef = useRef("");
  const flowSessionRef = useRef(0);
  const mountedRef = useRef(true);
  const handledTerminalFlowIdRef = useRef("");
  const userToggledAddOutputRef = useRef(false);

  const addCap = adapterMap.get(addAdapter) ?? addableAdapters[0];
  const adapterLabel = useCallback((id: string) => adapterMap.get(id)?.label || id, [adapterMap]);

  const cancelAddFlow = useCallback(async () => {
    flowSessionRef.current += 1;
    const fid = activeFlowIdRef.current;
    if (!fid) return;
    activeFlowIdRef.current = "";
    try {
      await api.cancelHarnessLogin(fid);
    } catch {
      // ignore
    }
  }, []);

  const handleClose = useCallback(() => {
    void cancelAddFlow();
    onClose();
  }, [cancelAddFlow, onClose]);

  const latestFlowRef = useRef<LoginFlowSnapshot | null>(addFlow);
  latestFlowRef.current = addFlow;
  const addAdapterRef = useRef(addAdapter);
  addAdapterRef.current = addAdapter;
  const callbacksRef = useRef({
    adapterLabel,
    onReloadAccounts,
    onNotice,
    onAccountsChanged,
    handleClose,
    L,
  });
  callbacksRef.current = {
    adapterLabel,
    onReloadAccounts,
    onNotice,
    onAccountsChanged,
    handleClose,
    L,
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        callbacksRef.current.handleClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cancelAddFlow();
    };
  }, [cancelAddFlow]);

  const selectAddAdapter = (adapterId: string, preferredMode?: AddTabMode) => {
    void cancelAddFlow();
    const cap = adapterMap.get(adapterId);
    setAddAdapter(adapterId);
    setAddFlow(null);
    setAddErr("");
    setAddToken("");
    setLastAddOutput("");
    setShowAddOutput(false);
    userToggledAddOutputRef.current = false;
    setAddMethod(cap?.loginMethods?.[0]?.id ?? "");
    if (preferredMode) {
      if (preferredMode === "oauth" && !cap?.canOAuthAdd) {
        setAddMode(defaultAddModeFor(cap));
      } else if (preferredMode === "token" && !cap?.canTokenAdd) {
        setAddMode(defaultAddModeFor(cap));
      } else {
        setAddMode(preferredMode);
      }
    } else {
      setAddMode(defaultAddModeFor(cap));
    }
  };

  const installTarget = missingLoginCLI(addMode, addCap);

  const startIsolatedLogin = async (methodOverride?: string) => {
    if (!addCap?.installed) return;
    await cancelAddFlow();
    const session = flowSessionRef.current;
    if (!mountedRef.current) return;
    setAddErr("");
    setAddBusy(true);
    setLastAddOutput("");
    setShowAddOutput(false);
    userToggledAddOutputRef.current = false;
    try {
      const m = methodOverride ?? addMethod;
      const flow = await api.startAddAccount(addAdapter, addAlias.trim(), m);
      if (!mountedRef.current || flowSessionRef.current !== session) {
        void api.cancelHarnessLogin(flow.flowId).catch(() => {});
        return;
      }
      activeFlowIdRef.current = flow.flowId;
      setAddFlow(flow);
    } catch (e) {
      if (mountedRef.current && flowSessionRef.current === session) {
        setAddErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (mountedRef.current && flowSessionRef.current === session) {
        setAddBusy(false);
      }
    }
  };

  const flowId = addFlow?.flowId ?? "";
  const flowStatus = addFlow?.status ?? "";
  const isFlowActive = flowStatus === "starting" || flowStatus === "waiting";

  useEffect(() => {
    if (!flowId || !isFlowActive) return;
    const timer = window.setInterval(() => {
      api
        .getHarnessLogin(flowId)
        .then((next) => {
          if (!mountedRef.current || activeFlowIdRef.current !== flowId) return;
          setAddFlow((prev) => (prev && prev.flowId === next.flowId ? next : prev));
        })
        .catch(() => {
          // transient poll miss
        });
    }, 650);
    return () => window.clearInterval(timer);
  }, [flowId, isFlowActive]);

  useEffect(() => {
    if (!flowId || isFlowActive) return;
    if (handledTerminalFlowIdRef.current === flowId) return;
    handledTerminalFlowIdRef.current = flowId;
    activeFlowIdRef.current = "";

    const flow = latestFlowRef.current;
    if (flowStatus === "succeeded") {
      const session = flowSessionRef.current;
      const adapter = addAdapterRef.current;
      const accountName = flow?.account;
      void callbacksRef.current.onReloadAccounts(adapter, true).then(() => {
        if (!mountedRef.current || flowSessionRef.current !== session) return;
        const cb = callbacksRef.current;
        cb.onNotice(
          cb.L(
            `已添加 ${cb.adapterLabel(adapter)} 账号${accountName ? `「${accountName}」` : ""}`,
            `Added ${cb.adapterLabel(adapter)} account${accountName ? ` "${accountName}"` : ""}`,
          ),
        );
        cb.onAccountsChanged?.();
        cb.handleClose();
      });
      return;
    }

    const out = flow?.output?.trim() || "";
    setLastAddOutput(out);
    if (out && !userToggledAddOutputRef.current) {
      setShowAddOutput(true);
    }
    setAddErr(
      flow?.error ||
        callbacksRef.current.L("授权登录未完成，请重新尝试", "Authorization did not complete. Please try again."),
    );
    setAddFlow(null);
  }, [flowId, flowStatus, isFlowActive]);

  const handleSaveTokenAccount = async () => {
    if (!addToken.trim()) {
      setAddErr(
        L(`请先输入 ${addCap?.tokenLabel || "凭证"} 内容`, `Please enter ${addCap?.tokenLabel || "credentials"}`),
      );
      return;
    }
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await api.addTokenAccount(addAdapter, addToken.trim(), addAlias.trim());
      onApplySnap(res.snapshot);
      onSelectAdapter(res.account.adapter);
      onNotice(
        L(
          `已添加 ${adapterLabel(addAdapter)} 账号「${res.account.alias}」`,
          `Added ${adapterLabel(addAdapter)} account "${res.account.alias}"`,
        ),
      );
      onAccountsChanged?.();
      handleClose();
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  const handleModalImportMagpie = async () => {
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await onImportMagpie();
      if (res.imported > 0) {
        handleClose();
      } else if (res.message) {
        setAddErr(res.message);
      }
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  const handleAutoExpandOutput = useCallback(() => {
    if (!userToggledAddOutputRef.current) setShowAddOutput(true);
  }, []);

  const isMultilineToken =
    addCap?.tokenLabel?.toLowerCase().includes("json") || addCap?.tokenPlaceholder?.trim().startsWith("{");
  const keyTargetProvider: APIProviderView | null = request.keyTargetProvider;
  const addAdapterLocked = request.lockAdapter && !keyTargetProvider;

  return (
    <div
      className="acct-submodal-scrim"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="acct-submodal" role="dialog" aria-modal="true" aria-label={L("添加账号或密钥", "Add account or key")}>
        <div className="acct-submodal-head">
          <span className="acct-submodal-title">
            {addEntityKind === "provider" ? (
              keyTargetProvider ? (
                <>
                  <ProviderGlyph preset={keyTargetProvider.preset} size={16} />
                  <span>{L(`为「${keyTargetProvider.name}」添加 Key`, `Add key for "${keyTargetProvider.name}"`)}</span>
                </>
              ) : (
                <span>{L("添加账号或密钥", "Add account or key")}</span>
              )
            ) : (
              <>
                <HarnessGlyph adapter={addAdapter} size={16} />
                <span>{L(`添加 ${addCap?.label || addAdapter} 账号`, `Add ${addCap?.label || addAdapter} account`)}</span>
              </>
            )}
          </span>
          <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={handleClose}>
            <X size={15} />
          </button>
        </div>

        <div className="acct-submodal-body">
          {!keyTargetProvider && !addAdapterLocked && (
            <div className="seg seg-full">
              <button
                type="button"
                className={`seg-btn${addEntityKind === "account" ? " is-active" : ""}`}
                onClick={() => {
                  setAddEntityKind("account");
                  setAddErr("");
                }}
              >
                {L("平台账号 (OAuth)", "Platform Account (OAuth)")}
              </button>
              <button
                type="button"
                className={`seg-btn${addEntityKind === "provider" ? " is-active" : ""}`}
                onClick={() => {
                  void cancelAddFlow();
                  setAddFlow(null);
                  setAddEntityKind("provider");
                  setAddErr("");
                }}
              >
                {L("API 服务商 / 密钥", "API Provider / Key")}
              </button>
            </div>
          )}

          {addEntityKind === "provider" ? (
            <>
              {addErr && <div className="acct-submodal-err">{addErr}</div>}
              <AddAPIProviderForm
                onOpenCLITools={(id) => {
                  handleClose();
                  onOpenCLITools(id);
                }}
                initialPreset={request.initialPreset}
                presets={providerPresets}
                targets={providerTargets}
                existingProvider={keyTargetProvider}
                busy={addBusy}
                onBusyChange={setAddBusy}
                onError={setAddErr}
                onSaved={(prov, nextSnap, msg) => {
                  onApplySnap(nextSnap);
                  onSelectProvider(prov.id);
                  onNotice(msg);
                  onAccountsChanged?.();
                  handleClose();
                }}
              />
            </>
          ) : (
            <>
              {!addAdapterLocked && (
                <div>
                  <div className="acct-field-label">{L("选择 CLI", "Choose CLI")}</div>
                  <div className="acct-cli-grid">
                    {addableAdapters.map((adp) => (
                      <button
                        key={adp.id}
                        type="button"
                        className={`acct-cli-chip${addAdapter === adp.id ? " is-active" : ""}${!adp.installed ? " is-uninstalled" : ""}`}
                        title={
                          adp.installed
                            ? adp.label
                            : L(`${adp.label}（本机未检测到 CLI）`, `${adp.label} (CLI not detected locally)`)
                        }
                        onClick={() => selectAddAdapter(adp.id)}
                      >
                        <HarnessGlyph adapter={adp.id} size={13} />
                        <span>{adp.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="seg seg-full">
                {addCap?.canOAuthAdd && (
                  <button
                    type="button"
                    className={`seg-btn${addMode === "oauth" ? " is-active" : ""}`}
                    onClick={() => {
                      setAddMode("oauth");
                      setAddErr("");
                    }}
                  >
                    {L("官方登录", "Official Sign-In")}
                  </button>
                )}
                {addCap?.canTokenAdd && (
                  <button
                    type="button"
                    className={`seg-btn${addMode === "token" ? " is-active" : ""}`}
                    onClick={() => {
                      void cancelAddFlow();
                      setAddFlow(null);
                      setAddMode("token");
                      setAddErr("");
                    }}
                  >
                    {addCap.tokenLabel || L("令牌 / 配置", "Token / Config")}
                  </button>
                )}
                <button
                  type="button"
                  className={`seg-btn${addMode === "import" ? " is-active" : ""}`}
                  onClick={() => {
                    void cancelAddFlow();
                    setAddFlow(null);
                    setAddMode("import");
                    setAddErr("");
                  }}
                >
                  {L("Magpie 导入", "Magpie Import")}
                </button>
              </div>

              {addMode !== "import" && (
                <div>
                  <label className="acct-field-label" htmlFor="acct-new-alias">
                    {L("账号备注（可选，可随时修改）", "Account label (optional, editable anytime)")}
                  </label>
                  <input
                    id="acct-new-alias"
                    className="acct-text-input"
                    value={addAlias}
                    onChange={(e) => setAddAlias(e.target.value)}
                    placeholder={L("如：公司号、私人主号、备用 Pro", "e.g., Work, Personal, Backup Pro")}
                  />
                </div>
              )}

              {addMode === "oauth" && addCap?.canOAuthAdd && (
                <OAuthLoginFlowPanel
                  addAdapter={addAdapter}
                  addCap={addCap}
                  addMethod={addMethod}
                  installTarget={installTarget}
                  addFlow={addFlow}
                  addErr={addErr}
                  lastAddOutput={lastAddOutput}
                  showAddOutput={showAddOutput}
                  onSelectMethod={setAddMethod}
                  onSetFlow={setAddFlow}
                  onSetErr={setAddErr}
                  onToggleOutput={() => {
                    userToggledAddOutputRef.current = true;
                    setShowAddOutput((v) => !v);
                  }}
                  onAutoExpandOutput={handleAutoExpandOutput}
                />
              )}

              {addMode === "token" && addCap?.canTokenAdd && (
                <div className="acct-flow-box">
                  <div className="acct-flow-desc">
                    {addCap.tokenHint || L(`粘贴 ${addCap.label} 凭证内容。`, `Paste ${addCap.label} credentials.`)}
                  </div>
                  {isMultilineToken ? (
                    <textarea
                      className="acct-textarea"
                      rows={3}
                      value={addToken}
                      onChange={(e) => setAddToken(e.target.value)}
                      placeholder={addCap.tokenPlaceholder || "{...}"}
                    />
                  ) : (
                    <input
                      type="password"
                      className="acct-text-input"
                      value={addToken}
                      onChange={(e) => setAddToken(e.target.value)}
                      placeholder={addCap.tokenPlaceholder || L("输入令牌或 API Key", "Enter token or API Key")}
                    />
                  )}
                </div>
              )}

              {addMode === "import" && (
                <div className="acct-flow-box">
                  <div className="acct-flow-desc">
                    {L(
                      <>
                        从本机 <code>~/.config/magpie/logins.json</code> 导入所有受支持 CLI 的账号；
                        已存在的同账号会自动跳过。
                      </>,
                      <>
                        Import accounts for all supported CLIs from <code>~/.config/magpie/logins.json</code>; existing
                        accounts are skipped automatically.
                      </>,
                    )}
                    {snap?.magpieAvailable ? (
                      <div style={{ marginTop: 4 }}>
                        {L(
                          <>
                            当前检测到 <strong>{snap.magpieImportCount}</strong> 个可导入的新账号。
                          </>,
                          <>
                            Found <strong>{snap.magpieImportCount}</strong> new account(s) ready to import.
                          </>,
                        )}
                      </div>
                    ) : (
                      <div style={{ marginTop: 4 }}>
                        {L("未检测到本机 Magpie 登录文件。", "No local Magpie login file detected.")}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {addMode !== "oauth" && addErr && <div className="acct-submodal-err">{addErr}</div>}
            </>
          )}
        </div>

        <div className="acct-submodal-foot">
          <button type="button" className="btn ghost" onClick={handleClose}>
            {L("取消", "Cancel")}
          </button>
          {addEntityKind === "provider" ? (
            <button type="submit" form="acct-add-provider-form" className="btn primary" disabled={addBusy}>
              {addBusy
                ? L("保存中...", "Saving...")
                : keyTargetProvider
                  ? L("保存密钥", "Save key")
                  : L("保存并同步", "Save & sync")}
            </button>
          ) : (
            <>
              {installTarget ? (
                <button type="button" className="btn primary" onClick={() => onOpenCLITools(installTarget)}>
                  {L("前往 CLI 工具安装", "Install in CLI Tools")}
                </button>
              ) : (
                addMode === "oauth" &&
                !addFlow && (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={addBusy}
                    onClick={() => void startIsolatedLogin()}
                  >
                    {addBusy
                      ? L("启动中...", "Starting...")
                      : addErr
                        ? L("重新尝试", "Try again")
                        : L("打开浏览器登录", "Open browser sign-in")}
                  </button>
                )
              )}
              {addMode === "token" && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={addBusy}
                  onClick={() => void handleSaveTokenAccount()}
                >
                  {addBusy ? L("保存中...", "Saving...") : L("保存账号", "Save account")}
                </button>
              )}
              {addMode === "import" && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={addBusy || !snap?.magpieAvailable}
                  onClick={() => void handleModalImportMagpie()}
                >
                  {addBusy ? L("导入中...", "Importing...") : L("确认导入", "Confirm import")}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
