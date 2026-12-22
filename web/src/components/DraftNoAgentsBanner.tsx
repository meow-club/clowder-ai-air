import { ArrowUpCircle, KeyRound, Plus, Settings, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type DetectedHarness,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  canLaunchHarnessLogin,
  classifyOnboardingState,
  formatMinVersionTag,
  isHarnessOutdated,
  type OnboardingSnapshot,
} from "../lib/onboardingState";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph, getHarnessInfo } from "../ui/AgentAvatar";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { RefreshSpinner } from "../ui/WorkingIndicator";

type TranslateFn = (zh: string, en: string) => string;
type SettingsTab = "cli" | "accounts" | "members";

function getOnboardingBannerCopy(
  onboarding: OnboardingSnapshot,
  hasDetectError: boolean,
  L: TranslateFn,
) {
  if (onboarding.state === "no_cli" && hasDetectError) {
    return {
      title: L("检测本机 AI CLI 失败", "Failed to detect local AI CLIs"),
      defaultSub: L(
        "请点击右侧重新检测，或直接前往 CLI 工具页检查安装状态，当前草稿会保留",
        "Click Retry detection or open CLI Tools to inspect installations. Your draft is preserved.",
      ),
    };
  }
  switch (onboarding.state) {
    case "members_unavailable":
      return {
        title: L(
          `当前 ${onboarding.unavailableAgents.length} 位成员暂不可用`,
          `${onboarding.unavailableAgents.length} member(s) are currently unavailable`,
        ),
        defaultSub: L(
          "完成安装、登录或修复绑定账号后即可恢复对话，当前草稿会保留",
          "Finish installing, signing in, or fixing bound accounts to continue. Your draft is preserved.",
        ),
      };
    case "ready_no_members":
      return {
        title: L(
          `已检测到 ${onboarding.readyUnaddedHarnesses.length} 个可用 CLI，尚未加入成员`,
          `Found ${onboarding.readyUnaddedHarnesses.length} ready CLI(s), not yet added as members`,
        ),
        defaultSub: L(
          "点击右侧一键添加到当前团队，配置与模型默认跟随各 CLI 自身设置",
          "Click to add them to your team. Models and defaults follow each CLI's own settings.",
        ),
      };
    case "installed_outdated":
      return {
        title: L(
          `已检测到 ${onboarding.outdatedInstalledHarnesses.length} 个 CLI 版本过旧或不兼容`,
          `Found ${onboarding.outdatedInstalledHarnesses.length} outdated or incompatible CLI(s)`,
        ),
        defaultSub: L(
          "升级到支持所需协议的版本后即可自动创建可用成员，当前草稿会保留",
          "Upgrade to a compatible version to create working members automatically. Your draft is preserved.",
        ),
      };
    case "detect_unknown":
      return {
        title: L(
          `已检测到 ${onboarding.unknownInstalledHarnesses.length} 个 CLI，尚未确认就绪状态`,
          `Found ${onboarding.unknownInstalledHarnesses.length} CLI(s), readiness not yet confirmed`,
        ),
        defaultSub: L(
          "当前可能是离线、探测超时或未完成鉴权检测；不会误判为过旧，可重新检测或手动添加",
          "This may be offline, timed out, or unverified. It is not marked outdated—retry detection or add manually.",
        ),
      };
    case "installed_unauth":
      return {
        title: L(
          `已检测到 ${onboarding.unauthInstalledHarnesses.length} 个 CLI，待登录或配置凭证`,
          `Found ${onboarding.unauthInstalledHarnesses.length} CLI(s) awaiting sign-in or credentials`,
        ),
        defaultSub: L(
          "选择下面任意 CLI 登录或配置 API Key，完成后会自动加入团队并保留当前草稿",
          "Sign in or configure an API key for any CLI below. It will join your team automatically and preserve your draft.",
        ),
      };
    default:
      return {
        title: L("尚未检测到本机 AI CLI", "No local AI CLIs detected"),
        defaultSub: L(
          "先安装 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI，完成后会自动同步到团队",
          "Install Claude Code, Codex, DeepSeek (dsh), or another supported CLI first. It will sync to your team automatically.",
        ),
      };
  }
}

function DraftOnboardingChips({
  onboarding,
  harnessById,
  openTab,
  L,
}: {
  onboarding: OnboardingSnapshot;
  harnessById: Map<string, DetectedHarness>;
  openTab: (tab: SettingsTab, focusAdapter?: string) => void;
  L: TranslateFn;
}) {
  if (onboarding.state === "installed_outdated") {
    return (
      <div className="draft-no-agents-chips">
        {onboarding.outdatedInstalledHarnesses.map((h) => {
          const minTag = formatMinVersionTag(h.minVersion);
          const meta =
            h.version && minTag
              ? `${h.version} · ${L("需 ≥ ", "≥ ")}${minTag}`
              : h.compatReason || L("版本过旧或不兼容", "Outdated or incompatible");
          return (
            <button
              key={h.id}
              type="button"
              className="draft-onboarding-chip"
              onClick={() => openTab("cli", h.id)}
            >
              <HarnessGlyph adapter={h.id} size={13} />
              <span>{h.label}</span>
              <span className="draft-onboarding-chip-meta">{meta}</span>
            </button>
          );
        })}
      </div>
    );
  }
  if (onboarding.state === "installed_unauth") {
    return (
      <div className="draft-no-agents-chips">
        {onboarding.unauthInstalledHarnesses.map((h) => (
          <button
            key={h.id}
            type="button"
            className="draft-onboarding-chip"
            onClick={() => openTab("accounts", h.id)}
          >
            <HarnessGlyph adapter={h.id} size={13} />
            <span>{h.label}</span>
          </button>
        ))}
      </div>
    );
  }
  if (onboarding.state === "members_unavailable") {
    return (
      <div className="draft-no-agents-chips">
        {onboarding.unavailableAgents.map((a) => {
          const h = harnessById.get(a.adapter);
          const isOutdated = a.runtimeUnavailableKind === "outdated_cli" || isHarnessOutdated(h);
          const missingCLI = !isOutdated && (a.runtimeUnavailableKind === "missing_cli" || h?.installed === false);
          const reason =
            a.runtimeUnavailableReason ||
            (isOutdated
              ? L("CLI 版本过旧或不兼容", "CLI outdated or incompatible")
              : missingCLI
                ? L("CLI 未安装", "CLI not installed")
                : L("未登录或缺少凭证", "Not signed in or missing credentials"));
          return (
            <button
              key={a.id}
              type="button"
              className="draft-onboarding-chip"
              onClick={() => openTab(isOutdated || missingCLI ? "cli" : "accounts", a.adapter)}
            >
              <AgentAvatar agent={a} size={AVATAR_SIZE.chip} />
              <span>{a.displayName}</span>
              <span className="draft-onboarding-chip-meta">{reason}</span>
            </button>
          );
        })}
      </div>
    );
  }
  return null;
}

function DraftOnboardingActions({
  onboarding,
  harnessById,
  hasDetectError,
  scanningCLIs,
  canOpenMembers,
  openTab,
  onRescanCLIs,
  onRetryDetect,
  onRequestHarnessLogin,
  L,
}: {
  onboarding: OnboardingSnapshot;
  harnessById: Map<string, DetectedHarness>;
  hasDetectError: boolean;
  scanningCLIs: boolean;
  canOpenMembers: boolean;
  openTab: (tab: SettingsTab, focusAdapter?: string) => void;
  onRescanCLIs: () => void;
  onRetryDetect: () => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  L: TranslateFn;
}) {
  const firstOutdated = onboarding.outdatedInstalledHarnesses[0];
  const firstUnauth = onboarding.unauthInstalledHarnesses[0];
  const firstUnavailable = onboarding.unavailableAgents[0];
  const firstUnavailableHarness = firstUnavailable ? harnessById.get(firstUnavailable.adapter) : undefined;
  const firstUnavailableOutdated = Boolean(
    firstUnavailable &&
      (firstUnavailable.runtimeUnavailableKind === "outdated_cli" || isHarnessOutdated(firstUnavailableHarness)),
  );
  const firstUnavailableMissingCLI = Boolean(
    firstUnavailable &&
      !firstUnavailableOutdated &&
      (firstUnavailable.runtimeUnavailableKind === "missing_cli" || firstUnavailableHarness?.installed === false),
  );

  if (onboarding.state === "no_cli" && hasDetectError) {
    return (
      <>
        <button type="button" className="btn primary" disabled={scanningCLIs} onClick={onRetryDetect}>
          <RefreshSpinner active={scanningCLIs} size={13} />
          <span>{scanningCLIs ? L("检测中...", "Checking…") : L("重新检测", "Retry detection")}</span>
        </button>
        <button type="button" className="btn" onClick={() => openTab("cli")}>
          <Terminal size={13} />
          <span>{L("CLI 工具", "CLI Tools")}</span>
        </button>
      </>
    );
  }

  if (onboarding.state === "no_cli") {
    return (
      <>
        <button type="button" className="btn primary" onClick={() => openTab("cli")}>
          <Terminal size={13} />
          <span>{L("安装 CLI", "Install CLI")}</span>
        </button>
        <button type="button" className="btn" disabled={scanningCLIs} onClick={onRescanCLIs}>
          <RefreshSpinner active={scanningCLIs} size={13} />
          <span>{scanningCLIs ? L("扫描中...", "Scanning…") : L("重新扫描", "Rescan")}</span>
        </button>
      </>
    );
  }

  if (onboarding.state === "installed_outdated" && firstOutdated) {
    return (
      <>
        <button type="button" className="btn primary" onClick={() => openTab("cli", firstOutdated.id)}>
          <ArrowUpCircle size={13} />
          <span>{L("去升级", "Upgrade CLI")}</span>
        </button>
        <button type="button" className="btn" disabled={scanningCLIs} onClick={onRetryDetect}>
          <RefreshSpinner active={scanningCLIs} size={13} />
          <span>{scanningCLIs ? L("检测中...", "Checking…") : L("重新检测", "Retry detection")}</span>
        </button>
      </>
    );
  }

  if (onboarding.state === "detect_unknown") {
    return (
      <>
        <button type="button" className="btn primary" disabled={scanningCLIs} onClick={onRetryDetect}>
          <RefreshSpinner active={scanningCLIs} size={13} />
          <span>{scanningCLIs ? L("检测中...", "Checking…") : L("重新检测", "Retry detection")}</span>
        </button>
        {canOpenMembers && (
          <button type="button" className="btn" onClick={() => openTab("members")}>
            <Settings size={13} />
            <span>{L("手动添加", "Add manually")}</span>
          </button>
        )}
      </>
    );
  }

  if (onboarding.state === "installed_unauth" && firstUnauth) {
    const supportsInteractiveLogin =
      canLaunchHarnessLogin(firstUnauth) && Boolean(onRequestHarnessLogin);
    const label = getHarnessInfo(firstUnauth.id).label;
    return (
      <>
        <button
          type="button"
          className="btn primary"
          onClick={() => {
            if (supportsInteractiveLogin && onRequestHarnessLogin) {
              onRequestHarnessLogin({
                adapter: firstUnauth.id,
                reason: firstUnauth.authDetail || undefined,
              });
            } else {
              openTab("accounts", firstUnauth.id);
            }
          }}
        >
          <KeyRound size={13} />
          <span>
            {supportsInteractiveLogin
              ? L(`登录 ${label}`, `Sign in to ${label}`)
              : L(`配置 ${label} 账号`, `Configure ${label}`)}
          </span>
        </button>
        {supportsInteractiveLogin && (
          <button type="button" className="btn" onClick={() => openTab("accounts", firstUnauth.id)}>
            <Settings size={13} />
            <span>{L("账号设置", "Accounts")}</span>
          </button>
        )}
      </>
    );
  }

  if (onboarding.state === "ready_no_members") {
    return (
      <>
        <button type="button" className="btn primary" disabled={scanningCLIs} onClick={onRescanCLIs}>
          {scanningCLIs ? <RefreshSpinner active size={13} /> : <Plus size={13} />}
          <span>
            {scanningCLIs
              ? L("添加中...", "Adding…")
              : L("添加检测到的成员", "Add detected members")}
          </span>
        </button>
        {canOpenMembers && (
          <button type="button" className="btn" onClick={() => openTab("members")}>
            <Settings size={13} />
            <span>{L("成员设置", "Members")}</span>
          </button>
        )}
      </>
    );
  }

  if (onboarding.state === "members_unavailable" && firstUnavailable) {
    const goCLI = firstUnavailableOutdated || firstUnavailableMissingCLI;
    return (
      <>
        <button
          type="button"
          className="btn primary"
          onClick={() => openTab(goCLI ? "cli" : "accounts", firstUnavailable.adapter)}
        >
          {firstUnavailableOutdated ? (
            <ArrowUpCircle size={13} />
          ) : firstUnavailableMissingCLI ? (
            <Terminal size={13} />
          ) : (
            <KeyRound size={13} />
          )}
          <span>
            {firstUnavailableOutdated
              ? L("去升级", "Upgrade CLI")
              : firstUnavailableMissingCLI
                ? L("去安装", "Install CLI")
                : firstUnavailable.accountId
                  ? L("修复绑定账号", "Fix account")
                  : L("修复配置", "Fix config")}
          </span>
        </button>
        {canOpenMembers && (
          <button type="button" className="btn" onClick={() => openTab("members")}>
            <Settings size={13} />
            <span>{L("成员设置", "Members")}</span>
          </button>
        )}
      </>
    );
  }

  return null;
}

export function DraftNoAgentsBanner({
  agents,
  harnesses,
  harnessesError = "",
  harnessesLoading = false,
  onRefreshHarnesses,
  onAgentsChanged,
  onOpenMemberSettings,
  onOpenSettingsTab,
  onRequestHarnessLogin,
}: {
  agents: Agent[];
  harnesses: DetectedHarness[];
  harnessesError?: string;
  harnessesLoading?: boolean;
  onRefreshHarnesses?: (force?: boolean) => Promise<DetectedHarness[] | null>;
  onAgentsChanged?: () => Promise<void>;
  onOpenMemberSettings?: () => void;
  onOpenSettingsTab?: (tab: SettingsTab, focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}) {
  const { L } = useI18n();
  const [scanningCLIs, setScanningCLIs] = useState(false);
  const [cliScanNote, setCliScanNote] = useState("");
  const [cliScanIsError, setCliScanIsError] = useState(false);

  const onboarding = useMemo(
    () => classifyOnboardingState(agents, harnesses),
    [agents, harnesses],
  );
  const harnessById = useMemo(
    () => new Map(harnesses.map((h) => [h.id, h])),
    [harnesses],
  );
  const hasDetectError = Boolean(harnessesError.trim());

  const openTab = (tab: SettingsTab, focusAdapter?: string) => {
    if (onOpenSettingsTab) {
      onOpenSettingsTab(tab, focusAdapter);
      return;
    }
    onOpenMemberSettings?.();
  };

  const handleRetryDetect = async () => {
    if (scanningCLIs) return;
    setScanningCLIs(true);
    setCliScanNote("");
    setCliScanIsError(false);
    try {
      await onRefreshHarnesses?.(true);
    } finally {
      setScanningCLIs(false);
    }
  };

  const handleRescanCLIs = async () => {
    if (scanningCLIs) return;
    setScanningCLIs(true);
    setCliScanNote("");
    setCliScanIsError(false);
    try {
      const res = await api.syncDetectedAgents();
      if (onAgentsChanged) await onAgentsChanged();
      // Pull the freshly probed server cache without triggering a second ?refresh=1 full CLI probe.
      if (onRefreshHarnesses) await onRefreshHarnesses(false);
      if (res.created.length === 0 && res.agents.filter((a) => isAgentReady(a)).length === 0) {
        const skipped = res.skippedUnauthenticated ?? [];
        if (skipped.length > 0) {
          setCliScanNote(
            L(
              `检测到 ${skipped.length} 个本机 CLI 待登录或缺少有效凭证，点右侧即可直接配置`,
              `Found ${skipped.length} local ${skipped.length === 1 ? "CLI" : "CLIs"} awaiting sign-in or credentials. Use the action to configure.`,
            ),
          );
        } else if (res.installedAdapters.length === 0) {
          setCliScanNote(
            L(
              "暂未检测到本机 CLI，点右侧前往安装 Claude Code / Codex / DeepSeek (dsh) 等",
              "No local CLIs detected yet. Open CLI Tools to install Claude Code, Codex, DeepSeek (dsh), etc.",
            ),
          );
        }
      }
    } catch (e) {
      setCliScanIsError(true);
      setCliScanNote(e instanceof Error ? e.message : String(e));
    } finally {
      setScanningCLIs(false);
    }
  };

  if (onboarding.state === "ready") return null;

  if (harnessesLoading && onboarding.state === "no_cli" && !hasDetectError) {
    return (
      <div className="draft-no-agents-bar" role="status">
        <div className="draft-no-agents-copy">
          <div className="draft-no-agents-title">{L("正在检测本机 CLI 环境…", "Checking local CLI environment…")}</div>
          <div className="draft-no-agents-sub">
            {L("静默核对版本与兼容性，不会自动弹出网页登录", "Quietly checking versions and compatibility without opening browser login.")}
          </div>
        </div>
        <div className="draft-no-agents-actions">
          <RefreshSpinner active size={14} />
        </div>
      </div>
    );
  }

  const { title, defaultSub } = getOnboardingBannerCopy(onboarding, hasDetectError, L);
  const canOpenMembers = Boolean(onOpenSettingsTab || onOpenMemberSettings);
  const displaySub =
    cliScanNote || (onboarding.state === "no_cli" && hasDetectError ? harnessesError : defaultSub);
  const subIsError = cliScanIsError || (onboarding.state === "no_cli" && hasDetectError && !cliScanNote);

  return (
    <div className="draft-no-agents-bar" role="status">
      <div className="draft-no-agents-copy">
        <div className="draft-no-agents-title">{title}</div>
        <div className={`draft-no-agents-sub${subIsError ? " is-error" : ""}`}>
          {displaySub}
        </div>
        <DraftOnboardingChips
          onboarding={onboarding}
          harnessById={harnessById}
          openTab={openTab}
          L={L}
        />
      </div>
      <div className="draft-no-agents-actions">
        <DraftOnboardingActions
          onboarding={onboarding}
          harnessById={harnessById}
          hasDetectError={hasDetectError}
          scanningCLIs={scanningCLIs}
          canOpenMembers={canOpenMembers}
          openTab={openTab}
          onRescanCLIs={() => void handleRescanCLIs()}
          onRetryDetect={() => void handleRetryDetect()}
          onRequestHarnessLogin={onRequestHarnessLogin}
          L={L}
        />
      </div>
    </div>
  );
}
