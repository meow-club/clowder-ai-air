import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Laptop,
  Lock,
  Pencil,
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
  type Locale,
  type RelayActivePairing,
  type RelayStatusView,
} from "../lib/api";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import "./DevicesSettingsTab.css";

interface DevicesSettingsTabProps {
  onClose: () => void;
}

type DevicesView = "overview" | "relay";
type RelayMode = "official" | "custom";

const FALLBACK_OFFICIAL_RELAY_URL = "https://clowder.shrc.babelgo.cn";

function formatTimeShort(iso?: string, locale?: Locale): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(formatLocaleTag(locale), {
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
  const { L, resolvedLocale } = useI18n();
  const [status, setStatus] = useState<RelayStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const [editingClientName, setEditingClientName] = useState("");
  const [renamingClientId, setRenamingClientId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [savedFlash, setSavedFlash] = useState(false);

  const [view, setView] = useState<DevicesView>("overview");

  const [relayMode, setRelayMode] = useState<RelayMode>("official");
  const [customRelayUrl, setCustomRelayUrl] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [enabled, setEnabled] = useState(false);

  const [pairing, setPairing] = useState<RelayActivePairing | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"" | "url" | "cmd" | "fp">("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const relayInputRef = useRef<HTMLInputElement>(null);
  const clientInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const cancelClientRenameRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  const applyStatus = useCallback((st: RelayStatusView, syncInputs: boolean) => {
    setStatus(st);
    if (syncInputs) {
      setRelayMode(st.usingCustom ? "custom" : "official");
      setCustomRelayUrl(st.customRelayUrl || "");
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
        setNotice(
          L(
            `已配对新设备：${client.name || "手机浏览器"}`,
            `Paired new device: ${client.name || "Mobile browser"}`,
          ),
        );
        void load(false);
      },
    });
  }, [L, load]);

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

  // Focus custom URL input when switching to custom mode without an existing custom URL
  useEffect(() => {
    if (view === "relay" && relayMode === "custom" && !customRelayUrl.trim()) {
      const id = window.requestAnimationFrame(() => relayInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [view, relayMode, customRelayUrl]);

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
    const persistedMode: RelayMode = status.usingCustom ? "custom" : "official";
    if (relayMode !== persistedMode) return true;
    if (deviceName.trim() !== (status.deviceName || "").trim()) return true;
    if (relayMode === "custom") {
      if (customRelayUrl.trim() !== (status.customRelayUrl || "").trim()) return true;
      if (tokenInput.trim() !== "") return true;
    }
    return false;
  }, [status, relayMode, customRelayUrl, deviceName, tokenInput]);

  const triggerSavedFlash = useCallback(() => {
    setSavedFlash(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      setSavedFlash(false);
      savedTimerRef.current = null;
    }, 1800);
  }, []);

  const saveSubpageConfig = async (opts?: { clearToken?: boolean }): Promise<boolean> => {
    if (relayMode === "custom" && !customRelayUrl.trim()) {
      setError(L("请填写自定义中继服务器地址", "Please enter a custom relay server URL"));
      return false;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const patch =
        relayMode === "official"
          ? {
              relayUrl: "",
              clearToken: status?.usingCustom ? true : undefined,
              deviceName: deviceName.trim(),
            }
          : {
              relayUrl: customRelayUrl.trim(),
              deviceName: deviceName.trim(),
              token: opts?.clearToken ? undefined : tokenInput.trim() || undefined,
              clearToken: opts?.clearToken,
            };
      const st = await api.updateRelayConfig(patch);
      if (st.relayUrl !== status?.relayUrl || st.usingCustom !== status?.usingCustom) {
        setPairing(null);
      }
      applyStatus(st, true);
      setTokenInput("");
      triggerSavedFlash();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const openRelaySubpage = () => {
    setError("");
    setNotice("");
    if (status) {
      setRelayMode(status.usingCustom ? "custom" : "official");
      setCustomRelayUrl(status.customRelayUrl || "");
      setDeviceName(status.deviceName || "");
      setTokenInput("");
    }
    setView("relay");
  };

  const handleBackToOverview = () => {
    setError("");
    if (status) {
      setRelayMode(status.usingCustom ? "custom" : "official");
      setCustomRelayUrl(status.customRelayUrl || "");
      setDeviceName(status.deviceName || "");
      setTokenInput("");
    }
    setView("overview");
  };

  const handleToggleEnabled = async () => {
    const next = !enabled;
    setEnabled(next);
    setSaving(true);
    setError("");
    try {
      const st = await api.updateRelayConfig({ enabled: next });
      applyStatus(st, true);
      triggerSavedFlash();
    } catch (e) {
      setEnabled(!next);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleCommitInlineName = async () => {
    if (!status || saving) return;
    const trimmed = deviceName.trim();
    if (!trimmed) {
      setDeviceName(status.deviceName || "");
      return;
    }
    if (trimmed === (status.deviceName || "").trim()) return;
    setSaving(true);
    setError("");
    try {
      const st = await api.updateRelayConfig({ deviceName: trimmed });
      applyStatus(st, true);
      triggerSavedFlash();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleStartPair = async () => {
    setPairingBusy(true);
    setError("");
    setNotice("");
    try {
      const trimmedName = deviceName.trim();
      const needUpdate =
        !status ||
        !status.enabled ||
        (trimmedName !== "" && trimmedName !== (status.deviceName || "").trim());
      if (needUpdate) {
        const st = await api.updateRelayConfig({
          enabled: true,
          deviceName: trimmedName || undefined,
        });
        applyStatus(st, true);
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

  const handleCommitClientName = async (clientId: string, originalName: string) => {
    if (cancelClientRenameRef.current) {
      cancelClientRenameRef.current = false;
      setEditingClientId(null);
      setEditingClientName("");
      return;
    }
    const trimmed = editingClientName.trim();
    setEditingClientId(null);
    setEditingClientName("");
    if (!trimmed || trimmed === (originalName || "").trim() || renamingClientId === clientId) {
      return;
    }
    setRenamingClientId(clientId);
    setError("");
    try {
      const st = await api.renameRelayClient(clientId, trimmed);
      setStatus(st);
      triggerSavedFlash();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRenamingClientId(null);
    }
  };

  const handleRevoke = async (clientId: string) => {
    setRevokingId(clientId);
    setError("");
    try {
      const st = await api.revokeRelayClient(clientId);
      setStatus(st);
      setNotice(L("已吊销该设备的访问权限", "Revoked device access"));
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

  const deployCmd = L(
    `clowder relay --addr 127.0.0.1:8787 --token "你的入网口令"`,
    `clowder relay --addr 127.0.0.1:8787 --token "your-access-token"`,
  );
  const clients = status?.clients ?? [];
  const defaultRelayUrl = status?.defaultRelayUrl || FALLBACK_OFFICIAL_RELAY_URL;
  const effectiveUrl = (status?.relayUrl || defaultRelayUrl).trim();
  const usingCustom = Boolean(status?.usingCustom);
  const hostRelayLabel = usingCustom
    ? L(`自定义 · ${formatRelayHost(effectiveUrl)}`, `Custom · ${formatRelayHost(effectiveUrl)}`)
    : L("官方中继", "Official relay");

  const connPill = status && (
    <span
      className={`devices-conn-pill${status.connected ? " is-online" : status.enabled ? " is-warn" : ""}`}
    >
      <span className="devices-conn-dot" />
      {status.connected
        ? L("已连接", "Connected")
        : status.enabled
          ? L("重连中", "Reconnecting")
          : L("未启用", "Disabled")}
    </span>
  );

  if (view === "relay") {
    const customMissing = relayMode === "custom" && !customRelayUrl.trim();
    const canSubmitSub = !saving && !loading && hasRelayChanges && !customMissing;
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
              <span>{L("远程设备", "Remote Devices")}</span>
            </button>
            <span className="devices-crumb-sep">/</span>
            <h3 className="devices-head-title">{L("中继设置", "Relay Settings")}</h3>
          </div>
          <div className="devices-head-right">
            {canSubmitSub && (
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() => void saveSubpageConfig()}
              >
                {saving ? L("保存中…", "Saving…") : L("保存", "Save")}
              </button>
            )}
            {!canSubmitSub && savedFlash && (
              <span className="devices-saved-pill">
                <Check size={12} />
                <span>{L("已保存", "Saved")}</span>
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label={L("关闭设置", "Close settings")}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="devices-wrap">
          <div className="devices-scroll">
            {error && <div className="devices-alert is-err">{error}</div>}

            <div className="devices-sec-head">
              <span>{L("中继服务器", "Relay Server")}</span>
              <span className="devices-sec-meta">{L("本机主动出站，无需公网 IP", "Outbound from this host — no public IP needed")}</span>
            </div>

            <div className="inset-group">
              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">{L("中继模式", "Relay mode")}</span>
                </div>
                <div className="devices-seg" role="radiogroup" aria-label={L("中继模式", "Relay mode")}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={relayMode === "official"}
                    className={`devices-seg-btn${relayMode === "official" ? " is-active" : ""}`}
                    onClick={() => {
                      setError("");
                      setRelayMode("official");
                    }}
                  >
                    {L("官方中继", "Official")}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={relayMode === "custom"}
                    className={`devices-seg-btn${relayMode === "custom" ? " is-active" : ""}`}
                    onClick={() => {
                      setError("");
                      setRelayMode("custom");
                    }}
                  >
                    {L("自定义", "Custom")}
                  </button>
                </div>
              </div>

              <div className="inset-div" />

              {relayMode === "official" ? (
                <div className="devices-inset-row">
                  <div className="devices-row-copy">
                    <span className="devices-row-title">{L("官方地址", "Official host")}</span>
                    <span className="devices-row-hint">{L("开箱即用，零配置", "Ready out of the box")}</span>
                  </div>
                  <span className="devices-readonly-val" title={defaultRelayUrl}>
                    {formatRelayHost(defaultRelayUrl)}
                  </span>
                </div>
              ) : (
                <>
                  <div className="devices-inset-row">
                    <div className="devices-row-copy">
                      <span className="devices-row-title">{L("中继地址", "Relay URL")}</span>
                    </div>
                    <input
                      ref={relayInputRef}
                      type="url"
                      className="devices-seamless-input is-mono"
                      placeholder="https://relay.example.com"
                      value={customRelayUrl}
                      onChange={(e) => setCustomRelayUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && canSubmitSub) {
                          e.preventDefault();
                          void saveSubpageConfig();
                        }
                      }}
                    />
                  </div>

                  <div className="inset-div" />

                  <div className="devices-inset-row">
                    <div className="devices-row-copy">
                      <span className="devices-row-title">{L("入网口令", "Access token")}</span>
                      <span className="devices-row-hint">
                        {status?.usingCustom && status?.hasToken
                          ? L("已设", "Set")
                          : L("选填", "Optional")}
                      </span>
                    </div>
                    <div className="devices-ctrl-inline">
                      <input
                        type="password"
                        className="devices-seamless-input"
                        placeholder={
                          status?.usingCustom && status?.hasToken
                            ? L("••••••••（留空不变）", "•••••••• (leave blank to keep)")
                            : L("与服务端 --token 一致", "Matches server --token")
                        }
                        value={tokenInput}
                        onChange={(e) => setTokenInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && canSubmitSub) {
                            e.preventDefault();
                            void saveSubpageConfig();
                          }
                        }}
                      />
                      {status?.usingCustom && status?.hasToken && (
                        <button
                          type="button"
                          className="devices-inline-btn"
                          disabled={saving}
                          onClick={() => void saveSubpageConfig({ clearToken: true })}
                        >
                          {L("清除", "Clear")}
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="devices-sec-head">
              <span>{L("本机身份", "Host Identity")}</span>
              <span className="devices-e2ee-badge">
                <Lock size={11} />
                <span>{L("端到端加密（中继零明文）", "End-to-end encrypted (zero-knowledge relay)")}</span>
              </span>
            </div>

            <div className="inset-group">
              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">{L("本机显示名称", "Host display name")}</span>
                  <span className="devices-row-hint">{L("手机端设备轨显示", "Shown in the mobile device switcher")}</span>
                </div>
                <input
                  type="text"
                  className="devices-seamless-input"
                  placeholder={L("例如 Mac Mini", "e.g., Mac Mini")}
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && canSubmitSub) {
                      e.preventDefault();
                      void saveSubpageConfig();
                    }
                  }}
                />
              </div>

              <div className="inset-div" />

              <div className="devices-inset-row">
                <div className="devices-row-copy">
                  <span className="devices-row-title">{L("公钥指纹", "Public key fingerprint")}</span>
                  <span className="devices-row-hint">ECDSA P-256</span>
                </div>
                <button
                  type="button"
                  className="devices-fp-chip"
                  disabled={!status?.fingerprint}
                  title={L("点击复制完整设备公钥指纹", "Click to copy full device public key fingerprint")}
                  onClick={() => void handleCopyText(status?.fingerprint || "", "fp")}
                >
                  {copiedKey === "fp" ? <Check size={12} /> : <Copy size={12} />}
                  <span>
                    {copiedKey === "fp" ? L("已复制", "Copied") : status?.fingerprint || "—"}
                  </span>
                </button>
              </div>
            </div>

            {relayMode === "custom" && (
              <>
                <div className="devices-sec-head">
                  <span>{L("自建中继部署命令", "Self-hosted Relay Command")}</span>
                  <span className="devices-sec-meta">{L("Linux 单二进制 + HTTPS 反代", "Single Linux binary + HTTPS reverse proxy")}</span>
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
                      <span>{copiedKey === "cmd" ? L("已复制", "Copied") : L("复制", "Copy")}</span>
                    </button>
                  </div>
                  <div className="devices-deploy-note">
                    {L(
                      "在公网服务器运行同版本二进制，再由 Nginx / Caddy 反代 HTTPS（含 WebSocket Upgrade）即可。",
                      "Run the same binary on a public server behind Nginx or Caddy with HTTPS and WebSocket Upgrade enabled.",
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="settings-head">
        <div className="devices-head-left">
          <h3 className="devices-head-title">{L("远程设备", "Remote Devices")}</h3>
          {connPill}
        </div>
        <div className="devices-head-right">
          {savedFlash && (
            <span className="devices-saved-pill">
              <Check size={12} />
              <span>{L("已保存", "Saved")}</span>
            </span>
          )}
          {(clients.length > 0 || pairing) && (
            <button
              type="button"
              className={`btn btn-sm${pairing ? " subtle" : " primary"}`}
              disabled={pairingBusy || loading}
              onClick={() => {
                if (pairing) {
                  setPairing(null);
                } else {
                  void handleStartPair();
                }
              }}
            >
              <QrCode size={13} />
              <span>
                {pairing
                  ? L("收起二维码", "Hide QR")
                  : pairingBusy
                    ? L("生成中…", "Generating…")
                    : L("配对手机", "Pair phone")}
              </span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={L("关闭设置", "Close settings")}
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
                {L(`中继连接异常：${status.lastError}`, `Relay connection error: ${status.lastError}`)}
              </span>
              <button
                type="button"
                className="devices-alert-action"
                onClick={openRelaySubpage}
              >
                {L("中继设置", "Relay settings")}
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
                  placeholder={L("本机名称", "Host name")}
                  disabled={loading}
                  aria-label={L("本机显示名称", "Host display name")}
                  title={L("点击直接修改本机在手机端显示的名称", "Click to edit how this host appears on your phone")}
                  onChange={(e) => setDeviceName(e.target.value)}
                  onBlur={() => void handleCommitInlineName()}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    } else if (e.key === "Escape" && status) {
                      setDeviceName(status.deviceName || "");
                      e.currentTarget.blur();
                    }
                  }}
                />
                <div className="devices-host-sub">
                  <span className="devices-host-relay" title={effectiveUrl || undefined}>
                    {hostRelayLabel}
                  </span>
                  {status?.fingerprint && (
                    <>
                      <span className="devices-host-sep">·</span>
                      <button
                        type="button"
                        className="devices-host-fp"
                        title={L("点击复制本机 ECDSA P-256 公钥指纹", "Click to copy host ECDSA P-256 fingerprint")}
                        onClick={() => void handleCopyText(status.fingerprint, "fp")}
                      >
                        {copiedKey === "fp"
                          ? L("已复制指纹", "Fingerprint copied")
                          : L(`指纹 ${status.fingerprint}`, `Fingerprint ${status.fingerprint}`)}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="devices-host-right">
              <button
                type="button"
                className="devices-config-btn"
                onClick={openRelaySubpage}
              >
                <span>{L("中继设置", "Relay settings")}</span>
                <ChevronRight size={14} />
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label={L("启用远程互联", "Enable remote access")}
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
                {qrDataUrl && <img src={qrDataUrl} alt={L("手机配对二维码", "Phone pairing QR code")} />}
              </div>
              <div className="devices-pair-info">
                <div className="devices-pair-title">
                  <span>{L("手机扫码配对", "Scan with your phone")}</span>
                  <span
                    className={`devices-pair-timer${remainingSec === 0 ? " is-expired" : ""}`}
                  >
                    {remainingSec > 0
                      ? `${String(Math.floor(remainingSec / 60)).padStart(2, "0")}:${String(remainingSec % 60).padStart(2, "0")}`
                      : L("已过期", "Expired")}
                  </span>
                </div>
                <p className="devices-pair-desc">
                  {L("配对密钥仅留在链接", "The pairing key stays inside the")}{" "}
                  <code>#pair=</code>{" "}
                  {L("锚点内，中继服务器全程不可见。", "URL fragment and is never sent to the relay.")}{" "}
                  {remainingSec > 0
                    ? L("扫码后自动生效。", "Connects automatically once scanned.")
                    : L("请点刷新重新生成。", "Click Refresh to generate a new code.")}
                </p>
                <div className="devices-pair-btns">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleCopyText(pairing.url, "url")}
                  >
                    {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === "url" ? L("已复制链接", "Link copied") : L("复制链接", "Copy link")}</span>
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
                    <span>{L("刷新", "Refresh")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn ghost btn-sm"
                    onClick={() => setPairing(null)}
                  >
                    {L("收起", "Hide")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {loading ? (
            <div className="devices-loading">{L("正在读取远程设备状态…", "Loading remote device status…")}</div>
          ) : clients.length > 0 ? (
            <>
              <div className="devices-sec-head">
                <span>{L("已配对手机", "Paired Phones")}</span>
                <span className="devices-sec-meta">
                  {L(`${clients.length} 台`, `${clients.length}`)}
                </span>
              </div>
              <div className="inset-group">
                {clients.map((c, idx) => {
                  const isEditing = editingClientId === c.clientId;
                  const isBusy =
                    renamingClientId === c.clientId || revokingId === c.clientId;
                  const displayName = c.name || L("手机浏览器", "Mobile browser");
                  return (
                    <div key={c.clientId}>
                      {idx > 0 && <div className="inset-div" />}
                      <div className="devices-client-row">
                        <div className="devices-client-left">
                          <span className="devices-client-ico">
                            <Smartphone size={14} />
                          </span>
                          <div className="devices-client-text">
                            <input
                              ref={(el) => {
                                clientInputRefs.current[c.clientId] = el;
                              }}
                              type="text"
                              className="devices-client-name"
                              value={isEditing ? editingClientName : displayName}
                              placeholder={L("手机名称", "Phone name")}
                              maxLength={60}
                              disabled={isBusy}
                              aria-label={L(`设备 ${displayName} 的名称`, `Name for ${displayName}`)}
                              title={L("点击直接修改设备名称", "Click to rename device")}
                              onFocus={() => {
                                cancelClientRenameRef.current = false;
                                setEditingClientId(c.clientId);
                                setEditingClientName(displayName);
                              }}
                              onChange={(e) => setEditingClientName(e.target.value)}
                              onBlur={() =>
                                void handleCommitClientName(c.clientId, c.name || "")
                              }
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing) return;
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                } else if (e.key === "Escape") {
                                  cancelClientRenameRef.current = true;
                                  setEditingClientId(null);
                                  setEditingClientName("");
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                            <span className="devices-client-meta">
                              {c.clientId.toUpperCase()}
                              {c.lastSeenAt
                                ? L(
                                    ` · 最近连接 ${formatTimeShort(c.lastSeenAt, resolvedLocale)}`,
                                    ` · Last seen ${formatTimeShort(c.lastSeenAt, resolvedLocale)}`,
                                  )
                                : ""}
                            </span>
                          </div>
                        </div>
                        <div className="devices-client-actions">
                          <button
                            type="button"
                            className="icon-btn devices-rename-btn"
                            title={L("重命名设备", "Rename device")}
                            aria-label={L(`重命名 ${displayName}`, `Rename ${displayName}`)}
                            disabled={isBusy}
                            onClick={() => {
                              const input = clientInputRefs.current[c.clientId];
                              if (input) {
                                input.focus();
                                input.select();
                              }
                            }}
                          >
                            <Pencil size={13} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn devices-revoke-btn"
                            title={L("吊销此设备权限", "Revoke device access")}
                            aria-label={L(`吊销 ${displayName} 权限`, `Revoke access for ${displayName}`)}
                            disabled={isBusy}
                            onClick={() => void handleRevoke(c.clientId)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            !pairing && (
              <div className="devices-empty-stage">
                <span className="devices-empty-ico">
                  <Smartphone size={18} />
                </span>
                <div className="devices-empty-title">{L("用手机远程接管本机猫咖", "Control Clowder remotely from your phone")}</div>
                <div className="devices-empty-desc">
                  {L(
                    "点击下方生成一次性配对二维码，手机扫码即可经官方中继端到端加密直连这台电脑，无需额外配置。",
                    "Generate a one-time pairing QR code below to connect your phone directly over an end-to-end encrypted relay with zero setup.",
                  )}
                </div>
                <div className="devices-empty-actions">
                  <button
                    type="button"
                    className="btn primary"
                    disabled={pairingBusy}
                    onClick={() => void handleStartPair()}
                  >
                    <QrCode size={14} />
                    <span>{pairingBusy ? L("生成中…", "Generating…") : L("生成配对二维码", "Generate pairing QR")}</span>
                  </button>
                </div>
              </div>
            )
          )}
        </div>

        <div className="devices-foot">
          <span className="devices-e2ee-foot">
            <Lock size={12} />
            <span>{L("端到端加密 · 中继服务器零明文", "End-to-end encrypted · Zero-knowledge relay")}</span>
          </span>
          <button
            type="button"
            className="devices-foot-link"
            onClick={openRelaySubpage}
          >
            <span>{L("自定义中继与指纹", "Custom relay & fingerprint")}</span>
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    </>
  );
}
