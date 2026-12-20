import {
  Cat,
  HardDrive,
  KeyRound,
  Puzzle,
  Send,
  Settings,
  Smartphone,
  Terminal,
  Users,
  Webhook,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  api,
  formatUIStyleSaveError,
  type AccountsSnapshot,
  type Agent,
  type CompanionSnapshot,
  type DetectedHarness,
  type Locale,
  type LocalePref,
  type Project,
  type ProviderFocus,
  type Topic,
  type UIStyle,
} from "../lib/api";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "../lib/cliUpdate";
import { useI18n, type StaticMessageKey } from "../lib/i18n";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { NotificationPrefs } from "../lib/notifications";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { VIEW_CACHE_KEYS, fetchCached, getCached, subscribeCached } from "../lib/viewCache";
import { AccountsSettingsTab } from "./AccountsSettingsTab";
import { syncDetectedHarnesses } from "./AgentAvatar";
import { CLIToolsSettingsTab } from "./CLIToolsSettingsTab";
import { DevicesSettingsTab } from "./DevicesSettingsTab";
import { FeedbackView } from "./FeedbackView";
import { GeneralSettingsTab } from "./GeneralSettingsTab";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import { IngressSettingsTab } from "./IngressSettingsTab";
import { PluginsSettingsTab } from "./PluginsSettingsTab";
import { SettingsHeader } from "./SettingsHeader";
import { StorageSettingsTab } from "./StorageSettingsTab";
import { MembersPane } from "./settings/MembersPane";
import { useMembersDraft } from "./settings/useMembersDraft";
import "./SettingsModal.css";

export type ThemePref = "light" | "dark" | "system";
export type SettingsTab =
  | "general"
  | "members"
  | "accounts"
  | "cli"
  | "plugins"
  | "events"
  | "devices"
  | "storage"
  | "feedback";

interface SettingsModalProps {
  onMigrationStarted: (topic: Topic) => void;
  agents: Agent[];
  projects?: Project[];
  companion?: CompanionSnapshot | null;
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  newTopicButtonPosition: NewTopicButtonPosition;
  replyFoldMode: ReplyFoldMode;
  onRetryBadge?: () => void;
  notificationPrefs: NotificationPrefs;
  onOpenTrend?: (id: string) => void;
  initialProvider?: ProviderFocus;
  initialTab?: SettingsTab;
  initialPluginId?: string;
  initialMemberId?: string;
  initialFocusMemberAdd?: boolean;
  harnessesRefreshTick?: number;
  onChangeTheme: (pref: ThemePref) => void;
  onChangeUIStyle: (style: UIStyle) => Promise<void> | void;
  onChangeLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onChangeReplyFoldMode: (mode: ReplyFoldMode) => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
  onAgentsChanged: (nextAgents?: Agent[]) => Promise<void> | void;
  onHarnessesLoaded?: (harnesses: DetectedHarness[]) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOrganizeCompanion?: () => Promise<void> | void;
  onEnableCompanionAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
  onRegisterProject: (path: string) => Promise<unknown>;
  onOpenWorks: () => void;
  onFeedbackOpenTopic: (topicId: string) => void;
  onFeedbackCreateAnalysisTopic: (input: {
    agentId: string;
    title: string;
    prompt: string;
  }) => Promise<{ id: string; title: string }>;
  onClose: () => void;
}

const TAB_TITLE_KEYS: Record<SettingsTab, StaticMessageKey> = {
  general: "settings.tab.general",
  members: "settings.tab.members",
  accounts: "settings.tab.accounts",
  cli: "settings.tab.cli",
  plugins: "settings.tab.plugins",
  events: "settings.tab.events",
  devices: "settings.tab.devices",
  storage: "settings.tab.storage",
  feedback: "settings.tab.feedback",
};

export function SettingsModal({
  onMigrationStarted,
  agents,
  projects = [],
  companion = null,
  themePref,
  uiStyle,
  localePref,
  resolvedLocale,
  newTopicButtonPosition,
  replyFoldMode,
  onRetryBadge,
  notificationPrefs,
  onOpenTrend,
  initialProvider,
  initialTab = "general",
  initialPluginId,
  initialMemberId,
  initialFocusMemberAdd = false,
  harnessesRefreshTick = 0,
  onChangeTheme,
  onChangeUIStyle,
  onChangeLocale,
  onChangeNewTopicButtonPosition,
  onChangeReplyFoldMode,
  onChangeNotificationPrefs,
  onAgentsChanged,
  onHarnessesLoaded,
  onRequestHarnessLogin,
  onOrganizeCompanion,
  onEnableCompanionAutoOrganize,
  onOpenCompanionSettings,
  onRegisterProject,
  onOpenWorks,
  onFeedbackOpenTopic,
  onFeedbackCreateAnalysisTopic,
  onClose,
}: SettingsModalProps) {
  const { presets } = useUIStyle();
  const { t, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);

  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [switchingStyle, setSwitchingStyle] = useState(false);
  const [uiStyleError, setUIStyleError] = useState<{
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null>(null);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>(
    () => getCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses) ?? [],
  );
  const [accountsSnap, setAccountsSnap] = useState<AccountsSnapshot | null>(
    () => getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null,
  );
  const [cliFocusAdapter, setCliFocusAdapter] = useState<string>();
  const [accountsFocusAdapter, setAccountsFocusAdapter] = useState<string>("");
  const [scanning, setScanning] = useState(false);

  const mountedRef = useRef(true);
  const memberAddRef = useRef<HTMLButtonElement>(null);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (uiStyleError?.retryStyle && uiStyle === uiStyleError.retryStyle) setUIStyleError(null);
    if (uiStyleError?.retryLocale && localePref === uiStyleError.retryLocale) setUIStyleError(null);
  }, [uiStyle, localePref, uiStyleError]);

  useEffect(() => {
    if (initialTab === "members" && initialFocusMemberAdd) {
      memberAddRef.current?.focus();
    }
  }, [initialTab, initialFocusMemberAdd]);

  const loadAccountsSnap = useCallback(async (force = false) => {
    try {
      const snap = await fetchCached(VIEW_CACHE_KEYS.accounts, () => api.listAccounts(force), {
        force,
      });
      setAccountsSnap(snap);
    } catch {
      // keep existing snapshot
    }
  }, []);

  const loadHarnesses = useCallback(
    async (refresh = false): Promise<boolean> => {
      setScanning(true);
      try {
        const list = await fetchCached(VIEW_CACHE_KEYS.harnesses, () => api.listHarnesses(refresh), {
          force: refresh,
        });
        syncDetectedHarnesses(list);
        setHarnesses(list);
        onHarnessesLoaded?.(list);
        return true;
      } catch {
        return false;
      } finally {
        setScanning(false);
      }
    },
    [onHarnessesLoaded],
  );

  useEffect(() => {
    return subscribeCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts, (next) => {
      setAccountsSnap(next);
    });
  }, []);

  useEffect(() => {
    void loadHarnesses(false);
    void loadAccountsSnap(false);
  }, [loadHarnesses, loadAccountsSnap]);

  useEffect(() => {
    if (harnessesRefreshTick > 0) {
      void loadHarnesses(true);
      void loadAccountsSnap(true);
    }
  }, [harnessesRefreshTick, loadHarnesses, loadAccountsSnap]);

  const members = useMembersDraft({
    agents,
    harnesses,
    presets,
    uiStyle,
    initialMemberId,
    onAgentsChanged,
    loadHarnesses,
    L,
  });

  const handleCloseModal = useCallback(() => {
    members.flushPendingMemberSave();
    onClose();
  }, [members, onClose]);

  const handleSelectTab = useCallback(
    (nextTab: SettingsTab, focusAdapter?: string) => {
      if (nextTab === "cli") {
        setCliFocusAdapter(focusAdapter);
      } else if (focusAdapter !== undefined) {
        setAccountsFocusAdapter(focusAdapter);
      } else if (nextTab === "accounts") {
        setAccountsFocusAdapter("");
      }
      if (nextTab === tab) return;
      members.flushPendingMemberSave();
      members.setOpenPop("none");
      setTab(nextTab);
    },
    [members, tab],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (members.openPop !== "none") {
          members.setOpenPop("none");
          return;
        }
        handleCloseModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleCloseModal, members]);

  const handleSelectUIStyle = async (next: UIStyle) => {
    if (switchingStyle) return;
    if (next === uiStyle) {
      setUIStyleError(null);
      return;
    }
    members.flushPendingMemberSave();
    members.clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeUIStyle(next);
      members.clearMemberDraftAfterStyleSwitch();
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({ message: formatUIStyleSaveError(e), retryStyle: next });
      }
    } finally {
      if (mountedRef.current) setSwitchingStyle(false);
    }
  };

  const handleSelectLocale = async (next: LocalePref) => {
    if (switchingStyle) return;
    if (next === localePref) {
      setUIStyleError(null);
      return;
    }
    members.flushPendingMemberSave();
    members.clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeLocale(next);
      members.clearMemberDraftAfterStyleSwitch();
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({ message: formatUIStyleSaveError(e), retryLocale: next });
      }
    } finally {
      if (mountedRef.current) setSwitchingStyle(false);
    }
  };

  return (
    <div
      className="settings-backdrop"
      onClick={() => {
        if (members.openPop !== "none") {
          members.setOpenPop("none");
          return;
        }
        handleCloseModal();
      }}
    >
      <div
        className={`settings-modal${tab === "feedback" ? " is-feedback" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (members.openPop !== "none") members.setOpenPop("none");
        }}
        role="dialog"
        aria-label={t("settings.title")}
      >
        <nav className="settings-nav" aria-label={t("settings.title")}>
          <div className="settings-nav-title">{t("settings.title")}</div>
          {(
            [
              ["general", <Settings size={15} />, t("settings.tab.general")],
              ["members", uiStyle === "catcafe" ? <Cat size={15} /> : <Users size={15} />, styleCopy.membersNavLabel],
              ["accounts", <KeyRound size={15} />, t("settings.tab.accounts")],
              ["cli", <Terminal size={15} />, t("settings.tab.cli")],
              ["plugins", <Puzzle size={15} />, t("settings.tab.plugins")],
              ["events", <Webhook size={15} />, t("settings.tab.events")],
              ["devices", <Smartphone size={15} />, t("settings.tab.devices")],
              ["storage", <HardDrive size={15} />, t("settings.tab.storage")],
              ["feedback", <Send size={15} />, t("settings.tab.feedback")],
            ] as const
          ).map(([id, icon, label]) => (
            <button
              key={id}
              type="button"
              className={`settings-nav-item${tab === id ? " is-active" : ""}`}
              onClick={() => handleSelectTab(id)}
            >
              {icon}
              <span>{label}</span>
              {id === "cli" && cliUpdatableCount > 0 && (
                <span className="settings-nav-badge" aria-label={`${cliUpdatableCount}`}>
                  {cliUpdatableCount}
                </span>
              )}
            </button>
          ))}
        </nav>

        <section className="settings-content">
          {tab === "storage" ? (
            <StorageSettingsTab
              hasProjects={projects.length > 0}
              agents={agents}
              onRegisterProject={onRegisterProject}
              onClose={handleCloseModal}
              onWorks={onOpenWorks}
              onPlugins={() => handleSelectTab("plugins")}
              onTopic={onFeedbackOpenTopic}
            />
          ) : tab === "devices" ? (
            <DevicesSettingsTab onClose={handleCloseModal} />
          ) : tab === "events" ? (
            <IngressSettingsTab agents={agents} projects={projects} onClose={handleCloseModal} />
          ) : tab === "plugins" ? (
            <PluginsSettingsTab
              initialPluginId={initialPluginId}
              onClose={handleCloseModal}
              onChanged={() => void loadHarnesses(true)}
            />
          ) : tab === "cli" ? (
            <CLIToolsSettingsTab
              focusAdapter={cliFocusAdapter}
              agents={agents}
              onClose={handleCloseModal}
              onUpgraded={() => void loadHarnesses(true)}
            />
          ) : tab === "accounts" ? (
            <AccountsSettingsTab
              onOpenTrend={onOpenTrend}
              onOpenCLITools={(id) => handleSelectTab("cli", id)}
              agents={agents}
              initialProvider={accountsFocusAdapter ? undefined : initialProvider}
              initialAdapter={accountsFocusAdapter || undefined}
              onClose={handleCloseModal}
              onAccountsChanged={() => {
                void loadHarnesses(true);
                void onAgentsChangedRef.current();
              }}
            />
          ) : (
            <>
              <SettingsHeader
                title={tab === "members" ? styleCopy.membersTitle : t(TAB_TITLE_KEYS[tab])}
                onClose={handleCloseModal}
              />

              {tab === "members" ? (
                <MembersPane
                  members={members}
                  agents={agents}
                  companion={companion}
                  harnesses={harnesses}
                  accountsSnap={accountsSnap}
                  presets={presets}
                  uiStyle={uiStyle}
                  resolvedLocale={resolvedLocale}
                  initialMemberId={initialMemberId}
                  scanning={scanning}
                  memberAddRef={memberAddRef}
                  emptyMembersLabel={styleCopy.emptyMembersLabel}
                  addMemberLabel={styleCopy.addMemberLabel}
                  memberProfileTabLabel={styleCopy.memberProfileTabLabel}
                  loadHarnesses={loadHarnesses}
                  onAgentsChanged={() => onAgentsChangedRef.current()}
                  onSelectTab={handleSelectTab}
                  onRequestHarnessLogin={onRequestHarnessLogin}
                  onOrganizeCompanion={onOrganizeCompanion}
                  onEnableCompanionAutoOrganize={onEnableCompanionAutoOrganize}
                  onOpenCompanionSettings={onOpenCompanionSettings}
                />
              ) : tab === "feedback" ? (
                <FeedbackView
                  agents={agents}
                  onOpenTopic={onFeedbackOpenTopic}
                  onOpenMemberSettings={() => handleSelectTab("members")}
                  onCreateAnalysisTopic={onFeedbackCreateAnalysisTopic}
                />
              ) : (
                <GeneralSettingsTab
                  migrationAgents={agents}
                  onMigrationStarted={onMigrationStarted}
                  onOpenMigrationTopic={onFeedbackOpenTopic}
                  onConfigureMembers={() => handleSelectTab("members")}
                  themePref={themePref}
                  uiStyle={uiStyle}
                  localePref={localePref}
                  resolvedLocale={resolvedLocale}
                  newTopicButtonPosition={newTopicButtonPosition}
                  replyFoldMode={replyFoldMode}
                  switchingStyle={switchingStyle}
                  uiStyleError={uiStyleError}
                  onRetryBadge={onRetryBadge}
                  notificationPrefs={notificationPrefs}
                  onChangeTheme={onChangeTheme}
                  onSelectUIStyle={handleSelectUIStyle}
                  onSelectLocale={handleSelectLocale}
                  onChangeNewTopicButtonPosition={onChangeNewTopicButtonPosition}
                  onChangeReplyFoldMode={onChangeReplyFoldMode}
                  onDismissUIStyleError={() => setUIStyleError(null)}
                  onChangeNotificationPrefs={onChangeNotificationPrefs}
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
