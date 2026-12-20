import { ChevronDown, SlidersHorizontal } from "lucide-react";
import type { AccountView, AdapterAccountCapability, Agent } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { quotaTime } from "../../lib/quotaDisplay";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { RefreshSpinner } from "../WorkingIndicator";
import { AccountManageDrawer } from "./AccountManageDrawer";
import { QuotaDetails, QuotaSummary } from "./AccountQuotaBlocks";
import { accountDotClass, fmtDateShort, fmtSourceLabel, type AddTabMode } from "./accountUtils";

export interface AccountCardProps {
  acc: AccountView;
  cap: AdapterAccountCapability;
  boundAgents: Agent[];
  canFold: boolean;
  isOpen: boolean;
  expanded: boolean;
  busySwitchId: string;
  refreshing: boolean;
  errMsg: string;
  onToggleFold: () => void;
  onToggleManage: () => void;
  onCloseManage: () => void;
  onSwitch: (id: string) => void;
  onRefreshOne: (id: string) => void;
  onReauth: (acc: AccountView, mode: AddTabMode) => void;
  onOpenTrend?: (id: string) => void;
  onCommitAlias: (acc: AccountView, nextAlias: string) => Promise<boolean>;
  onToggleInPool: (acc: AccountView) => Promise<void>;
  onDelete: (acc: AccountView) => Promise<boolean>;
}

export function AccountCard({
  acc,
  cap,
  boundAgents,
  canFold,
  isOpen,
  expanded,
  busySwitchId,
  refreshing,
  errMsg,
  onToggleFold,
  onToggleManage,
  onCloseManage,
  onSwitch,
  onRefreshOne,
  onReauth,
  onOpenTrend,
  onCommitAlias,
  onToggleInPool,
  onDelete,
}: AccountCardProps) {
  const { L } = useI18n();
  const emailSub = acc.email || acc.user || "";
  const showSubEmail = Boolean(emailSub && emailSub !== acc.alias);
  const sourceText = `${fmtSourceLabel(acc, cap.label)}${
    acc.until ? L(` · 到期 ${fmtDateShort(acc.until)}`, ` · Expires ${fmtDateShort(acc.until)}`) : ""
  }`;

  return (
    <div id={"account-" + acc.id} className="acct-card">
      <div className="acct-card-main">
        <div className="acct-card-top">
          <div className="acct-card-who" onClick={canFold ? onToggleFold : undefined}>
            {canFold && (
              <button
                type="button"
                className="acct-fold"
                aria-expanded={isOpen}
                aria-label={acc.alias + L(" 额度", " quota")}
              >
                <ChevronDown size={14} />
              </button>
            )}
            <span className={`acct-dot ${accountDotClass(acc)}`} />
            <div className="acct-card-name-wrap">
              <div className="acct-card-name-line">
                <span className="acct-card-name" title={acc.alias}>
                  {acc.alias}
                </span>
                {acc.active ? (
                  <span className="acct-chip is-blue">{L("当前", "Active")}</span>
                ) : acc.lapsed ? (
                  <span className="acct-chip is-danger">{L("需重登", "Sign in")}</span>
                ) : null}
                {canFold && !isOpen && cap.supportsAutoSwitch && !acc.inPool && (
                  <span className="acct-chip is-no-auto">{L("不自动切", "Auto-switch off")}</span>
                )}
              </div>
              {(!canFold || isOpen) && (acc.plan || showSubEmail) && (
                <div className="acct-card-meta-line">
                  {acc.plan && <span className="acct-chip is-neutral">{acc.plan}</span>}
                  {showSubEmail && (
                    <span className="acct-card-email" title={emailSub}>
                      {emailSub}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="acct-card-actions">
            {boundAgents.length > 0 && (
              <span
                className="acct-bound-group"
                title={L(
                  `独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`,
                  `Dedicated members: ${boundAgents.map((a) => a.displayName || a.name).join(", ")}`,
                )}
              >
                <span className="acct-ava-stack">
                  {boundAgents.map((ag) => (
                    <span
                      key={ag.id}
                      className="acct-ava-item"
                      title={L(`独立绑定：${ag.displayName || ag.name}`, `Dedicated: ${ag.displayName || ag.name}`)}
                    >
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    </span>
                  ))}
                </span>
              </span>
            )}
            {acc.lapsed ? (
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() =>
                  onReauth(acc, acc.authKind === "setup_token" || acc.authKind === "api_key" ? "token" : "oauth")
                }
              >
                {L("重登", "Re-auth")}
              </button>
            ) : !acc.active ? (
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={busySwitchId !== ""}
                onClick={() => onSwitch(acc.id)}
              >
                {busySwitchId === acc.id ? L("切换中...", "Switching...") : L("设为当前", "Set active")}
              </button>
            ) : null}

            {!acc.lapsed && (
              <button
                type="button"
                className="icon-btn acct-card-icon-btn"
                title={L("刷新此号状态", "Refresh account status")}
                disabled={refreshing}
                onClick={() => onRefreshOne(acc.id)}
              >
                <RefreshSpinner active={refreshing} size={12} />
              </button>
            )}

            <button
              type="button"
              className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
              title={L("备注、可用池与移除", "Label, auto-switch pool & remove")}
              aria-expanded={expanded}
              onClick={onToggleManage}
            >
              <SlidersHorizontal size={13} />
            </button>
          </div>
        </div>

        {!acc.lapsed && (
          <>
            {acc.quota?.windows && acc.quota.windows.length > 0 ? (
              isOpen ? (
                <QuotaDetails windows={acc.quota.windows} compact />
              ) : (
                <div onClick={onToggleFold}>
                  <QuotaSummary windows={acc.quota.windows} />
                </div>
              )
            ) : acc.quota?.error ? (
              <div className="acct-quota-hint is-err">{acc.quota.error}</div>
            ) : refreshing ? (
              <div className="acct-quota-hint">{L("正在查询最新状态...", "Checking latest status...")}</div>
            ) : (
              <div className="acct-quota-hint">{cap.supportsQuota ? L("暂无缓存", "No cached quota") : sourceText}</div>
            )}
            {cap.supportsQuota && (
              <div className="acct-quota-footer">
                {acc.quota?.readAt && (
                  <span>
                    {L("更新于 ", "Updated ")}
                    {quotaTime(acc.quota.readAt)}
                  </span>
                )}
                {refreshing ? (
                  L("更新中…", "Updating…")
                ) : (
                  acc.quota?.error && (
                    <>
                      {canFold && (
                        <span title={acc.quota.error}>
                          {L("网络异常，保留旧值", "Refresh failed, showing previous values")}
                        </span>
                      )}
                      <button type="button" onClick={() => onRefreshOne(acc.id)}>
                        {L("重试", "Retry")}
                      </button>
                    </>
                  )
                )}
                {canFold && onOpenTrend && (
                  <button type="button" className="acct-trend-link" onClick={() => onOpenTrend(acc.id)}>
                    {L("用量趋势", "Usage trend")}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {expanded && (
        <AccountManageDrawer
          acc={acc}
          cap={cap}
          sourceText={sourceText}
          canFold={canFold}
          errMsg={errMsg}
          onClose={onCloseManage}
          onCommitAlias={onCommitAlias}
          onToggleInPool={onToggleInPool}
          onDelete={onDelete}
        />
      )}
    </div>
  );
}
