import { Check, Copy, PawPrint, Share2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FriendActiveInvite } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { RefreshSpinner } from "../WorkingIndicator";
import { friendCatToAgent } from "./friendsUtils";

export interface FriendInviteModalProps {
  invite: FriendActiveInvite;
  creatingInvite: boolean;
  onRotate: () => void;
  onCopyText: (text: string, okText: string) => void;
  onClose: () => void;
}

export function FriendInviteModal({
  invite,
  creatingInvite,
  onRotate,
  onCopyText,
  onClose,
}: FriendInviteModalProps) {
  const { L } = useI18n();
  const [inviteViewMode, setInviteViewMode] = useState<"short" | "offline">(
    invite.mode === "short" && invite.shortCode ? "short" : "offline",
  );
  const [inviteCopied, setInviteCopied] = useState(false);

  const lastCodeRef = useRef(invite.code);
  useEffect(() => {
    if (lastCodeRef.current === invite.code) return;
    lastCodeRef.current = invite.code;
    setInviteViewMode(invite.mode === "short" && invite.shortCode ? "short" : "offline");
    setInviteCopied(false);
  }, [invite.code, invite.mode, invite.shortCode]);

  useEffect(() => {
    if (!inviteCopied) return;
    const timer = window.setTimeout(() => setInviteCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [inviteCopied]);

  const activeInviteDisplay = useMemo(() => {
    const hasShort = Boolean(invite.shortCode);
    const showingShort = hasShort && inviteViewMode === "short";
    const code = showingShort ? invite.shortCode! : invite.offlineCode || invite.code;
    const rawSvg = showingShort ? invite.qrSvg || "" : invite.offlineQrSvg || invite.qrSvg || "";
    const qrDataUrl = rawSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}` : "";
    const showCenterBadge = showingShort && Boolean(invite.qrHasCenter);
    const hasOfflineAlternative = hasShort && Boolean(invite.offlineCode);
    return {
      showingShort,
      code,
      qrDataUrl,
      showCenterBadge,
      hasOfflineAlternative,
    };
  }, [invite, inviteViewMode]);

  return (
    <div className="friends-modal-scrim" onClick={onClose}>
      <div className="friends-modal friends-modal-pass" onClick={(e) => e.stopPropagation()}>
        <div className="friends-modal-head">
          <div className="friends-modal-title-wrap">
            <span className="friends-brand-emblem" aria-hidden="true">
              <img src="/icon-192.png" alt="" />
            </span>
            <h3 className="friends-modal-title">{L("猫咖好友通行证", "Clowder Friend Pass")}</h3>
          </div>
          <button type="button" className="btn ghost btn-sm" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div className="friends-modal-body">
          <div className="friends-pass-ticket">
            <div className="friends-pass-main">
              <span className="friends-pass-watermark" aria-hidden="true">
                <PawPrint size={38} strokeWidth={1.5} />
              </span>

              <div className="friends-pass-top">
                <span className="friends-pass-brand">
                  <PawPrint size={12.5} strokeWidth={2.1} />
                  <span>CLOWDER PASS</span>
                </span>
                <span className={`friends-link-pill ${activeInviteDisplay.showingShort ? "is-lan" : "is-offline"}`}>
                  <span className="friends-link-pill-dot" />
                  <span>
                    {activeInviteDisplay.showingShort
                      ? invite.lanAddrs.length > 0
                        ? L("内网 + 中继", "LAN + Relay")
                        : L("官方中继", "Blind Relay")
                      : L("离线码", "Offline Code")}
                  </span>
                </span>
              </div>

              <button
                type="button"
                className="friends-pass-code-btn"
                title={L("点击复制邀请码", "Click to copy invite code")}
                onClick={() => {
                  setInviteCopied(true);
                  onCopyText(
                    activeInviteDisplay.code,
                    L("一次性邀请码已复制（24h 有效）", "Invite code copied (valid 24h)"),
                  );
                }}
              >
                <div className={`friends-pass-code-text${activeInviteDisplay.showingShort ? "" : " is-offline"}`}>
                  {activeInviteDisplay.code}
                </div>
                <div className={`friends-pass-code-hint${inviteCopied ? " is-copied" : ""}`}>
                  {inviteCopied ? (
                    <>
                      <Check size={12} strokeWidth={2.3} />
                      <span>{L("已复制到剪贴板", "Copied to clipboard")}</span>
                    </>
                  ) : (
                    <>
                      <Copy size={12} strokeWidth={1.9} />
                      <span>{L("点击复制短码 · 24h 一次有效", "Click to copy · 24h single-use")}</span>
                    </>
                  )}
                </div>
              </button>

              <div className="friends-pass-bottom">
                <span className="friends-pass-host">
                  <span className="friends-cat-stack">
                    {invite.exposedCats.slice(0, 4).map((c) => (
                      <span key={c.id || c.name} title={c.name}>
                        <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.compact} />
                      </span>
                    ))}
                  </span>
                  <span className="friends-pass-host-name">
                    {invite.displayName}
                    {invite.exposedCats.length > 0
                      ? L(` · ${invite.exposedCats.length} 只猫`, ` · ${invite.exposedCats.length} cats`)
                      : ""}
                  </span>
                </span>
                <span className="friends-pass-e2ee">E2EE</span>
              </div>
            </div>

            {activeInviteDisplay.qrDataUrl && (
              <div className="friends-pass-stub">
                <div className="friends-pass-qr-box">
                  <img
                    src={activeInviteDisplay.qrDataUrl}
                    alt={L("好友邀请二维码", "Friend invite QR code")}
                    className="friends-pass-qr-img"
                  />
                  {activeInviteDisplay.showCenterBadge && (
                    <span className="friends-pass-qr-center" aria-hidden="true">
                      <img src="/icon-192.png" alt="" />
                    </span>
                  )}
                </div>
                <span className="friends-pass-qr-cap">{L("当面扫码", "Scan in person")}</span>
              </div>
            )}
          </div>

          <div className="friends-modal-foot friends-pass-foot">
            <div className="friends-pass-foot-left">
              <button type="button" className="btn ghost btn-sm" disabled={creatingInvite} onClick={onRotate}>
                <RefreshSpinner active={creatingInvite} size={12.5} strokeWidth={1.9} />
                <span>{creatingInvite ? L("生成中…", "Rotating…") : L("换一个", "Rotate")}</span>
              </button>
              {activeInviteDisplay.hasOfflineAlternative && (
                <button
                  type="button"
                  className="friends-pass-mode-link"
                  onClick={() => {
                    setInviteCopied(false);
                    setInviteViewMode((m) => (m === "short" ? "offline" : "short"));
                  }}
                >
                  {activeInviteDisplay.showingShort ? L("离线码", "Offline") : L("切短码", "Short code")}
                </button>
              )}
            </div>
            <div className="friends-pass-foot-right">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const msg = L(
                    `来我的猫咖串门，在「好友 → 添加」粘贴邀请码：${activeInviteDisplay.code}`,
                    `Join my Clowder! Paste this invite in Friends → Add: ${activeInviteDisplay.code}`,
                  );
                  setInviteCopied(true);
                  onCopyText(msg, L("已复制带邀请语的消息，直接发微信/飞书即可", "Invite message copied"));
                }}
              >
                <Share2 size={12.5} strokeWidth={1.9} />
                <span>{L("带邀请语", "With Note")}</span>
              </button>
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() => {
                  setInviteCopied(true);
                  onCopyText(
                    activeInviteDisplay.code,
                    L("一次性邀请码已复制（24h 有效）", "Invite code copied (valid 24h)"),
                  );
                }}
              >
                {inviteCopied ? <Check size={13} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.85} />}
                <span>
                  {inviteCopied
                    ? L("已复制", "Copied")
                    : activeInviteDisplay.showingShort
                      ? L("复制短码", "Copy Code")
                      : L("复制离线码", "Copy Offline")}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
