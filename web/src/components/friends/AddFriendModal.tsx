import { Check, X } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api, type FriendsSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { detectInviteInput } from "./friendsUtils";

export interface AddFriendModalProps {
  publicRelayDisabled?: boolean;
  onClose: () => void;
  onAdded: (deviceId: string, snapshot: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function InviteDetectHint({ detected }: { detected: ReturnType<typeof detectInviteInput> }) {
  const { L } = useI18n();
  const isRecognized =
    detected.kind === "short" || detected.kind === "compact" || detected.kind === "legacy";
  return (
    <div className={`friends-add-detect${isRecognized ? " is-ok" : ""}`}>
      {detected.kind === "short" && (
        <>
          <Check size={12} strokeWidth={2.2} />
          <span>
            {L(
              `已识别猫咖短码：${detected.normalized}`,
              `Detected short code: ${detected.normalized}`,
            )}
          </span>
        </>
      )}
      {detected.kind === "compact" && (
        <>
          <Check size={12} strokeWidth={2.2} />
          <span>{L("已识别精简离线邀请码", "Detected compact offline invite")}</span>
        </>
      )}
      {detected.kind === "legacy" && (
        <>
          <Check size={12} strokeWidth={2.2} />
          <span>{L("已兼容旧版邀请码", "Detected legacy invite code")}</span>
        </>
      )}
      {!isRecognized && (
        <span>
          {L(
            "支持短码（CAT-XXXX-XXXX）、离线码及整段微信/飞书消息自动提取",
            "Supports CAT-XXXX-XXXX short codes, offline codes, or pasted chat messages",
          )}
        </span>
      )}
    </div>
  );
}

export function AddFriendModal({ publicRelayDisabled, onClose, onAdded, onFlashNotice }: AddFriendModalProps) {
  const { L } = useI18n();
  const [addCode, setAddCode] = useState("");
  const [addAlias, setAddAlias] = useState("");
  const [addingFriend, setAddingFriend] = useState(false);

  const detectedAddInvite = useMemo(() => detectInviteInput(addCode), [addCode]);

  const handleConfirmAdd = useCallback(async () => {
    const code = addCode.trim();
    if (!code) {
      onFlashNotice(L("请先粘贴好友邀请码", "Paste an invite code first"), true);
      return;
    }
    setAddingFriend(true);
    try {
      const res = await api.addFriend(code, addAlias.trim());
      const viaLabel = res.via === "lan" ? L("内网直连", "LAN direct") : L("腾讯云中继", "Blind relay");
      onFlashNotice(L(`已添加好友「${res.friend.name}」（${viaLabel}）`, `Added ${res.friend.name} via ${viaLabel}`));
      onAdded(res.friend.deviceId, res.snapshot);
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("添加好友失败", "Failed to add friend"), true);
    } finally {
      setAddingFriend(false);
    }
  }, [addCode, addAlias, onAdded, onFlashNotice, L]);

  return (
    <div className="friends-modal-scrim" onClick={onClose}>
      <div className="friends-modal" onClick={(e) => e.stopPropagation()}>
        <div className="friends-modal-head">
          <h3 className="friends-modal-title">{L("添加猫猫好友", "Add Cat Friend")}</h3>
          <button type="button" className="btn ghost btn-sm" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
        <div className="friends-modal-body">
          <p className="friends-modal-desc">
            {publicRelayDisabled
              ? L(
                  "当前环境仅启用内网直连，请粘贴朋友发来的离线邀请码（clowder-f2://…）完成局域网加密握手。",
                  "LAN-only mode is active. Paste your friend's offline invite code (clowder-f2://…) to complete a local E2EE handshake.",
                )
              : L(
                  "输入短码或直接粘贴朋友发来的整段邀请消息，自动按「内网优先 → 官方中继」完成双向加密握手。",
                  "Enter a short code or paste the invite message to complete an E2EE handshake (LAN first, relay fallback).",
                )}
          </p>
          <div className="friends-add-code-card">
            <textarea
              className={`friends-add-input${detectedAddInvite.kind === "short" ? " is-short" : ""}`}
              rows={detectedAddInvite.kind === "compact" || detectedAddInvite.kind === "legacy" ? 3 : 2}
              value={addCode}
              onChange={(e) => setAddCode(e.target.value)}
              placeholder={L("CAT-7K9P-X3M2，或粘贴整段邀请消息", "CAT-7K9P-X3M2 or paste invite message")}
              spellCheck={false}
            />
            <InviteDetectHint detected={detectedAddInvite} />
          </div>
          <input
            className="friends-alias-input"
            value={addAlias}
            onChange={(e) => setAddAlias(e.target.value)}
            placeholder={L("可选备注名（留空使用对方对外显示名）", "Optional alias")}
          />
          <div className="friends-modal-foot">
            <button type="button" className="btn ghost btn-sm" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={addingFriend || !addCode.trim()}
              onClick={() => void handleConfirmAdd()}
            >
              <span>{addingFriend ? L("握手中…", "Connecting…") : L("验证并添加", "Verify & Add")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
