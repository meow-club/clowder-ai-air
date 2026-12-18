import {
  Check,
  Copy,
  Lock,
  QrCode,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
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

export function DevicesSettingsTab({ onClose }: DevicesSettingsTabProps) {
  const [status, setStatus] = useState<RelayStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [relayUrl, setRelayUrl] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [enabled, setEnabled] = useState(false);

  const [pairing, setPairing] = useState<RelayActivePairing | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const applyStatus = useCallback((st: RelayStatusView, syncInputs: boolean) => {
    setStatus(st);
    if (syncInputs) {
      setRelayUrl(st.relayUrl || "");
      setDeviceName(st.deviceName || "");
      setEnabled(Boolean(st.enabled));
    }
  }, []);

  const load = useCallback(async (syncInputs: boolean) => {
    try {
      const st = await api.getRelayStatus();
      applyStatus(st, syncInputs);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [applyStatus]);

  useEffect(() => {
    void load(true);
    return subscribeGlobalEvents({
      onRelayStatusUpdated: (st) => {
        setStatus(st);
        setEnabled(Boolean(st.enabled));
      },
      onRelayClientPaired: (client) => {
        setPairing(null);
        setNotice(`已配对新设备：${client.name}`);
        void load(false);
      },
    });
  }, [load]);

  // Countdown tick while pairing QR is open
  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pairing]);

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

  const saveConfig = async (overrides?: {
    enabled?: boolean;
    clearToken?: boolean;
  }) => {
    setSaving(true);
    setError("");
    setNotice("");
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
      setNotice("已保存远程互联配置");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async () => {
    const next = !enabled;
    if (next && !relayUrl.trim()) {
      setError("请先填写腾讯云中继地址后再启用");
      return;
    }
    setEnabled(next);
    await saveConfig({ enabled: next });
  };

  const handleStartPair = async () => {
    setPairingBusy(true);
    setError("");
    setNotice("");
    try {
      // Ensure latest URL/name/enabled are saved before issuing pairing QR.
      if (
        !status ||
        status.relayUrl !== relayUrl.trim() ||
        status.deviceName !== deviceName.trim() ||
        tokenInput.trim() !== "" ||
        !status.enabled
      ) {
        const st = await api.updateRelayConfig({
          enabled: true,
          relayUrl: relayUrl.trim(),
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
    setError("");
    try {
      const st = await api.revokeRelayClient(clientId);
      setStatus(st);
      setNotice("已吊销该设备的访问权限");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCopyText = async (text: string, which: "url" | "cmd") => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === "url") {
        setCopiedUrl(true);
        setTimeout(() => setCopiedUrl(false), 1800);
      } else {
        setCopiedCmd(true);
        setTimeout(() => setCopiedCmd(false), 1800);
      }
    } catch {
      // ignore clipboard errors
    }
  };

  const deployCmd = `clowder relay --addr 127.0.0.1:8787 --token "你的入网口令"`;

  return (
    <>
      <div className="settings-head">
        <div className="devices-head-left">
          <h3>远程设备</h3>
          {status && (
            <span
              className={`devices-conn-pill${status.connected ? " is-online" : status.enabled ? " is-warn" : ""}`}
            >
              <span className="devices-conn-dot" />
              {status.connected
                ? "已连接中继"
                : status.enabled
                  ? "重连中"
                  : "未启用"}
            </span>
          )}
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
          <X size={16} />
        </button>
      </div>

      <div className="settings-body devices-body">
        {error && <div className="devices-alert is-err">{error}</div>}
        {notice && <div className="devices-alert is-ok">{notice}</div>}
        {status?.enabled && !status.connected && status.lastError && (
          <div className="devices-alert is-warn">中继连接异常：{status.lastError}</div>
        )}

        <div className="devices-sec-head">
          <span>中继与本机身份</span>
          <span className="devices-e2ee-badge">
            <Lock size={11} />
            端到端加密（中继零明文）
          </span>
        </div>

        <div className="inset-group">
          <div className="inset-row devices-row">
            <div className="devices-row-label">
              <strong>启用远程互联</strong>
              <span>本机主动出站连接中继，无需公网 IP 或内网穿透</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              className={`devices-switch${enabled ? " is-on" : ""}`}
              disabled={saving || loading}
              onClick={() => void handleToggleEnabled()}
            >
              <span className="devices-switch-thumb" />
            </button>
          </div>

          <div className="inset-row devices-row">
            <div className="devices-row-label">
              <strong>中继地址</strong>
              <span>你的腾讯云域名（HTTPS 反代至 clowder relay）</span>
            </div>
            <input
              type="url"
              className="devices-input"
              placeholder="https://clowder.example.com"
              value={relayUrl}
              onChange={(e) => setRelayUrl(e.target.value)}
            />
          </div>

          <div className="inset-row devices-row">
            <div className="devices-row-label">
              <strong>入网口令（可选）</strong>
              <span>
                {status?.hasToken
                  ? "已配置防蹭网口令；留空则保持不变"
                  : "与服务端 --token 一致，防止陌生人连你的中继"}
              </span>
            </div>
            <div className="devices-token-wrap">
              <input
                type="password"
                className="devices-input"
                placeholder={status?.hasToken ? "••••••••（留空不变）" : "选填"}
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
              />
              {status?.hasToken && (
                <button
                  type="button"
                  className="btn subtle btn-sm"
                  disabled={saving}
                  onClick={() => void saveConfig({ clearToken: true })}
                >
                  清除
                </button>
              )}
            </div>
          </div>

          <div className="inset-row devices-row">
            <div className="devices-row-label">
              <strong>本机显示名称</strong>
              <span>手机端左侧设备轨显示的名称</span>
            </div>
            <input
              type="text"
              className="devices-input"
              placeholder="例如 Mac Mini"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
            />
          </div>

          <div className="inset-row devices-row">
            <div className="devices-row-label">
              <strong>设备公钥指纹</strong>
              <span>ECDSA P-256 长期身份，防中继中间人劫持</span>
            </div>
            <span className="devices-fp">{status?.fingerprint || "—"}</span>
          </div>
        </div>

        <div className="devices-actions-bar">
          <button
            type="button"
            className="btn subtle"
            disabled={saving || loading}
            onClick={() => void saveConfig()}
          >
            {saving ? "保存中…" : "保存配置"}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={pairingBusy || loading || !relayUrl.trim()}
            onClick={() => void handleStartPair()}
          >
            <QrCode size={14} />
            <span>{pairing ? "刷新配对二维码" : "配对手机"}</span>
          </button>
        </div>

        {pairing && (
          <div className="devices-pair-card">
            <div className="devices-qr-box">
              {qrDataUrl && <img src={qrDataUrl} alt="手机配对二维码" />}
            </div>
            <div className="devices-pair-info">
              <div className="devices-pair-title">手机相机扫码即配对</div>
              <p className="devices-pair-desc">
                配对密钥位于链接 <code>#pair=</code> 后，浏览器不会将其发送给腾讯云。
                {remainingSec > 0
                  ? ` 有效倒计时 ${Math.floor(remainingSec / 60)}:${String(remainingSec % 60).padStart(2, "0")}，扫码后自动生效。`
                  : " 二维码已过期，请重新生成。"}
              </p>
              <div className="devices-pair-btns">
                <button
                  type="button"
                  className="btn subtle btn-sm"
                  onClick={() => void handleCopyText(pairing.url, "url")}
                >
                  {copiedUrl ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedUrl ? "已复制链接" : "复制配对链接"}</span>
                </button>
                <button
                  type="button"
                  className="btn subtle btn-sm"
                  onClick={() => void handleStartPair()}
                >
                  <RefreshCw size={13} />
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

        <div className="devices-sec-head">
          <span>已配对手机</span>
          <span>{status?.clients?.length ?? 0} 台</span>
        </div>

        <div className="inset-group">
          {!status?.clients?.length ? (
            <div className="devices-empty">
              暂无已配对手机。点上方「配对手机」生成一次性二维码，手机扫码即可绑定。
            </div>
          ) : (
            status.clients.map((c) => (
              <div key={c.clientId} className="inset-row devices-client-row">
                <div className="devices-client-left">
                  <span className="devices-client-ico">
                    <Smartphone size={15} />
                  </span>
                  <div className="devices-row-label">
                    <strong>{c.name || "手机浏览器"}</strong>
                    <span>
                      指纹 {c.clientId.toUpperCase()}
                      {c.lastSeenAt ? ` · 最近连接 ${formatTimeShort(c.lastSeenAt)}` : ""}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-btn devices-revoke-btn"
                  title="吊销此设备权限"
                  onClick={() => void handleRevoke(c.clientId)}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))
          )}
        </div>

        <details className="devices-deploy-details">
          <summary>腾讯云中继部署命令</summary>
          <div className="devices-deploy-body">
            <p>把同版本 Linux 单二进制传上腾讯云执行，再由 Nginx / Caddy 反代 HTTPS（含 WebSocket Upgrade）即可：</p>
            <div className="devices-cmd-box">
              <code>{deployCmd}</code>
              <button
                type="button"
                className="icon-btn"
                title="复制命令"
                onClick={() => void handleCopyText(deployCmd, "cmd")}
              >
                {copiedCmd ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
          </div>
        </details>
      </div>
    </>
  );
}
