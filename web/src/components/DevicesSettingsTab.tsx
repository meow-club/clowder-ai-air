import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Laptop,
  Lock,
  QrCode,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type RelayActivePairing,
  type RelayStatusView,
} from "../lib/api";
import "./DevicesSettingsTab.css";

interface DevicesSettingsTabProps {
  onClose: () => void;
}

type DevicesView = "overview" | "relay";

function formatTimeShort(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatRelayHost(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  return trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

export function DevicesSettingsTab({ onClose }: DevicesSettingsTabProps) {
  const [status, setStatus] = useState<RelayStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [savedFlash, setSavedFlash] = useState(false);

  const [view, setView] = useState<DevicesView>("overview");
  const [enableAfterSave, setEnableAfterSave] = useState(false);

  const [relayUrl, setRelayUrl] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [enabled, setEnabled] = useState(false);

  const [pairing, setPairing] = useState<RelayActivePairing | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"" | "url" | "cmd" | "fp">("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const relayInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  const applyStatus = useCallback((st: RelayStatusView, syncInputs: boolean) => {
    setStatus(st);
    if (syncInputs) {
      setRelayUrl(st.relayUrl || "");
      setDeviceName(st.deviceName || "");
      setEnabled(Boolean(st.enabled));
    }
  }, []);

  const load = useCallback(
    async (syncInputs: boolean) => {
      try {
        const st = await api.getRelayStatus();
        applyStatus(st, syncInputs);
        setError("");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [applyStatus],
  );

  useEffect(() => {
    void load(true);
    return subscribeGlobalEvents({
      onRelayStatusUpdated: (st) => {
        setStatus(st);
        setEnabled(Boolean(st.enabled));
      },
      onRelayClientPaired: (client) => {
        setPairing(null);
        setNotice(`已配对新设备：${client.name || "手机浏览器"}`);
        void load(false);
      },
    });
  }, [load]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  // Countdown tick while pairing QR is open
  useEffect(() => {
    if (!pairing) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pairing]);

  // Focus relay URL input when pushed into subpage without an existing URL
  useEffect(() => {
    if (view === "relay" && !relayUrl.trim()) {
      const id = window.requestAnimationFrame(() => relayInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [view, relayUrl]);

  const remainingSec = useMemo(() => {
    if (!pairing) return 0;
    const exp = Date.parse(pairing.expiresAt);
    if (Number.isNaN(exp)) return 0;
    return Math.max(0, Math.floor((exp - nowMs) / 1000));
  }, [pairing, nowMs]);

  const qrDataUrl = useMemo(() => {
    if (!pairing?.qrSvg) return "";
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}`;
  }, [pairing]);

  const hasRelayChanges = useMemo(() => {
    if (!status) return false;
    return (
      relayUrl.trim() !== (status.relayUrl || "").trim() ||
      deviceName.trim() !== (status.deviceName || "").trim() ||
      tokenInput.trim() !== ""
    );
  }, [status, relayUrl, deviceName, tokenInput]);

  const triggerSavedFlash = useCallback(() => {
    setSavedFlash(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      setSavedFlash(false);
      savedTimerRef.current = null;
    }, 1800);
  }, []);

  const saveConfig = async (overrides?: {
    enabled?: boolean;
    clearToken?: boolean;
    silentNotice?: boolean;
  }): Promise<boolean> => {
    setSaving(true);
    setError("");
    if (!overrides?.silentNotice) setNotice("");
    try {
      const nextEnabled = overrides?.enabled ?? enabled;
      const st = await api.updateRelayConfig({
        enabled: nextEnabled,
        relayUrl: relayUrl.trim(),
        deviceName: deviceName.trim(),
        token: overrides?.clearToken ? undefined : tokenInput.trim() || undefined,
        clearToken: overrides?.clearToken,
      });
      applyStatus(st, true);
      setTokenInput("");
      setEnableAfterSave(false);
      triggerSavedFlash();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const openRelaySubpage = (intentEnable = false) => {
    setError("");
    setNotice("");
    setEnableAfterSave(intentEnable);
    setView("relay");
  };

  const handleBackToOverview = () => {
    setError("");
    setEnableAfterSave(false);
    // Reset unsaved draft fields back to persisted status when leaving subpage
    if (status) {
      setRelayUrl(status.relayUrl || "");
      setDeviceName(status.deviceName || "");
      setTokenInput("");
    }
    setView("overview");
  };

  const handleToggleEnabled = async () => {
    const next = !enabled;
    const savedUrl = (status?.relayUrl || relayUrl).trim();
    if (next && !savedUrl) {
      openRelaySubpage(true);
      return;
    }
    setEnabled(next);
    await saveConfig({ enabled: next, silentNotice: true });
  };

  const handleCommitInlineName = async () => {
    if (!status || saving) return;
    const trimmed = deviceName.trim();
    if (!trimmed) {
      setDeviceName(status.deviceName || "");
      return;
    }
    if (trimmed === (status.deviceName || "").trim()) return;
    await saveConfig({ silentNotice: true });
  };

  const handleStartPair = async () => {
    const activeUrl = (status?.relayUrl || relayUrl).trim();
    if (!activeUrl) {
      openRelaySubpage(true);
      return;
    }
    setPairingBusy(true);
    setError("");
    setNotice("");
    try {
      if (
        !status ||
        status.relayUrl !== relayUrl.trim() ||
        status.deviceName !== deviceName.trim() ||
        tokenInput.trim() !== "" ||
        !status.enabled
      ) {
        const st = await api.updateRelayConfig({
          enabled: true,
          relayUrl: activeUrl,
          deviceName: deviceName.trim(),
          token: tokenInput.trim() || undefined,
        });
        applyStatus(st, true);
        setTokenInput("");
      }
      const p = await api.createRelayPairing();
      setNowMs(Date.now());
      setPairing(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPairingBusy(false);
    }
  };

  const handleRevoke = async (clientId: string) => {
    setRevokingId(clientId);
    setError("");
    try {
      const st = await api.revokeRelayClient(clientId);
      setStatus(st);
      setNotice("已吊销该设备的访问权限");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRevokingId(null);
    }
  };

  const handleCopyText = async (text: string, which: "url" | "cmd" | "fp") => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(which);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey("");
        copyTimerRef.current = null;
      }, 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleRelaySubpageSave = async () => {
    const wantEnable = enableAfterSave && Boolean(relayUrl.trim());
    const ok = await saveConfig({ enabled: wantEnable ? true : undefined });
    if (ok && wantEnable) {
      setView("overview");
    }
  };

  const deployCmd = `clowder relay --addr 127.0.0.1:8787 --token "你的入网口令"`;
  const clients = status?.clients ?? [];
  const configuredUrl = (status?.relayUrl || "").trim();
  const hostRelayLabel = formatRelayHost(configuredUrl) || "尚未配置中继服务器";
  const hasConfiguredRelay = Boolean(configuredUrl);

  const connPill = status && (
    <span
      className={`devices-conn-pill${status.connected ? " is-online" : status.enabled ? " is-warn" : ""}`}
    >
      <span className="devices-conn-dot" />
      {status.connected ? "已连接" : status.enabled ? "重连中" : "未启用"}
    </span>
  );

  if (view === "relay") {
    const canSubmitSub =
      !saving && !loading && (hasRelayChanges || (enableAfterSave && Boolean(relayUrl.trim())));
    return (
      <>
        <div className="settings-head">
          <div className="devices-head-left">
            <button
              type="button"
              className="devices-back-btn"
              onClick={handleBackToOverview}
            >
              <ChevronLeft size={15} />
              <span>远程设备</span>
            </button>
            <span className="devices-crumb-sep">/</span>
            <h3 className="devices-head-title">中继与部署</h3>
          </div>
          <div className="devices-head-right">
            {canSubmitSub && (
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() => void handleRelaySubpageSave()}
              >
                {saving ? "保存中…" : enableAfterSave ? "保存并启用" : "保存"}
              </button>
            )}
            {!canSubmitSub && savedFlash && (
              <span className="devices-saved-pill">
                <Check size={12} />
                <span>已保存</span>
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭设置"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="devices-wrap">
          <div className="devices-scroll">
            {error && <div className="devices-alert is-err">{error}</div>}
            {enableAfterSave && !relayUrl.trim() && (
              <div className="devices-alert is-info">
                先填写中继服务器地址，保存后将自动开启远程互联。
              </div>
            )}

            <div className="devices-sec-head">
              <span>中继服务器</span>
              <span className="devices-sec-meta">本机主动出站，无需公网 IP</span>
            </div>

            <div className="inset-group">
              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">中继地址</span>
                </div>
                <input
                  ref={relayInputRef}
                  type="url"
                  className="devices-seamless-input is-mono"
                  placeholder="https://relay.example.com"
                  value={relayUrl}
                  onChange={(e) => setRelayUrl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canSubmitSub) {
                      e.preventDefault();
                      void handleRelaySubpageSave();
                    }
                  }}
                />
              </div>

              <div className="inset-div" />

              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">入网口令</span>
                  <span className="devices-row-hint">
                    {status?.hasToken ? "已设" : "选填"}
                  </span>
                </div>
                <div className="devices-ctrl-inline">
                  <input
                    type="password"
                    className="devices-seamless-input"
                    placeholder={
                      status?.hasToken ? "••••••••（留空不变）" : "与服务端 --token 一致"
                    }
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && canSubmitSub) {
                        e.preventDefault();
                        void handleRelaySubpageSave();
                      }
                    }}
                  />
                  {status?.hasToken && (
                    <button
                      type="button"
                      className="devices-inline-btn"
                      disabled={saving}
                      onClick={() => void saveConfig({ clearToken: true })}
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="devices-sec-head">
              <span>本机身份</span>
              <span className="devices-e2ee-badge">
                <Lock size={11} />
                <span>端到端加密（中继零明文）</span>
              </span>
            </div>

            <div className="inset-group">
              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">本机显示名称</span>
                  <span className="devices-row-hint">手机端设备轨显示</span>
                </div>
                <input
                  type="text"
                  className="devices-seamless-input"
                  placeholder="例如 Mac Mini"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canSubmitSub) {
                      e.preventDefault();
                      void handleRelaySubpageSave();
                    }
                  }}
                />
              </div>

              <div className="inset-div" />

              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">公钥指纹</span>
                  <span className="devices-row-hint">ECDSA P-256</span>
                </div>
                <button
                  type="button"
                  className="devices-fp-chip"
                  disabled={!status?.fingerprint}
                  title="点击复制完整设备公钥指纹"
                  onClick={() => void handleCopyText(status?.fingerprint || "", "fp")}
                >
                  {copiedKey === "fp" ? <Check size={12} /> : <Copy size={12} />}
                  <span>
                    {copiedKey === "fp" ? "已复制" : status?.fingerprint || "—"}
                  </span>
                </button>
              </div>
            </div>

            <div className="devices-sec-head">
              <span>服务端部署命令</span>
              <span className="devices-sec-meta">Linux 单二进制 + HTTPS 反代</span>
            </div>

            <div className="inset-group devices-deploy-card">
              <div className="devices-cmd-row">
                <code className="devices-cmd-code">{deployCmd}</code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleCopyText(deployCmd, "cmd")}
                >
                  {copiedKey === "cmd" ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === "cmd" ? "已复制" : "复制"}</span>
                </button>
              </div>
              <div className="devices-deploy-note">
                在公网服务器运行同版本二进制，再由 Nginx / Caddy 反代 HTTPS（含 WebSocket Upgrade）即可。
              </div>
            </div>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="settings-head">
        <div className="devices-head-left">
          <h3 className="devices-head-title">远程设备</h3>
          {connPill}
        </div>
        <div className="devices-head-right">
          {savedFlash && (
            <span className="devices-saved-pill">
              <Check size={12} />
              <span>已保存</span>
            </span>
          )}
          {(clients.length > 0 || pairing) && (
            <button
              type="button"
              className={`btn btn-sm${pairing ? " subtle" : " primary"}`}
              disabled={pairingBusy || loading || (!pairing && !hasConfiguredRelay)}
              title={
                !pairing && !hasConfiguredRelay
                  ? "请先在「配置中继」中填写中继服务器地址"
                  : undefined
              }
              onClick={() => {
                if (pairing) {
                  setPairing(null);
                } else {
                  void handleStartPair();
                }
              }}
            >
              <QrCode size={13} />
              <span>{pairing ? "收起二维码" : pairingBusy ? "生成中…" : "配对手机"}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭设置"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="devices-wrap">
        <div className="devices-scroll">
          {error && <div className="devices-alert is-err">{error}</div>}
          {notice && <div className="devices-alert is-ok">{notice}</div>}
          {status?.enabled && !status.connected && status.lastError && (
            <div className="devices-alert is-warn">
              <span className="devices-alert-text">
                中继连接异常：{status.lastError}
              </span>
              <button
                type="button"
                className="devices-alert-action"
                onClick={() => openRelaySubpage(false)}
              >
                检查配置
              </button>
            </div>
          )}

          <div className="devices-host-card">
            <div className="devices-host-left">
              <span className="devices-host-ico">
                <Laptop size={17} />
              </span>
              <div className="devices-host-txt">
                <input
                  type="text"
                  className="devices-host-name"
                  value={deviceName}
                  placeholder="本机名称"
                  disabled={loading}
                  aria-label="本机显示名称"
                  title="点击直接修改本机在手机端显示的名称"
                  onChange={(e) => setDeviceName(e.target.value)}
                  onBlur={() => void handleCommitInlineName()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    } else if (e.key === "Escape" && status) {
                      setDeviceName(status.deviceName || "");
                      e.currentTarget.blur();
                    }
                  }}
                />
                <div className="devices-host-sub">
                  <span className="devices-host-relay" title={configuredUrl || undefined}>
                    {hostRelayLabel}
                  </span>
                  {status?.fingerprint && (
                    <>
                      <span className="devices-host-sep">·</span>
                      <button
                        type="button"
                        className="devices-host-fp"
                        title="点击复制本机 ECDSA P-256 公钥指纹"
                        onClick={() => void handleCopyText(status.fingerprint, "fp")}
                      >
                        {copiedKey === "fp" ? "已复制指纹" : `指纹 ${status.fingerprint}`}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="devices-host-right">
              <button
                type="button"
                className={`devices-config-btn${hasConfiguredRelay ? "" : " is-needed"}`}
                onClick={() => openRelaySubpage(false)}
              >
                <span>{hasConfiguredRelay ? "中继设置" : "配置中继"}</span>
                <ChevronRight size={14} />
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label="启用远程互联"
                className={`devices-switch${enabled ? " is-on" : ""}`}
                disabled={saving || loading}
                onClick={() => void handleToggleEnabled()}
              >
                <span className="devices-switch-thumb" />
              </button>
            </div>
          </div>

          {pairing && (
            <div className="devices-pair-card">
              <div className="devices-qr-box">
                {qrDataUrl && <img src={qrDataUrl} alt="手机配对二维码" />}
              </div>
              <div className="devices-pair-info">
                <div className="devices-pair-title">
                  <span>手机扫码配对</span>
                  <span
                    className={`devices-pair-timer${remainingSec === 0 ? " is-expired" : ""}`}
                  >
                    {remainingSec > 0
                      ? `${String(Math.floor(remainingSec / 60)).padStart(2, "0")}:${String(remainingSec % 60).padStart(2, "0")}`
                      : "已过期"}
                  </span>
                </div>
                <p className="devices-pair-desc">
                  配对密钥仅留在链接 <code>#pair=</code> 锚点内，中继服务器全程不可见。
                  {remainingSec > 0 ? "扫码后自动生效。" : "请点刷新重新生成。"}
                </p>
                <div className="devices-pair-btns">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopyText(pairing.url, "url")}
                  >
                    {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === "url" ? "已复制链接" : "复制链接"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn ghost btn-sm"
                    disabled={pairingBusy}
                    onClick={() => void handleStartPair()}
                  >
                    <RefreshCw
                      size={12}
                      className={pairingBusy ? "is-spinning" : undefined}
                    />
                    <span>刷新</span>
                  </button>
                  <button
                    type="button"
                    className="btn ghost btn-sm"
                    onClick={() => setPairing(null)}
                  >
                    收起
                  </button>
                </div>
              </div>
            </div>
          )}

          {loading ? (
            <div className="devices-loading">正在读取远程设备状态…</div>
          ) : clients.length > 0 ? (
            <>
              <div className="devices-sec-head">
                <span>已配对手机</span>
                <span className="devices-sec-meta">{clients.length} 台</span>
              </div>
              <div className="inset-group">
                {clients.map((c, idx) => (
                  <div key={c.clientId}>
                    {idx > 0 && <div className="inset-div" />}
                    <div className="devices-client-row">
                      <div className="devices-client-left">
                        <span className="devices-client-ico">
                          <Smartphone size={14} />
                        </span>
                        <div className="devices-client-text">
                          <span className="devices-client-name">
                            {c.name || "手机浏览器"}
                          </span>
                          <span className="devices-client-meta">
                            {c.clientId.toUpperCase()}
                            {c.lastSeenAt
                              ? ` · 最近连接 ${formatTimeShort(c.lastSeenAt)}`
                              : ""}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="icon-btn devices-revoke-btn"
                        title="吊销此设备权限"
                        aria-label={`吊销 ${c.name || "手机浏览器"} 权限`}
                        disabled={revokingId === c.clientId}
                        onClick={() => void handleRevoke(c.clientId)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            !pairing && (
              <div className="devices-empty-stage">
                <span className="devices-empty-ico">
                  <Smartphone size={18} />
                </span>
                <div className="devices-empty-title">
                  {hasConfiguredRelay
                    ? "还没有已配对的手机"
                    : "用手机远程接管本机猫咖"}
                </div>
                <div className="devices-empty-desc">
                  {hasConfiguredRelay
                    ? "生成一个一次性配对二维码，手机浏览器扫码即可端到端加密直连这台电脑。"
                    : "先填好你的中继域名并开启远程互联，再扫码绑定手机；全程端到端加密，无需公网 IP。"}
                </div>
                <div className="devices-empty-actions">
                  {hasConfiguredRelay ? (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={pairingBusy}
                      onClick={() => void handleStartPair()}
                    >
                      <QrCode size={14} />
                      <span>{pairingBusy ? "生成中…" : "生成配对二维码"}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => openRelaySubpage(true)}
                    >
                      <span>配置中继服务器</span>
                    </button>
                  )}
                </div>
              </div>
            )
          )}
        </div>

        <div className="devices-foot">
          <span className="devices-e2ee-foot">
            <Lock size={12} />
            <span>端到端加密 · 中继服务器零明文</span>
          </span>
          <button
            type="button"
            className="devices-foot-link"
            onClick={() => openRelaySubpage(false)}
          >
            <span>部署命令与指纹</span>
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </>
  );
}
