import "./FriendTrustBanner.css";
import { Lock } from "lucide-react";
import type { FriendOwnerTrustState } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";

export function FriendTrustBanner({
  trust,
  compact = false,
}: {
  trust: FriendOwnerTrustState;
  compact?: boolean;
}) {
  const { L } = useI18n();
  if (trust.trusted) return null;

  const isAttached = trust.kind === "attached_desktop";
  const text = isAttached
    ? L(
        "当前桌面端正连着外部 clowder serve 后台，敏感隐私策略与外发审批已只读锁定；请使用已配对手机操作，或退出外部后台后重启桌面端。",
        "This desktop window is attached to an external clowder serve backend. Privacy policy and outbound approvals are read-only here — use a paired phone, or stop the external backend and restart the desktop app.",
      )
    : L(
        "当前为普通网页只读视图，敏感隐私策略与外发审批已锁定；请切换到桌面端或已配对手机操作。",
        "This browser tab is read-only for privacy policies and outbound approvals. Switch to the desktop app or a paired phone to make changes.",
      );

  return (
    <div
      className={`friends-trust-banner${compact ? " is-compact" : ""}`}
      role="status"
      data-trust-kind={trust.kind}
    >
      <Lock size={13} strokeWidth={1.9} className="friends-trust-banner-ico" />
      <span>{text}</span>
    </div>
  );
}
