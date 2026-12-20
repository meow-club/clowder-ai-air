import { Check, Laptop, Monitor, QrCode, Server, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { MobileBottomSheet } from "../MobileBottomSheet";
import type { ThemeChoice } from "./mobileTypes";

function pickHostIcon(name: string) {
  const low = name.toLowerCase();
  if (low.includes("win") || low.includes("server") || low.includes("linux") || low.includes("nas")) {
    return <Server size={15} />;
  }
  if (low.includes("air") || low.includes("book") || low.includes("laptop")) {
    return <Laptop size={15} />;
  }
  return <Monitor size={15} />;
}

export interface MobileDevicesSheetProps {
  open: boolean;
  initialPairError?: string;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  themeChoice: ThemeChoice;
  onChangeTheme: (next: ThemeChoice) => void;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  showToast: (msg: string) => void;
}

export function MobileDevicesSheet({
  open,
  initialPairError,
  hosts,
  activeHost,
  themeChoice,
  onChangeTheme,
  L,
  onClose,
  showToast,
}: MobileDevicesSheetProps) {
  const [pairInput, setPairInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState(initialPairError ?? "");
  const [confirmRemoveHostId, setConfirmRemoveHostId] = useState("");
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scanStopRef = useRef<(() => void) | null>(null);

  const stopCameraScan = useCallback(() => {
    if (scanStopRef.current) {
      scanStopRef.current();
      scanStopRef.current = null;
    }
    setScanning(false);
  }, []);

  useEffect(() => () => stopCameraScan(), [stopCameraScan]);

  useEffect(() => {
    if (!open) {
      stopCameraScan();
      setConfirmRemoveHostId("");
    }
  }, [open, stopCameraScan]);

  const handleClose = () => {
    stopCameraScan();
    setConfirmRemoveHostId("");
    onClose();
  };

  const handlePairSubmit = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    setPairBusy(true);
    setPairError("");
    try {
      const host = await relayClient.pairFromPayload(text);
      setPairInput("");
      handleClose();
      showToast(L(`已加密配对：${host.deviceName}`, `Paired (E2EE): ${host.deviceName}`));
    } catch (e) {
      setPairError(e instanceof Error ? e.message : String(e));
    } finally {
      setPairBusy(false);
    }
  };

  const startCameraScan = async () => {
    setPairError("");
    const DetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts: { formats: string[] }) => {
          detect: (src: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
        };
      }
    ).BarcodeDetector;
    if (!DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setPairError(
        L(
          "当前浏览器不支持网页直扫，请直接用手机系统相机扫二维码，或粘贴配对链接。",
          "In-browser QR scanning is not supported here. Scan the QR code with your phone's camera app or paste the pairing link.",
        ),
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      setScanning(true);
      const detector = new DetectorCtor({ formats: ["qr_code"] });
      let alive = true;
      scanStopRef.current = () => {
        alive = false;
        stream.getTracks().forEach((tr) => tr.stop());
      };

      window.setTimeout(() => {
        const video = videoRef.current;
        if (!video || !alive) return;
        video.srcObject = stream;
        void video.play();
        const tick = async () => {
          if (!alive || !videoRef.current) return;
          try {
            if (videoRef.current.readyState >= 2) {
              const codes = await detector.detect(videoRef.current);
              const hit = codes.find((c) => c.rawValue && c.rawValue.includes("#pair="));
              if (hit?.rawValue) {
                stopCameraScan();
                await handlePairSubmit(hit.rawValue);
                return;
              }
            }
          } catch {
            // keep scanning
          }
          if (alive) window.setTimeout(() => void tick(), 260);
        };
        void tick();
      }, 60);
    } catch {
      setPairError(
        L(
          "无法打开相机权限，请直接用手机系统相机扫描电脑端二维码。",
          "Could not access camera. Scan the desktop QR code with your phone's camera app instead.",
        ),
      );
      setScanning(false);
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={handleClose}
      dismissible={hosts.length > 0}
      ariaLabel={L("设备与设置", "Devices & Settings")}
      header={
        <>
          <h3>{L("设备与设置", "Devices & Settings")}</h3>
          {hosts.length > 0 && (
            <button type="button" className="icon-btn" onClick={handleClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          )}
        </>
      }
    >
      {pairError && <div className="msg-error">{pairError}</div>}

      <button
        type="button"
        className="btn primary m-scan-btn"
        disabled={pairBusy}
        onClick={() => (scanning ? stopCameraScan() : void startCameraScan())}
      >
        <QrCode size={15} />
        <span>
          {scanning
            ? L("停止扫码", "Stop scanning")
            : L("扫描电脑端配对二维码", "Scan desktop pairing QR code")}
        </span>
      </button>

      {scanning && (
        <div className="m-scan-preview">
          <video ref={videoRef} playsInline muted />
        </div>
      )}

      <div className="m-paste-pair">
        <input
          type="text"
          placeholder={L(
            "或粘贴电脑端复制的配对链接（含 #pair=）…",
            "Or paste pairing link (with #pair=)…",
          )}
          value={pairInput}
          onChange={(e) => setPairInput(e.target.value)}
        />
        <button
          type="button"
          className="btn subtle"
          disabled={!pairInput.trim() || pairBusy}
          onClick={() => void handlePairSubmit(pairInput)}
        >
          {pairBusy ? L("配对中…", "Pairing…") : L("绑定", "Pair")}
        </button>
      </div>

      {hosts.length > 0 && (
        <>
          <div className="m-bs-sec">
            <span>{L("已配对电脑", "Paired computers")}</span>
            <span>{L(`${hosts.length} 台`, `${hosts.length}`)}</span>
          </div>
          <div className="m-bs-group">
            {hosts.map((h, idx) => (
              <div key={h.deviceId}>
                {idx > 0 && <div className="m-bs-div" />}
                <div className={`m-dev-row${h.deviceId === activeHost?.deviceId ? " is-selected" : ""}`}>
                  <button
                    type="button"
                    className="m-dev-row-main"
                    onClick={() => {
                      relayClient.setActiveHost(h.deviceId);
                      handleClose();
                    }}
                  >
                    <span className="m-dev-row-ico">{pickHostIcon(h.deviceName)}</span>
                    <span className="m-bs-row-main">
                      <span className="m-dev-row-title">
                        <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
                        <span>{h.deviceName}</span>
                      </span>
                      <span className="m-dev-fp">{h.fingerprint}</span>
                    </span>
                    {h.deviceId === activeHost?.deviceId && (
                      <Check size={14} className="m-check-ico" />
                    )}
                  </button>
                  {confirmRemoveHostId === h.deviceId ? (
                    <div className="m-dev-rm-confirm">
                      <button
                        type="button"
                        className="btn btn-sm m-btn-danger"
                        onClick={() => {
                          setConfirmRemoveHostId("");
                          void relayClient.removeHost(h.deviceId);
                        }}
                      >
                        {L("确认移除", "Remove")}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={L("取消移除", "Cancel removal")}
                        onClick={() => setConfirmRemoveHostId("")}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="icon-btn m-dev-rm-btn"
                      title={L("移除此电脑", "Remove computer")}
                      aria-label={L(`移除 ${h.deviceName}`, `Remove ${h.deviceName}`)}
                      onClick={() => setConfirmRemoveHostId(h.deviceId)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="m-bs-sec">
        <span>{L("外观与安全", "Appearance & Security")}</span>
      </div>
      <div className="m-bs-group">
        <div className="m-dev-row">
          <span className="m-dev-label">{L("外观主题", "Theme")}</span>
          <span className="seg">
            <button
              type="button"
              className={`seg-btn${themeChoice === "system" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("system")}
            >
              {L("自动", "Auto")}
            </button>
            <button
              type="button"
              className={`seg-btn${themeChoice === "light" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("light")}
            >
              {L("浅色", "Light")}
            </button>
            <button
              type="button"
              className={`seg-btn${themeChoice === "dark" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("dark")}
            >
              {L("深色", "Dark")}
            </button>
          </span>
        </div>
        <div className="m-bs-div" />
        <div className="m-dev-row">
          <span className="m-dev-label">{L("端到端加密", "End-to-end encryption")}</span>
          <span className="m-dev-fp">ECDH P-256 · AES-GCM</span>
        </div>
      </div>
    </MobileBottomSheet>
  );
}
