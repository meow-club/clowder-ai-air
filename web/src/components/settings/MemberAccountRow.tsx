import { Check, ChevronDown, ChevronRight, LogIn, Plus } from "lucide-react";
import type { AccountsSnapshot, Agent, DetectedHarness } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { HarnessLoginRequest } from "../HarnessLoginModal";
import type { MemberPopover } from "./useMembersDraft";

export interface MemberAccountRowProps {
  draft: Agent;
  aliasesText: string;
  currentHarness: DetectedHarness;
  accountsSnap: AccountsSnapshot | null;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenAccountsTab: (adapter: string) => void;
}

export function MemberAccountRow({
  draft,
  aliasesText,
  currentHarness,
  accountsSnap,
  openPop,
  setOpenPop,
  updateMemberDraft,
  onRequestHarnessLogin,
  onOpenAccountsTab,
}: MemberAccountRowProps) {
  const { L } = useI18n();

  const adapterCap = (accountsSnap?.adapters ?? []).find((a) => a.id === draft.adapter);
  const isBYOK = Boolean(adapterCap?.acceptsApiProviders);
  const adapterAccounts = (accountsSnap?.accounts ?? []).filter((a) => a.adapter === draft.adapter);
  const unavailable = accountsSnap?.providerTargets?.find((t) => t.id === draft.adapter)?.unavailable;
  const providerKeyOptions =
    isBYOK && !unavailable
      ? (accountsSnap?.providers ?? []).flatMap((p) =>
          p.keys.map((k) => ({
            id: k.bindingId,
            label:
              k.alias && !/^(?:默认\s*Key|Default\s*Key)$/i.test(k.alias)
                ? `${p.name} · ${k.alias}`
                : p.name,
            sub: [
              k.maskedKey,
              k.probe?.balance || k.probe?.status || "",
              k.active ? L("默认", "Default") : "",
            ]
              .filter(Boolean)
              .join(" · "),
            invalid: Boolean(k.probe?.invalid),
            active: k.active,
          })),
        )
      : [];
  const syncedProviderCount =
    isBYOK && !unavailable
      ? (accountsSnap?.providers ?? []).filter((p) => p.targets?.[draft.adapter]).length
      : 0;

  const trimmedAccId = (draft.accountId ?? "").trim();
  const boundAcc = trimmedAccId ? adapterAccounts.find((a) => a.id === trimmedAccId) ?? null : null;
  const boundProvKey = trimmedAccId
    ? providerKeyOptions.find((k) => k.id === trimmedAccId) ?? null
    : null;
  const activeHostAcc = adapterAccounts.find((a) => a.active) ?? null;
  const hostLabel = isBYOK
    ? syncedProviderCount > 0
      ? L(`已同步 ${syncedProviderCount} 个服务商`, `${syncedProviderCount} providers synced`)
      : activeHostAcc?.alias ||
        (currentHarness.authStatus === "logged_in" ? L("本机配置", "Local config") : "")
    : activeHostAcc?.alias ||
      (currentHarness.authStatus === "logged_in"
        ? currentHarness.authAccount || L("已登录", "Signed in")
        : "");
  const isBound = Boolean(trimmedAccId);
  const dotTone = boundProvKey
    ? boundProvKey.invalid
      ? "is-danger"
      : "is-blue"
    : boundAcc
      ? boundAcc.lapsed
        ? "is-danger"
        : "is-blue"
      : isBound
        ? "is-warn"
        : hostLabel
          ? "is-ok"
          : "is-warn";
  const triggerLabel = boundProvKey
    ? boundProvKey.label
    : boundAcc
      ? boundAcc.alias
      : isBound
        ? L("绑定凭据已失效", "Bound credential expired")
        : hostLabel
          ? isBYOK
            ? hostLabel
            : L(`跟随当前 · ${hostLabel}`, `Follow active · ${hostLabel}`)
          : isBYOK
            ? L("未配密钥", "No key")
            : L("未登录", "Not signed in");

  return (
    <>
      {unavailable && (
        <div className="acct-quota-hint">
          {L(
            "OpenCode 2.x 仅支持跟随本机配置，独立密钥请用 Pi 或 DSH。",
            "OpenCode 2.x uses local credentials. Use Pi or DSH for per-member keys.",
          )}
        </div>
      )}
      <div className="inset-row" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
        <span className="inset-label">{isBYOK ? L("密钥", "API Key") : L("账号", "Account")}</span>
        <button
          type="button"
          className={`inset-ghost-btn inset-value-btn${openPop === "account" ? " is-open" : ""}`}
          title={
            boundProvKey
              ? L(`独立绑定 API 密钥：${boundProvKey.label}`, `Bound API key: ${boundProvKey.label}`)
              : boundAcc
                ? L(
                    `独立绑定账号：${boundAcc.alias}${boundAcc.email && boundAcc.email !== boundAcc.alias ? ` (${boundAcc.email})` : ""}`,
                    `Bound account: ${boundAcc.alias}${boundAcc.email && boundAcc.email !== boundAcc.alias ? ` (${boundAcc.email})` : ""}`,
                  )
                : hostLabel
                  ? L(
                      `跟随当前 ${currentHarness.label} 配置：${hostLabel}`,
                      `Follow active ${currentHarness.label} config: ${hostLabel}`,
                    )
                  : L(
                      `${currentHarness.label} 尚未配置凭据`,
                      `${currentHarness.label} has no credentials configured`,
                    )
          }
          onClick={() => setOpenPop(openPop === "account" ? "none" : "account")}
        >
          <span className={`member-acct-dot ${dotTone}`} />
          <span className="inset-value-txt">{triggerLabel}</span>
          {(boundAcc || boundProvKey) && (
            <span className="member-acct-tag">{L("独立", "Dedicated")}</span>
          )}
          <ChevronDown size={13} className="custom-select-caret" />
        </button>

        {openPop === "account" && (
          <div className="custom-pop member-acct-pop">
            <button
              type="button"
              className="custom-pop-item member-acct-opt"
              onClick={() => {
                updateMemberDraft({ ...draft, accountId: "" }, aliasesText, true);
                setOpenPop("none");
              }}
            >
              <span className={`member-acct-dot ${hostLabel ? "is-ok" : "is-warn"}`} />
              <span className="member-acct-opt-txt">
                <span className="member-acct-opt-name">
                  {isBYOK
                    ? L("跟随已同步服务商", "Follow synced providers")
                    : L("跟随本机当前账号", "Follow active local account")}
                </span>
                <span className="member-acct-opt-sub">
                  {hostLabel
                    ? L(`当前：${hostLabel}`, `Current: ${hostLabel}`)
                    : isBYOK
                      ? L("尚未同步 API 服务商", "No API providers synced yet")
                      : L("当前未登录", "Not signed in")}
                </span>
              </span>
              {!isBound && <Check size={13} color="var(--blue)" />}
            </button>

            {isBYOK && (
              <>
                <div className="custom-pop-div" />
                <div className="custom-pop-sec">
                  {L("独立绑定 API 密钥（并发隔离）", "Dedicated API key (isolated concurrency)")}
                </div>
                {providerKeyOptions.length > 0 ? (
                  providerKeyOptions.map((opt) => {
                    const isSel = draft.accountId === opt.id;
                    const optDot = opt.invalid ? "is-danger" : opt.active ? "is-blue" : "is-ok";
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`custom-pop-item member-acct-opt${opt.invalid ? " is-disabled" : ""}`}
                        disabled={opt.invalid}
                        onClick={() => {
                          updateMemberDraft({ ...draft, accountId: opt.id }, aliasesText, true);
                          setOpenPop("none");
                        }}
                      >
                        <span className={`member-acct-dot ${optDot}`} />
                        <span className="member-acct-opt-txt">
                          <span className="member-acct-opt-name">{opt.label}</span>
                          {opt.sub && <span className="member-acct-opt-sub">{opt.sub}</span>}
                        </span>
                        {isSel && <Check size={13} color="var(--blue)" />}
                      </button>
                    );
                  })
                ) : (
                  <div className="member-acct-empty">
                    {L("暂无已保存的 API 服务商密钥", "No saved API provider keys")}
                  </div>
                )}
              </>
            )}

            {(!isBYOK || adapterAccounts.length > 0) && (
              <>
                <div className="custom-pop-div" />
                <div className="custom-pop-sec">
                  {isBYOK
                    ? L("独立绑定原生账号（可并发隔离）", "Dedicated native account (isolated concurrency)")
                    : L("独立绑定账号（可并发隔离）", "Dedicated account (isolated concurrency)")}
                </div>
                {adapterAccounts.length > 0 ? (
                  adapterAccounts.map((acc) => {
                    const isSel = draft.accountId === acc.id;
                    const accDot = acc.lapsed ? "is-danger" : acc.active ? "is-blue" : "is-ok";
                    const subText = acc.lapsed
                      ? L("凭据已失效，请先重登", "Credentials expired; sign in again")
                      : [
                          acc.email && acc.email !== acc.alias ? acc.email : "",
                          acc.plan || "",
                          acc.active ? L("本机当前", "Active local") : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        className={`custom-pop-item member-acct-opt${acc.lapsed ? " is-disabled" : ""}`}
                        disabled={Boolean(acc.lapsed)}
                        onClick={() => {
                          updateMemberDraft({ ...draft, accountId: acc.id }, aliasesText, true);
                          setOpenPop("none");
                        }}
                      >
                        <span className={`member-acct-dot ${accDot}`} />
                        <span className="member-acct-opt-txt">
                          <span className="member-acct-opt-name">{acc.alias}</span>
                          {subText && <span className="member-acct-opt-sub">{subText}</span>}
                        </span>
                        {isSel && <Check size={13} color="var(--blue)" />}
                      </button>
                    );
                  })
                ) : (
                  <div className="member-acct-empty">
                    {L(`暂无已保存的 ${currentHarness.label} 账号`, `No saved ${currentHarness.label} accounts`)}
                  </div>
                )}
              </>
            )}

            <div className="custom-pop-div" />
            {currentHarness.authStatus === "logged_out" &&
              currentHarness.canLogin &&
              onRequestHarnessLogin && (
                <button
                  type="button"
                  className="custom-pop-item"
                  onClick={() => {
                    setOpenPop("none");
                    onRequestHarnessLogin({
                      adapter: currentHarness.id,
                      reason: L(
                        `${currentHarness.label} 当前未登录，完成授权后即可使用`,
                        `${currentHarness.label} is not signed in. Authorize to start using it.`,
                      ),
                    });
                  }}
                >
                  <LogIn size={13} />
                  <span className="custom-pop-label">
                    {L(`立即登录 ${currentHarness.label}`, `Sign in to ${currentHarness.label}`)}
                  </span>
                </button>
              )}
            <button
              type="button"
              className="custom-pop-item"
              onClick={() => onOpenAccountsTab(draft.adapter)}
            >
              <Plus size={13} />
              <span className="custom-pop-label">
                {L(`添加 / 管理 ${currentHarness.label} 账号`, `Add / manage ${currentHarness.label} accounts`)}
              </span>
              <ChevronRight size={13} style={{ color: "var(--ink-3)" }} />
            </button>
          </div>
        )}
      </div>
      <div className="inset-div" />
    </>
  );
}
