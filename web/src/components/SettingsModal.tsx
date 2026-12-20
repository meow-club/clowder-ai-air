import {
  HardDrive,
  Camera,
  Cat,
  Check,
  ChevronDown,
  ChevronRight,
  GripVertical,
  ImagePlus,
  KeyRound,
  LogIn,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Smartphone,
  Terminal,
  Trash2,
  Users,
  Webhook,
} from "lucide-react";
import { StorageSettingsTab } from "./StorageSettingsTab";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  api,
  formatUIStyleSaveError,
  isAgentReady,
  type AccountsSnapshot,
  type Agent,
  type CompanionSnapshot,
  type DetectedHarness,
  type Locale,
  type LocalePref,
  type Project,
  type UIStyle,
} from "../lib/api";
import { useI18n, type StaticMessageKey } from "../lib/i18n";
import {
  AVATAR_GLYPH_SENTINEL,
  findCatCafePreset,
  getStyleCopy,
  useUIStyle,
} from "../lib/uiStyle";
import {
  FAMILY_AVATARS,
  FAMILY_AVATAR_SUBGROUPS,
  getInitialAvatarGroup,
  localizeFamilyAvatarLabel,
  localizeFamilySubgroupTitle,
  type AvatarGroupId,
} from "../lib/avatarCatalog";
import {
  applyAgentOrder,
  buildMemberUpdatePayload,
  deriveMentionHandle,
  hasMemberChanges,
  pickUniqueMemberName,
  reorderAgentIds,
  supportsFast,
} from "../lib/memberDraft";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { NotificationPrefs } from "../lib/notifications";
import { AccountsSettingsTab } from "./AccountsSettingsTab";
import {
  AgentProfilePane,
  hasAgentProfileContent,
  type AgentProfileSaveFeedback,
} from "./AgentProfilePane";
import { CLIToolsSettingsTab } from "./CLIToolsSettingsTab";
import { DevicesSettingsTab } from "./DevicesSettingsTab";
import { FeedbackView } from "./FeedbackView";
import { GeneralSettingsTab } from "./GeneralSettingsTab";
import { IngressSettingsTab } from "./IngressSettingsTab";
import { PluginsSettingsTab } from "./PluginsSettingsTab";
import { SettingsHeader } from "./SettingsHeader";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "../lib/cliUpdate";
import {
  resolveAgentRuntimeDisplay,
  resolveEffortTier,
  shortenModelLabel,
} from "../lib/topicEffort";
import { fetchCached, getCached, subscribeCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { refreshHarnessesThenNotify } from "../lib/harnessRefresh";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import {
  AVATAR_SIZE,
  AgentAvatar,
  HarnessGlyph,
  getHarnessInfo,
  resolveFormattedAgentRuntime,
  resizeImageToAvatarDataURL,
  syncDetectedHarnesses,
} from "./AgentAvatar";
import {
  ModelPickerPopover,
  formatEffortShort,
  getDisplayModelTitle,
  resolveHarnessModelOptions,
} from "./ModelPickerPopover";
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
  onMigrationStarted: (topic: import("../lib/api").Topic) => void;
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
  initialProvider?: import("../lib/api").ProviderFocus;
  initialTab?: SettingsTab;
  initialPluginId?: string;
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

const MEMBER_AUTOSAVE_DEBOUNCE_MS = 450;
const MEMBER_SAVED_NOTICE_MS = 1800;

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
  const [switchingStyle, setSwitchingStyle] = useState(false);
  const [uiStyleError, setUIStyleError] = useState<{
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null>(null);
  useEffect(() => {
    if (uiStyleError?.retryStyle && uiStyle === uiStyleError.retryStyle) {
      setUIStyleError(null);
    }
    if (uiStyleError?.retryLocale && localePref === uiStyleError.retryLocale) {
      setUIStyleError(null);
    }
  }, [uiStyle, localePref, uiStyleError]);
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);

  // Local CLI Harness detection & multi-account catalog (seeded from shared SWR cache)
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>(
    () => getCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses) ?? [],
  );
  const [accountsSnap, setAccountsSnap] = useState<AccountsSnapshot | null>(
    () => getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null,
  );
  const [cliFocusAdapter, setCliFocusAdapter] = useState<string>();
  const [accountsFocusAdapter, setAccountsFocusAdapter] = useState<string>("");
  const [scanning, setScanning] = useState(false);
  const [syncingDetected, setSyncingDetected] = useState(false);
  const [scanFeedback, setScanFeedback] = useState("");

  // Plan C Master-Detail member state + popovers
  const [selectedId, setSelectedId] = useState<string>(() => agents[0]?.id ?? "");
  const [memberDetailTab, setMemberDetailTab] = useState<"config" | "profile">("config");
  const [draft, setDraft] = useState<Agent | null>(null);
  const [aliasesText, setAliasesText] = useState("");
  const [openPop, setOpenPop] = useState<
    "none" | "add" | "avatar" | "harness" | "account" | "model"
  >("none");
  const [avatarGroup, setAvatarGroup] = useState<AvatarGroupId>("builtin");
  const [savingMember, setSavingMember] = useState(false);
  const [memberNotice, setMemberNotice] = useState("");
  const [memberErr, setMemberErr] = useState("");
  const avatarFileInputRef = useRef<HTMLInputElement>(null);
  const memberAddRef = useRef<HTMLButtonElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (initialTab === "members" && initialFocusMemberAdd) {
      memberAddRef.current?.focus();
    }
  }, [initialTab, initialFocusMemberAdd]);
  const mountedRef = useRef(true);
  const draftRef = useRef<{ draft: Agent | null; aliasesText: string }>({
    draft: null,
    aliasesText: "",
  });
  const activeAgentIdRef = useRef<string>("");
  const syncedAgentSigRef = useRef<string>("");
  const savedAgentByIdRef = useRef<Map<string, Agent>>(new Map());
  const saveTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const savingAgentIdsRef = useRef<Set<string>>(new Set());
  const queuedSaveRef = useRef<Map<string, { draft: Agent; aliasesText: string }>>(new Map());
  const deletedAgentIdsRef = useRef<Set<string>>(new Set());
  const isComposingRef = useRef(false);
  const memberScrollRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const reorderSeqRef = useRef(0);
  const [optimisticOrderIds, setOptimisticOrderIds] = useState<string[] | null>(null);
  const [dragState, setDragState] = useState<{
    id: string;
    fromIndex: number;
    toIndex: number;
    deltaY: number;
    stepHeight: number;
  } | null>(null);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  const clearMemberSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const clearMemberNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const persistMember = useCallback(
    async (targetDraft: Agent, targetAliasesText: string) => {
      const agentId = targetDraft.id;
      if (deletedAgentIdsRef.current.has(agentId)) return;

      const saved = savedAgentByIdRef.current.get(agentId);
      const parsed = buildMemberUpdatePayload(
        targetDraft,
        targetAliasesText,
        saved,
        Array.from(savedAgentByIdRef.current.values()),
      );
      if (!parsed.ok) {
        if (mountedRef.current && activeAgentIdRef.current === agentId) {
          clearMemberNoticeTimer();
          setMemberNotice("");
          setMemberErr(parsed.error);
        }
        return;
      }

      if (saved && !hasMemberChanges(parsed.payload, saved)) {
        if (mountedRef.current && activeAgentIdRef.current === agentId) {
          setMemberErr("");
        }
        return;
      }

      if (savingAgentIdsRef.current.has(agentId)) {
        queuedSaveRef.current.set(agentId, {
          draft: targetDraft,
          aliasesText: targetAliasesText,
        });
        return;
      }

      savingAgentIdsRef.current.add(agentId);
      if (mountedRef.current && activeAgentIdRef.current === agentId) {
        clearMemberNoticeTimer();
        setSavingMember(true);
        setMemberErr("");
        setMemberNotice("");
      }

      try {
        const updated = await api.updateAgent(agentId, parsed.payload);
        savedAgentByIdRef.current.set(updated.id, updated);
        await onAgentsChangedRef.current();
        if (
          mountedRef.current &&
          activeAgentIdRef.current === agentId &&
          !queuedSaveRef.current.has(agentId)
        ) {
          const savedNotice = L("已自动保存", "Auto-saved");
          setMemberNotice(savedNotice);
          clearMemberNoticeTimer();
          noticeTimerRef.current = window.setTimeout(() => {
            noticeTimerRef.current = null;
            if (mountedRef.current) {
              setMemberNotice((cur) => (cur === savedNotice ? "" : cur));
            }
          }, MEMBER_SAVED_NOTICE_MS);
        }
      } catch (e) {
        if (mountedRef.current && activeAgentIdRef.current === agentId) {
          setOpenPop((current) => current === "model" ? "none" : current);
          setMemberErr(e instanceof Error ? e.message : String(e));
        }
      } finally {
        savingAgentIdsRef.current.delete(agentId);
        const queued = queuedSaveRef.current.get(agentId);
        if (queued && !deletedAgentIdsRef.current.has(agentId)) {
          queuedSaveRef.current.delete(agentId);
          void persistMember(queued.draft, queued.aliasesText);
        } else if (mountedRef.current && activeAgentIdRef.current === agentId) {
          setSavingMember(false);
        }
      }
    },
    [clearMemberNoticeTimer],
  );

  const flushPendingMemberSave = useCallback(() => {
    const hadPendingTimer = saveTimerRef.current !== null;
    clearMemberSaveTimer();
    const latest = draftRef.current;
    if (!latest.draft) return;
    if (hadPendingTimer) {
      void persistMember(latest.draft, latest.aliasesText);
      return;
    }
    const saved = savedAgentByIdRef.current.get(latest.draft.id);
    const parsed = buildMemberUpdatePayload(
      latest.draft,
      latest.aliasesText,
      saved,
      Array.from(savedAgentByIdRef.current.values()),
    );
    if (parsed.ok && (!saved || hasMemberChanges(parsed.payload, saved))) {
      void persistMember(latest.draft, latest.aliasesText);
    }
  }, [clearMemberSaveTimer, persistMember]);

  const scheduleMemberSave = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      clearMemberSaveTimer();
      if (immediate) {
        void persistMember(nextDraft, nextAliasesText);
        return;
      }
      if (isComposingRef.current) return;
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const latest = draftRef.current;
        if (latest.draft && latest.draft.id === nextDraft.id) {
          void persistMember(latest.draft, latest.aliasesText);
        }
      }, MEMBER_AUTOSAVE_DEBOUNCE_MS);
    },
    [clearMemberSaveTimer, persistMember],
  );

  const updateMemberDraft = useCallback(
    (nextDraft: Agent, nextAliasesText: string, immediate = false) => {
      draftRef.current = { draft: nextDraft, aliasesText: nextAliasesText };
      setDraft(nextDraft);
      setAliasesText(nextAliasesText);
      scheduleMemberSave(nextDraft, nextAliasesText, immediate);
    },
    [scheduleMemberSave],
  );

  const handleProfileFeedback = useCallback((fb: AgentProfileSaveFeedback) => {
    setSavingMember(fb.saving);
    setMemberErr(fb.error);
    if (fb.notice) {
      setMemberNotice(fb.notice);
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      const msg = fb.notice;
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        if (mountedRef.current) {
          setMemberNotice((cur) => (cur === msg ? "" : cur));
        }
      }, 1800);
    } else if (fb.saving || fb.error) {
      setMemberNotice("");
    }
  }, []);

  const handleProfileSaved = useCallback(async (updated: Agent) => {
    savedAgentByIdRef.current.set(updated.id, updated);
    await onAgentsChangedRef.current();
  }, []);

  const handleCloseModal = useCallback(() => {
    flushPendingMemberSave();
    onClose();
  }, [flushPendingMemberSave, onClose]);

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
      flushPendingMemberSave();
      setOpenPop("none");
      setTab(nextTab);
    },
    [flushPendingMemberSave, tab],
  );

  const handleSelectMember = useCallback(
    (id: string) => {
      if (id === selectedId) return;
      flushPendingMemberSave();
      setSelectedId(id);
    },
    [flushPendingMemberSave, selectedId],
  );

  const displayedAgents = useMemo(
    () => applyAgentOrder(agents, optimisticOrderIds),
    [agents, optimisticOrderIds],
  );

  const commitAgentOrder = useCallback(async (nextIds: string[]) => {
    const seq = ++reorderSeqRef.current;
    setOptimisticOrderIds(nextIds);
    setMemberErr("");
    try {
      const updated = await api.reorderAgents(nextIds);
      await onAgentsChangedRef.current(updated);
      if (mountedRef.current && seq === reorderSeqRef.current) {
        setOptimisticOrderIds(null);
      }
    } catch (e) {
      if (mountedRef.current && seq === reorderSeqRef.current) {
        setOptimisticOrderIds(null);
        setMemberErr(e instanceof Error ? e.message : String(e));
      }
    }
  }, []);

  const handleMemberPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, id: string, fromIndex: number) => {
      if (e.button !== 0 || displayedAgents.length < 2) return;
      dragCleanupRef.current?.();

      const container = memberScrollRef.current;
      const rows = container
        ? Array.from(container.querySelectorAll<HTMLElement>("[data-member-row-id]"))
        : [];
      let stepHeight = 52;
      if (rows.length >= 2) {
        const step = rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top;
        if (step > 0) stepHeight = step;
      } else if (rows.length === 1) {
        const h = rows[0].getBoundingClientRect().height;
        if (h > 0) stepHeight = h + 2;
      }

      const startX = e.clientX;
      const startY = e.clientY;
      const startScrollTop = container?.scrollTop ?? 0;
      const currentOrder = displayedAgents.map((item) => item.id);
      let activated = false;
      let latestToIndex = fromIndex;

      const onMove = (ev: PointerEvent) => {
        if (!activated) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) {
            return;
          }
          activated = true;
          suppressClickRef.current = true;
          document.body.classList.add("is-reordering-members");
        }
        const scrollDelta = (container?.scrollTop ?? 0) - startScrollTop;
        const rawDeltaY = ev.clientY - startY + scrollDelta;
        const minDelta = -fromIndex * stepHeight;
        const maxDelta = (currentOrder.length - 1 - fromIndex) * stepHeight;
        const clampedDeltaY = Math.max(minDelta, Math.min(maxDelta, rawDeltaY));
        const toIndex = Math.max(
          0,
          Math.min(
            currentOrder.length - 1,
            Math.round(fromIndex + clampedDeltaY / stepHeight),
          ),
        );
        latestToIndex = toIndex;
        setDragState({
          id,
          fromIndex,
          toIndex,
          deltaY: clampedDeltaY,
          stepHeight,
        });
      };

      const finish = (commit: boolean) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        dragCleanupRef.current = null;
        document.body.classList.remove("is-reordering-members");
        setDragState(null);
        if (activated) {
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
          if (commit && latestToIndex !== fromIndex) {
            void commitAgentOrder(reorderAgentIds(currentOrder, fromIndex, latestToIndex));
          }
        }
      };

      const onUp = () => finish(true);
      const onCancel = () => finish(false);

      dragCleanupRef.current = () => finish(false);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [commitAgentOrder, displayedAgents],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      dragCleanupRef.current?.();
      flushPendingMemberSave();
      mountedRef.current = false;
      clearMemberNoticeTimer();
    };
  }, [clearMemberNoticeTimer, flushPendingMemberSave]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (openPop !== "none") {
          setOpenPop("none");
          return;
        }
        handleCloseModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleCloseModal, openPop]);

  const loadAccountsSnap = useCallback(async (force = false) => {
    try {
      const snap = await fetchCached(
        VIEW_CACHE_KEYS.accounts,
        () => api.listAccounts(force),
        { force },
      );
      setAccountsSnap(snap);
    } catch {
      // keep existing snapshot
    }
  }, []);

  const loadHarnesses = async (refresh = false): Promise<boolean> => {
    setScanning(true);
    try {
      const list = await fetchCached(
        VIEW_CACHE_KEYS.harnesses,
        () => api.listHarnesses(refresh),
        { force: refresh },
      );
      syncDetectedHarnesses(list);
      setHarnesses(list);
      onHarnessesLoaded?.(list);
      return true;
    } catch {
      // keep existing fallback
      return false;
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    return subscribeCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts, (next) => {
      setAccountsSnap(next);
    });
  }, []);

  useEffect(() => {
    void loadHarnesses(false);
    void loadAccountsSnap(false);
  }, [loadAccountsSnap]);

  useEffect(() => {
    if (harnessesRefreshTick > 0) {
      void loadHarnesses(true);
      void loadAccountsSnap(true);
    }
  }, [harnessesRefreshTick, loadAccountsSnap]);

  useEffect(() => {
    const next = new Map<string, Agent>();
    for (const a of agents) {
      next.set(a.id, a);
    }
    savedAgentByIdRef.current = next;
  }, [agents]);

  useEffect(() => {
    if (agents.length === 0) {
      setSelectedId("");
      return;
    }
    if (!selectedId || !agents.some((a) => a.id === selectedId)) {
      setSelectedId(agents[0].id);
    }
  }, [agents, selectedId]);

  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === selectedId) ?? null,
    [agents, selectedId],
  );

  useEffect(() => {
    const nextId = selectedAgent?.id ?? "";
    const nextSig = selectedAgent
      ? `${selectedAgent.id}|${selectedAgent.displayName}|${selectedAgent.name}|${selectedAgent.customName ? 1 : 0}|${selectedAgent.avatar}|${selectedAgent.accountId ?? ""}|${uiStyle}`
      : "";
    const switchedAgent = nextId !== activeAgentIdRef.current;
    const idleRemoteSync =
      !switchedAgent &&
      nextSig !== syncedAgentSigRef.current &&
      saveTimerRef.current === null &&
      (!nextId || !savingAgentIdsRef.current.has(nextId));
    if (!switchedAgent && !idleRemoteSync) return;
    activeAgentIdRef.current = nextId;
    syncedAgentSigRef.current = nextSig;
    clearMemberNoticeTimer();
    isComposingRef.current = false;

    if (!selectedAgent) {
      draftRef.current = { draft: null, aliasesText: "" };
      setDraft(null);
      setAliasesText("");
      setOpenPop("none");
      setSavingMember(false);
      setMemberNotice("");
      setMemberErr("");
      return;
    }

    const nextDraft: Agent = {
      ...selectedAgent,
      reasoningEffort: selectedAgent.reasoningEffort ?? "",
    };
    const nextAliases = selectedAgent.aliases.join(", ");
    draftRef.current = { draft: nextDraft, aliasesText: nextAliases };
    setDraft(nextDraft);
    setAliasesText(nextAliases);
    setOpenPop("none");
    setSavingMember(false);
    setMemberNotice("");
    setMemberErr("");
  }, [clearMemberNoticeTimer, selectedAgent, uiStyle]);

  const installedHarnesses = useMemo(() => harnesses.filter((h) => h.installed), [harnesses]);
  const readyInstalledHarnesses = useMemo(
    () => installedHarnesses.filter((h) => h.authStatus !== "logged_out"),
    [installedHarnesses],
  );
  const unauthInstalledHarnesses = useMemo(
    () => installedHarnesses.filter((h) => h.authStatus === "logged_out"),
    [installedHarnesses],
  );
  const missingHarnesses = useMemo(() => harnesses.filter((h) => !h.installed), [harnesses]);
  const unaddedInstalledHarnesses = useMemo(
    () => readyInstalledHarnesses.filter((h) => !agents.some((a) => a.adapter === h.id)),
    [readyInstalledHarnesses, agents],
  );

  const currentHarness = useMemo(
    () => (draft ? harnesses.find((h) => h.id === draft.adapter) : undefined),
    [harnesses, draft],
  );

  const currentModelOptions = useMemo(() => {
    if (!draft) return [];
    return resolveHarnessModelOptions(currentHarness, draft.adapter);
  }, [currentHarness, draft]);

  const selectedModelOption = useMemo(() => {
    if (!draft || !draft.model) return null;
    return currentModelOptions.find((m) => m.id === draft.model) ?? null;
  }, [currentModelOptions, draft]);

  const fastSupported = currentHarness?.modelsSource === "live" && !draft?.accountId
    ? supportsFast(selectedModelOption)
    : undefined;

  const availableEffortLevels = useMemo(() => {
    if (!draft) return [];
    if (selectedModelOption) {
      return selectedModelOption.effortLevels ?? [];
    }
    return currentHarness?.defaultEffortLevels ?? [];
  }, [draft, selectedModelOption, currentHarness]);

  const defaultEffortHint = useMemo(() => {
    if (selectedModelOption?.defaultEffort) return selectedModelOption.defaultEffort;
    return currentHarness?.defaultEffort ?? "";
  }, [selectedModelOption, currentHarness]);

  const defaultModelHint = useMemo(() => {
    return currentHarness?.defaultModelLabel || currentHarness?.defaultModel || "";
  }, [currentHarness]);

  const handleSyncDetected = async (adapters?: string[]) => {
    if (syncingDetected) return;
    setMemberErr("");
    setScanFeedback("");
    setSyncingDetected(true);
    try {
      const res = await api.syncDetectedAgents(adapters);
      await onAgentsChanged();
      const skippedCount = res.skippedUnauthenticated?.length ?? 0;
      if (res.created.length > 0) {
        if (!selectedId || agents.length === 0) {
          setSelectedId(res.created[0].id);
        }
        setScanFeedback(
          skippedCount > 0
            ? L(
                `已预置 ${res.created.length} 位成员（跳过 ${skippedCount} 个未登录/缺凭证 CLI）`,
                `Added ${res.created.length} members (skipped ${skippedCount} unauthenticated CLI(s))`,
              )
            : L(`已预置 ${res.created.length} 位成员`, `Added ${res.created.length} members`),
        );
      } else if (res.installedAdapters.length === 0) {
        setScanFeedback(L("暂未检测到已安装的本机 AI CLI", "No installed local AI CLIs detected"));
      } else if (skippedCount > 0) {
        setScanFeedback(
          L(
            `跳过 ${skippedCount} 个未登录或缺少 API Key 的 CLI，请先在「账号」页配置`,
            `Skipped ${skippedCount} CLI(s) missing login or API Key. Configure them in Accounts first.`,
          ),
        );
      } else {
        setScanFeedback(L("本机已就绪 CLI 均已在团队中", "All ready local CLIs are already in your team"));
      }
      void loadHarnesses(true);
    } catch (e) {
      setMemberErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncingDetected(false);
    }
  };

  const handleSelectUIStyle = async (next: UIStyle) => {
    if (switchingStyle) return;
    if (next === uiStyle) {
      setUIStyleError(null);
      return;
    }
    flushPendingMemberSave();
    clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeUIStyle(next);
      // Drop cached member draft only after switch succeeds so switching tabs or closing
      // Settings right after a style toggle never flushes a stale pre-switch resolved name.
      activeAgentIdRef.current = "";
      syncedAgentSigRef.current = "";
      draftRef.current = { draft: null, aliasesText: "" };
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({
          message: formatUIStyleSaveError(e),
          retryStyle: next,
        });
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
    flushPendingMemberSave();
    clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeLocale(next);
      activeAgentIdRef.current = "";
      syncedAgentSigRef.current = "";
      draftRef.current = { draft: null, aliasesText: "" };
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({
          message: formatUIStyleSaveError(e),
          retryLocale: next,
        });
      }
    } finally {
      if (mountedRef.current) setSwitchingStyle(false);
    }
  };

  const handleResetDefaultName = async () => {
    if (!draft) return;
    setMemberErr("");
    clearMemberSaveTimer();
    try {
      const updated = await api.updateAgent(draft.id, {
        ...draft,
        resetDefaultName: true,
      });
      savedAgentByIdRef.current.set(updated.id, updated);
      const nextDraft: Agent = { ...updated, reasoningEffort: updated.reasoningEffort ?? "" };
      draftRef.current = { draft: nextDraft, aliasesText };
      setDraft(nextDraft);
      await onAgentsChangedRef.current();
      const resetNotice = L("已恢复风格默认名", "Restored default style name");
      setMemberNotice(resetNotice);
      clearMemberNoticeTimer();
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        if (mountedRef.current) {
          setMemberNotice((cur) => (cur === resetNotice ? "" : cur));
        }
      }, MEMBER_SAVED_NOTICE_MS);
    } catch (e) {
      setMemberErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleAddFromHarness = async (h: DetectedHarness) => {
    setMemberErr("");
    setOpenPop("none");
    const count = agents.filter((a) => a.adapter === h.id).length;
    const preset = findCatCafePreset(presets, h.id);
    const baseName =
      uiStyle === "catcafe" && preset ? preset.nickname : h.label.split(" ")[0];
    const picked = pickUniqueMemberName(baseName, agents);
    try {
      const created = await api.createAgent({
        name: picked.name,
        displayName: picked.displayName,
        customName: count > 0 || !picked.usedBase,
        avatar: "",
        color: h.color || getHarnessInfo(h.id).color,
        adapter: h.id,
        model: "",
        reasoningEffort: "",
        aliases: [],
        available: true,
      });
      await onAgentsChanged();
      setSelectedId(created.id);
    } catch (e) {
      setMemberErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleUploadAvatar = async (file: File) => {
    if (!draft) return;
    setMemberErr("");
    try {
      const url = await resizeImageToAvatarDataURL(file, 160);
      const latest = draftRef.current;
      const base = latest.draft && latest.draft.id === draft.id ? latest.draft : draft;
      updateMemberDraft({ ...base, avatar: url }, latest.aliasesText, true);
      setOpenPop("none");
    } catch (e) {
      setMemberErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDeleteMember = async () => {
    if (!draft) return;
    const targetId = draft.id;
    setMemberErr("");
    clearMemberSaveTimer();
    deletedAgentIdsRef.current.add(targetId);
    queuedSaveRef.current.delete(targetId);
    try {
      const remaining = agents.filter((a) => a.id !== targetId);
      await api.deleteAgent(targetId);
      await onAgentsChanged();
      setSelectedId(remaining[0]?.id ?? "");
    } catch (e) {
      deletedAgentIdsRef.current.delete(targetId);
      setMemberErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div
      className="settings-backdrop"
      onClick={() => {
        if (openPop !== "none") {
          setOpenPop("none");
          return;
        }
        handleCloseModal();
      }}
    >
      <div
        className={`settings-modal${tab === "feedback" ? " is-feedback" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (openPop !== "none") setOpenPop("none");
        }}
        role="dialog"
        aria-label={t("settings.title")}
      >
        <nav className="settings-nav" aria-label={t("settings.title")}>
          <div className="settings-nav-title">{t("settings.title")}</div>
          <button
            type="button"
            className={`settings-nav-item${tab === "general" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("general")}
          >
            <Settings size={15} />
            <span>{t("settings.tab.general")}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "members" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("members")}
          >
            {uiStyle === "catcafe" ? <Cat size={15} /> : <Users size={15} />}
            <span>{styleCopy.membersNavLabel}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "accounts" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("accounts")}
          >
            <KeyRound size={15} />
            <span>{t("settings.tab.accounts")}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "cli" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("cli")}
          >
            <Terminal size={15} />
            <span>{t("settings.tab.cli")}</span>
            {cliUpdatableCount > 0 && (
              <span className="settings-nav-badge" aria-label={`${cliUpdatableCount}`}>
                {cliUpdatableCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "plugins" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("plugins")}
          >
            <Puzzle size={15} />
            <span>{t("settings.tab.plugins")}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "events" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("events")}
          >
            <Webhook size={15} />
            <span>{t("settings.tab.events")}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "devices" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("devices")}
          >
            <Smartphone size={15} />
            <span>{t("settings.tab.devices")}</span>
          </button>
          <button type="button" className={"settings-nav-item" + (tab === "storage" ? " is-active" : "")}
            onClick={() => handleSelectTab("storage")}>
            <HardDrive size={15} />
            <span>{t("settings.tab.storage")}</span>
          </button>
          <button
            type="button"
            className={`settings-nav-item${tab === "feedback" ? " is-active" : ""}`}
            onClick={() => handleSelectTab("feedback")}
          >
            <Send size={15} />
            <span>{t("settings.tab.feedback")}</span>
          </button>
        </nav>

        <section className="settings-content">
          {tab === "storage" ? (
            <StorageSettingsTab agents={agents} onRegisterProject={onRegisterProject} onClose={handleCloseModal} onWorks={onOpenWorks}
              onPlugins={() => handleSelectTab("plugins")} onTopic={onFeedbackOpenTopic} />
          ) : tab === "devices" ? (
            <DevicesSettingsTab onClose={handleCloseModal} />
          ) : tab === "events" ? (
            <IngressSettingsTab agents={agents} projects={projects} onClose={handleCloseModal} />
          ) : tab === "plugins" ? (
            <PluginsSettingsTab
              initialPluginId={initialPluginId}
              onClose={handleCloseModal}
              onChanged={() => {
                void loadHarnesses(true);
              }}
            />
          ) : tab === "cli" ? (
            <CLIToolsSettingsTab
              focusAdapter={cliFocusAdapter}
              agents={agents}
              onClose={handleCloseModal}
              onUpgraded={() => {
                void loadHarnesses(true);
              }}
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
            /* Pure Master-Detail Split */
            <div className="member-split">
              <div className="member-split-list">
                <div className="member-split-scroll" ref={memberScrollRef}>
                  {displayedAgents.length === 0 ? (
                    <div className="member-split-empty">{styleCopy.emptyMembersLabel}</div>
                  ) : (
                    displayedAgents.map((a, idx) => {
                      const display = resolveAgentRuntimeDisplay(a, harnesses);
                      const spec = resolveFormattedAgentRuntime(a, harnesses);
                      const modelText = display.modelShortLabel || L("默认模型", "Default model");
                      const effortText = display.effortLabel;
                      const tooltipParts = [
                        a.displayName,
                        a.runtimeUnavailable
                          ? L(
                              `未就绪：${a.runtimeUnavailableReason || "未登录或缺少凭证"}`,
                              `Not ready: ${a.runtimeUnavailableReason || "Not signed in or missing credentials"}`,
                            )
                          : spec.fullText,
                        displayedAgents.length > 1 ? L("按住上下拖动调序", "Drag up/down to reorder") : "",
                      ].filter(Boolean);
                      const isDragging = dragState?.id === a.id;
                      let translateY = 0;
                      if (dragState) {
                        if (isDragging) {
                          translateY = dragState.deltaY;
                        } else if (
                          dragState.fromIndex < dragState.toIndex &&
                          idx > dragState.fromIndex &&
                          idx <= dragState.toIndex
                        ) {
                          translateY = -dragState.stepHeight;
                        } else if (
                          dragState.fromIndex > dragState.toIndex &&
                          idx >= dragState.toIndex &&
                          idx < dragState.fromIndex
                        ) {
                          translateY = dragState.stepHeight;
                        }
                      }
                      return (
                        <button
                          key={a.id}
                          type="button"
                          data-member-row-id={a.id}
                          className={`member-list-item${selectedId === a.id ? " is-active" : ""}${!isAgentReady(a) ? " is-dim" : ""}${isDragging ? " is-dragging" : ""}${dragState && !isDragging ? " is-reordering" : ""}${displayedAgents.length > 1 ? " is-draggable" : ""}`}
                          style={
                            translateY !== 0
                              ? { transform: `translateY(${translateY}px)` }
                              : undefined
                          }
                          title={tooltipParts.join(" · ")}
                          onPointerDown={(e) => handleMemberPointerDown(e, a.id, idx)}
                          onClick={(e) => {
                            if (suppressClickRef.current) {
                              suppressClickRef.current = false;
                              e.preventDefault();
                              return;
                            }
                            handleSelectMember(a.id);
                          }}
                          onKeyDown={(e) => {
                            if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                              e.preventDefault();
                              const nextIdx = idx + (e.key === "ArrowUp" ? -1 : 1);
                              if (nextIdx >= 0 && nextIdx < displayedAgents.length) {
                                void commitAgentOrder(
                                  reorderAgentIds(
                                    displayedAgents.map((item) => item.id),
                                    idx,
                                    nextIdx,
                                  ),
                                );
                              }
                            }
                          }}
                        >
                          {displayedAgents.length > 1 && (
                            <span className="member-drag-grip" aria-hidden="true">
                              <GripVertical size={11} />
                            </span>
                          )}
                          <AgentAvatar agent={a} size={AVATAR_SIZE.list} showHarnessCorner />
                          <div className="member-list-txt">
                            <div className="member-list-top">
                              <span className="member-list-name">{a.displayName}</span>
                              {!a.runtimeUnavailable && effortText && (
                                <span
                                  className="member-row-effort"
                                  data-effort-tier={display.effortTier ?? undefined}
                                >
                                  {effortText}
                                </span>
                              )}
                            </div>
                            {a.runtimeUnavailable ? (
                              <span className="member-row-unready">{L("未就绪", "Not ready")}</span>
                            ) : modelText ? (
                              <span className="member-row-model">{modelText}</span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {agents.length > 0 && unaddedInstalledHarnesses.length > 0 && (
                  <div className="member-discovered-box">
                    <div className="member-discovered-head">
                      <span>{L("发现本机新 CLI", "New local CLIs found")}</span>
                      <button
                        type="button"
                        className="member-discovered-all"
                        disabled={syncingDetected}
                        onClick={() =>
                          void handleSyncDetected(unaddedInstalledHarnesses.map((h) => h.id))
                        }
                      >
                        {syncingDetected ? L("加入中…", "Adding…") : L("全部加入", "Add all")}
                      </button>
                    </div>
                    <div className="member-discovered-list">
                      {unaddedInstalledHarnesses.map((h) => (
                        <button
                          key={h.id}
                          type="button"
                          className="member-discovered-item"
                          title={L(`一键预置 ${h.label}`, `Add ${h.label}`)}
                          disabled={syncingDetected}
                          onClick={() => void handleSyncDetected([h.id])}
                        >
                          <HarnessGlyph adapter={h.id} size={18} />
                          <span className="member-discovered-name">{h.label}</span>
                          <Plus size={13} className="member-discovered-plus" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="settings-rail-foot" onClick={(e) => e.stopPropagation()}>
                  <button
                    ref={memberAddRef}
                    type="button"
                    className={`settings-rail-add-btn${openPop === "add" ? " is-open" : ""}`}
                    aria-expanded={openPop === "add"}
                    onClick={() => setOpenPop(openPop === "add" ? "none" : "add")}
                  >
                    <Plus size={13} />
                    <span>{styleCopy.addMemberLabel}</span>
                  </button>

                  {openPop === "add" && (
                    <div className="custom-pop member-add-pop">
                      <div className="custom-pop-sec">{L("已就绪的本机 CLI", "Ready local CLIs")}</div>
                      {readyInstalledHarnesses.length > 0 ? (
                        readyInstalledHarnesses.map((h) => (
                          <button
                            key={h.id}
                            type="button"
                            className="custom-pop-item"
                            title={h.path || h.binary}
                            onClick={() => void handleAddFromHarness(h)}
                          >
                            <HarnessGlyph adapter={h.id} size={15} />
                            <span style={{ flex: 1 }}>{h.label}</span>
                            {h.version && <span className="member-ver">{h.version}</span>}
                          </button>
                        ))
                      ) : (
                        <div className="custom-pop-empty">
                          {scanning
                            ? L("正在扫描本机 CLI...", "Scanning local CLIs...")
                            : unauthInstalledHarnesses.length > 0
                              ? L("已装 CLI 均未完成登录或 API 配置", "Installed CLIs are not signed in or configured")
                              : L("未检测到已装 CLI", "No installed CLIs detected")}
                        </div>
                      )}

                      {unauthInstalledHarnesses.length > 0 && (
                        <>
                          <div className="custom-pop-div" />
                          <div className="custom-pop-sec">{L("已安装 · 需配置凭证", "Installed · Needs credentials")}</div>
                          {unauthInstalledHarnesses.map((h) => (
                            <button
                              key={h.id}
                              type="button"
                              className="custom-pop-item"
                              title={L(
                                `${h.label}（${h.authDetail || "未登录"}）· 点击添加后可前往账号页配置`,
                                `${h.label} (${h.authDetail || "Not signed in"}) · Add then configure in Accounts`,
                              )}
                              onClick={() => void handleAddFromHarness(h)}
                            >
                              <HarnessGlyph adapter={h.id} size={15} />
                              <span style={{ flex: 1, opacity: 0.72 }}>{h.label}</span>
                              <span className="member-ver">{h.authDetail || L("未登录", "Not signed in")}</span>
                            </button>
                          ))}
                        </>
                      )}

                      {missingHarnesses.length > 0 && (
                        <>
                          <div className="custom-pop-div" />
                          <div className="custom-pop-sec">{L("未检测到", "Not detected")}</div>
                          {missingHarnesses.map((h) => (
                            <div key={h.id} className="custom-pop-item is-disabled">
                              <HarnessGlyph adapter={h.id} size={15} />
                              <span style={{ flex: 1 }}>{h.label}</span>
                              <span className="member-ver">{L("未安装", "Not installed")}</span>
                            </div>
                          ))}
                        </>
                      )}

                      <div className="custom-pop-div" />
                      <button
                        type="button"
                        className="custom-pop-item"
                        onClick={() => void loadHarnesses(true)}
                      >
                        <RefreshCw size={13} className={scanning ? "is-spinning" : ""} />
                        <span>{L("重新扫描本机 CLI", "Rescan local CLIs")}</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {draft ? (
                <div className="member-detail">
                  <div className="member-detail-scroll">
                    {memberErr && (
                      <div className="msg-error" style={{ marginLeft: 0 }}>
                        {memberErr}
                      </div>
                    )}

                    {selectedAgent?.runtimeUnavailable && (
                      <div className="member-unready-banner" role="status">
                        <span className="member-unready-text">
                          {L("已从默认成员中隐藏：", "Hidden from default members: ")}
                          {selectedAgent.runtimeUnavailableReason || L("未登录或缺少有效凭证", "Not signed in or missing valid credentials")}
                        </span>
                        <button
                          type="button"
                          className="member-unready-action"
                          onClick={() => {
                            handleSelectTab(currentHarness?.installed === false ? "cli" : "accounts", draft.adapter);
                          }}
                        >
                          {currentHarness?.installed === false ? L("去安装", "Install") : L("去配置", "Configure")}
                        </button>
                      </div>
                    )}

                    {/* Top Hero: Clickable Avatar + Seamless Editable Name */}
                    <div className="member-hero-b">
                      <div
                        className="member-avatar-box"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          ref={avatarFileInputRef}
                          type="file"
                          accept="image/*"
                          style={{ display: "none" }}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handleUploadAvatar(f);
                            e.target.value = "";
                          }}
                        />
                        <button
                          type="button"
                          className="member-avatar-edit"
                          title={L("点击选择猫咪头像、上传图片或还原默认", "Pick a cat avatar, upload an image, or reset to default")}
                          onClick={() => {
                            if (openPop === "avatar") {
                              setOpenPop("none");
                            } else {
                              setAvatarGroup(getInitialAvatarGroup(draft.avatar));
                              setOpenPop("avatar");
                            }
                          }}
                        >
                          <AgentAvatar agent={draft} size={AVATAR_SIZE.hero} showHarnessCorner />
                          <span className="member-avatar-hover">
                            <Camera size={14} />
                          </span>
                        </button>

                        {openPop === "avatar" && (
                          <div
                            className="custom-pop member-avatar-pop"
                            style={{ top: "calc(100% + 6px)", left: 0 }}
                          >
                            <div
                              className="member-avatar-tabs"
                              role="tablist"
                              aria-label={L("头像分组", "Avatar groups")}
                            >
                              <button
                                type="button"
                                role="tab"
                                aria-selected={avatarGroup === "builtin"}
                                className={`member-avatar-tab${avatarGroup === "builtin" ? " is-active" : ""}`}
                                onClick={() => setAvatarGroup("builtin")}
                              >
                                <span>{L("内置猫咪", "Classic")}</span>
                                <span className="member-avatar-tab-count">{presets.length}</span>
                              </button>
                              <button
                                type="button"
                                role="tab"
                                aria-selected={avatarGroup === "family"}
                                className={`member-avatar-tab${avatarGroup === "family" ? " is-active" : ""}`}
                                onClick={() => setAvatarGroup("family")}
                              >
                                <span>{L("定制家族", "Family")}</span>
                                <span className="member-avatar-tab-count">{FAMILY_AVATARS.length}</span>
                              </button>
                            </div>

                            <div className="member-avatar-body thin-scroll" role="tabpanel">
                              {avatarGroup === "builtin" ? (
                                <div className="member-cat-grid">
                                  {presets.map((p) => {
                                    const active =
                                      draft.avatar === p.avatar ||
                                      (!draft.avatar &&
                                        uiStyle === "catcafe" &&
                                        draft.adapter === p.adapter);
                                    return (
                                      <button
                                        key={p.adapter}
                                        type="button"
                                        className={`member-cat-pick${active ? " is-active" : ""}`}
                                        title={`${p.nickname} · ${p.breed} (${p.minimalName})`}
                                        aria-label={`${p.nickname} · ${p.breed}`}
                                        aria-pressed={active}
                                        onClick={() => {
                                          const nextAvatar =
                                            uiStyle === "catcafe" && draft.adapter === p.adapter
                                              ? ""
                                              : p.avatar;
                                          updateMemberDraft(
                                            { ...draft, avatar: nextAvatar },
                                            aliasesText,
                                            true,
                                          );
                                          setOpenPop("none");
                                        }}
                                      >
                                        <img src={p.avatar} alt={p.nickname} />
                                      </button>
                                    );
                                  })}
                                </div>
                              ) : (
                                FAMILY_AVATAR_SUBGROUPS.map((group) => {
                                  const groupTitle = localizeFamilySubgroupTitle(
                                    group,
                                    resolvedLocale,
                                  );
                                  return (
                                    <div key={group.id} className="member-avatar-group">
                                      <div className="member-avatar-subsec">{groupTitle}</div>
                                      <div className="member-cat-grid">
                                        {group.items.map((item) => {
                                          const label = localizeFamilyAvatarLabel(
                                            item,
                                            resolvedLocale,
                                          );
                                          const active = draft.avatar === item.src;
                                          return (
                                            <button
                                              key={item.id}
                                              type="button"
                                              className={`member-cat-pick${active ? " is-active" : ""}`}
                                              title={`${label} · ${groupTitle}`}
                                              aria-label={label}
                                              aria-pressed={active}
                                              onClick={() => {
                                                updateMemberDraft(
                                                  { ...draft, avatar: item.src },
                                                  aliasesText,
                                                  true,
                                                );
                                                setOpenPop("none");
                                              }}
                                            >
                                              <img
                                                src={item.src}
                                                alt={label}
                                                loading="lazy"
                                                decoding="async"
                                              />
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  );
                                })
                              )}
                            </div>
                            <div className="custom-pop-div" />
                            <button
                              type="button"
                              className="custom-pop-item"
                              onClick={() => {
                                setOpenPop("none");
                                avatarFileInputRef.current?.click();
                              }}
                            >
                              <ImagePlus size={14} />
                              <span>{L("上传自定义图片…", "Upload custom image…")}</span>
                            </button>
                            {draft.avatar.trim() !== "" && (
                              <button
                                type="button"
                                className="custom-pop-item"
                                onClick={() => {
                                  updateMemberDraft({ ...draft, avatar: "" }, aliasesText, true);
                                  setOpenPop("none");
                                }}
                              >
                                <RotateCcw size={13} />
                                <span>{L("恢复风格默认头像", "Restore default style avatar")}</span>
                              </button>
                            )}
                            {uiStyle === "catcafe" && draft.avatar !== AVATAR_GLYPH_SENTINEL && (
                              <button
                                type="button"
                                className="custom-pop-item"
                                onClick={() => {
                                  updateMemberDraft(
                                    { ...draft, avatar: AVATAR_GLYPH_SENTINEL },
                                    aliasesText,
                                    true,
                                  );
                                  setOpenPop("none");
                                }}
                              >
                                <HarnessGlyph adapter={draft.adapter} size={14} />
                                <span>{L("固定使用官方图标", "Always use official icon")}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="member-hero-b-txt">
                        <input
                          className="member-name-seamless"
                          value={draft.displayName}
                          onCompositionStart={() => {
                            isComposingRef.current = true;
                          }}
                          onCompositionEnd={(e) => {
                            isComposingRef.current = false;
                            const nextDisplayName = e.currentTarget.value;
                            const prevAutoHandle = deriveMentionHandle(draft.displayName);
                            const shouldSyncName =
                              !draft.name.trim() ||
                              draft.name.toLowerCase() === prevAutoHandle.toLowerCase();
                            updateMemberDraft(
                              {
                                ...draft,
                                displayName: nextDisplayName,
                                name: shouldSyncName
                                  ? deriveMentionHandle(nextDisplayName)
                                  : draft.name,
                              },
                              aliasesText,
                            );
                          }}
                          onChange={(e) => {
                            const nextDisplayName = e.target.value;
                            const prevAutoHandle = deriveMentionHandle(draft.displayName);
                            const shouldSyncName =
                              !draft.name.trim() ||
                              draft.name.toLowerCase() === prevAutoHandle.toLowerCase();
                            updateMemberDraft(
                              {
                                ...draft,
                                displayName: nextDisplayName,
                                name: shouldSyncName
                                  ? deriveMentionHandle(nextDisplayName)
                                  : draft.name,
                              },
                              aliasesText,
                            );
                          }}
                          onBlur={() => flushPendingMemberSave()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isComposingRef.current) {
                              e.currentTarget.blur();
                            }
                          }}
                          placeholder={L("未命名成员", "Unnamed member")}
                          aria-label={L("成员名称", "Member name")}
                        />
                        <div className="member-hero-b-handle-row">
                          <div className="member-hero-b-handle">@{draft.name || "member"}</div>
                          {draft.customName && findCatCafePreset(presets, draft.adapter) && (
                            <button
                              type="button"
                              className="member-reset-name-btn"
                              title={L("恢复跟随当前风格默认名称（猫咖/简约自动切换）", "Restore default style name (switches automatically with style)")}
                              onClick={() => void handleResetDefaultName()}
                            >
                              <RotateCcw size={11} />
                              <span>{L("恢复默认名", "Reset name")}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Member Detail Tabs (Plan C: sticky across member switches) */}
                    <div className="member-detail-tabs" role="tablist" aria-label={L("成员详情页签", "Member detail tabs")}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={memberDetailTab === "config"}
                        className={`member-detail-tab${memberDetailTab === "config" ? " is-active" : ""}`}
                        onClick={() => {
                          setOpenPop("none");
                          setMemberDetailTab("config");
                        }}
                      >
                        <span>{L("运行配置", "Runtime")}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={memberDetailTab === "profile"}
                        className={`member-detail-tab${memberDetailTab === "profile" ? " is-active" : ""}`}
                        onClick={() => {
                          flushPendingMemberSave();
                          setOpenPop("none");
                          setMemberDetailTab("profile");
                        }}
                      >
                        <span>{styleCopy.memberProfileTabLabel}</span>
                        {hasAgentProfileContent(selectedAgent?.profile ?? draft.profile) && (
                          <span className="member-detail-tab-dot" aria-hidden="true" />
                        )}
                      </button>
                    </div>

                    {memberDetailTab === "profile" ? (
                      <AgentProfilePane
                        agent={selectedAgent ?? draft}
                        agents={agents}
                        companion={companion}
                        onProfileSaved={handleProfileSaved}
                        onFeedback={handleProfileFeedback}
                        onOrganizeNow={onOrganizeCompanion}
                        onEnableAutoOrganize={onEnableCompanionAutoOrganize}
                        onOpenCompanionSettings={onOpenCompanionSettings}
                      />
                    ) : (
                      <>
                    {/* Grouped macOS Card 1: Harness & Model */}
                    <div className="inset-group">
                      <div
                        className="inset-row"
                        style={{ position: "relative" }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="inset-label">Harness</span>
                        <button
                          type="button"
                          className={`inset-ghost-btn${openPop === "harness" ? " is-open" : ""}`}
                          onClick={() => setOpenPop(openPop === "harness" ? "none" : "harness")}
                        >
                          <HarnessGlyph adapter={draft.adapter} size={14} />
                          <span>{getHarnessInfo(draft.adapter).label}</span>
                          <ChevronDown size={13} className="custom-select-caret" />
                        </button>

                        {openPop === "harness" && (
                          <div
                            className="custom-pop"
                            style={{ width: 224, top: "calc(100% + 2px)", right: 10 }}
                          >
                            {installedHarnesses.length > 0 && (
                              <>
                                <div className="custom-pop-sec">{L("本机已安装", "Installed locally")}</div>
                                {installedHarnesses.map((h) => (
                                  <button
                                    key={h.id}
                                    type="button"
                                    className="custom-pop-item"
                                    onClick={() => {
                                      updateMemberDraft(
                                        {
                                          ...draft,
                                          adapter: h.id,
                                          codexServiceTier: "",
                                          accountId: "",
                                          model: "",
                                          reasoningEffort: "",
                                        },
                                        aliasesText,
                                        true,
                                      );
                                      setOpenPop("none");
                                    }}
                                  >
                                    <HarnessGlyph adapter={h.id} size={14} />
                                    <span style={{ flex: 1 }}>{h.label}</span>
                                    {draft.adapter === h.id ? (
                                      <Check size={13} color="var(--blue)" />
                                    ) : (
                                      h.version && <span className="member-ver">{h.version}</span>
                                    )}
                                  </button>
                                ))}
                              </>
                            )}
                            {missingHarnesses.length > 0 && (
                              <>
                                <div className="custom-pop-div" />
                                <div className="custom-pop-sec">{L("未检测到", "Not detected")}</div>
                                {missingHarnesses.map((h) => (
                                  <div key={h.id} className="custom-pop-item is-disabled">
                                    <HarnessGlyph adapter={h.id} size={14} />
                                    <span style={{ flex: 1 }}>{h.label}</span>
                                    <span className="member-ver">{L("未安装", "Not installed")}</span>
                                  </div>
                                ))}
                              </>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="inset-div" />

                      {currentHarness?.installed &&
                        (() => {
                          const adapterCap = (accountsSnap?.adapters ?? []).find(
                            (a) => a.id === draft.adapter,
                          );
                          const isBYOK = Boolean(adapterCap?.acceptsApiProviders);
                          const adapterAccounts = (accountsSnap?.accounts ?? []).filter(
                            (a) => a.adapter === draft.adapter,
                          );
                          const unavailable = accountsSnap?.providerTargets?.find((t) => t.id === draft.adapter)?.unavailable;
                          const providerKeyOptions = isBYOK && !unavailable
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
                          const syncedProviderCount = isBYOK && !unavailable
                            ? (accountsSnap?.providers ?? []).filter(
                                (p) => p.targets?.[draft.adapter],
                              ).length
                            : 0;

                          const trimmedAccId = (draft.accountId ?? "").trim();
                          const boundAcc = trimmedAccId
                            ? adapterAccounts.find((a) => a.id === trimmedAccId) ?? null
                            : null;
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
                              {unavailable && <div className="acct-quota-hint">{L("OpenCode 2.x 仅支持跟随本机配置，独立密钥请用 Pi 或 DSH。", "OpenCode 2.x uses local credentials. Use Pi or DSH for per-member keys.")}</div>}
                              <div
                                className="inset-row"
                                style={{ position: "relative" }}
                                onClick={(e) => e.stopPropagation()}
                              >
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
                                          ? L(`跟随当前 ${currentHarness.label} 配置：${hostLabel}`, `Follow active ${currentHarness.label} config: ${hostLabel}`)
                                          : L(`${currentHarness.label} 尚未配置凭据`, `${currentHarness.label} has no credentials configured`)
                                  }
                                  onClick={() =>
                                    setOpenPop(openPop === "account" ? "none" : "account")
                                  }
                                >
                                  <span className={`member-acct-dot ${dotTone}`} />
                                  <span className="inset-value-txt">{triggerLabel}</span>
                                  {(boundAcc || boundProvKey) && (
                                    <span className="member-acct-tag">{L("独立", "Dedicated")}</span>
                                  )}
                                  <ChevronDown size={13} className="custom-select-caret" />
                                </button>

                                {openPop === "account" && (
                                  <div
                                    className="custom-pop member-acct-pop"
                                    style={{ width: 272, top: "calc(100% + 2px)", right: 10 }}
                                  >
                                    <button
                                      type="button"
                                      className="custom-pop-item member-acct-opt"
                                      onClick={() => {
                                        updateMemberDraft(
                                          { ...draft, accountId: "" },
                                          aliasesText,
                                          true,
                                        );
                                        setOpenPop("none");
                                      }}
                                    >
                                      <span
                                        className={`member-acct-dot ${hostLabel ? "is-ok" : "is-warn"}`}
                                      />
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
                                            const optDot = opt.invalid
                                              ? "is-danger"
                                              : opt.active
                                                ? "is-blue"
                                                : "is-ok";
                                            return (
                                              <button
                                                key={opt.id}
                                                type="button"
                                                className={`custom-pop-item member-acct-opt${opt.invalid ? " is-disabled" : ""}`}
                                                disabled={opt.invalid}
                                                onClick={() => {
                                                  updateMemberDraft(
                                                    { ...draft, accountId: opt.id },
                                                    aliasesText,
                                                    true,
                                                  );
                                                  setOpenPop("none");
                                                }}
                                              >
                                                <span className={`member-acct-dot ${optDot}`} />
                                                <span className="member-acct-opt-txt">
                                                  <span className="member-acct-opt-name">
                                                    {opt.label}
                                                  </span>
                                                  {opt.sub && (
                                                    <span className="member-acct-opt-sub">
                                                      {opt.sub}
                                                    </span>
                                                  )}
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
                                            const accDot = acc.lapsed
                                              ? "is-danger"
                                              : acc.active
                                                ? "is-blue"
                                                : "is-ok";
                                            const subText = acc.lapsed
                                              ? L("凭据已失效，请先重登", "Credentials expired; sign in again")
                                              : [
                                                  acc.email && acc.email !== acc.alias
                                                    ? acc.email
                                                    : "",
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
                                                  updateMemberDraft(
                                                    { ...draft, accountId: acc.id },
                                                    aliasesText,
                                                    true,
                                                  );
                                                  setOpenPop("none");
                                                }}
                                              >
                                                <span className={`member-acct-dot ${accDot}`} />
                                                <span className="member-acct-opt-txt">
                                                  <span className="member-acct-opt-name">
                                                    {acc.alias}
                                                  </span>
                                                  {subText && (
                                                    <span className="member-acct-opt-sub">
                                                      {subText}
                                                    </span>
                                                  )}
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
                                          <span style={{ flex: 1 }}>
                                            {L(`立即登录 ${currentHarness.label}`, `Sign in to ${currentHarness.label}`)}
                                          </span>
                                        </button>
                                      )}
                                    <button
                                      type="button"
                                      className="custom-pop-item"
                                      onClick={() => {
                                        handleSelectTab("accounts", draft.adapter);
                                      }}
                                    >
                                      <Plus size={13} />
                                      <span style={{ flex: 1 }}>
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
                        })()}

                      <div
                        className="inset-row"
                        style={{ position: "relative" }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="inset-label">
                          {availableEffortLevels.length > 0 ? L("模型与强度", "Model & effort") : L("模型", "Model")}
                        </span>
                        <button
                          ref={modelTriggerRef}
                          type="button"
                          className={`inset-ghost-btn inset-value-btn${openPop === "model" ? " is-open" : ""}`}
                          title={
                            draft.model
                              ? `${getDisplayModelTitle(draft.adapter, draft.model, currentModelOptions)} (${draft.model})`
                              : defaultModelHint
                                ? L(`CLI 默认 (${defaultModelHint})`, `CLI default (${defaultModelHint})`)
                                : L("CLI 默认", "CLI default")
                          }
                          onClick={() => setOpenPop(openPop === "model" ? "none" : "model")}
                        >
                          <span className="inset-value-txt">
                            {draft.model
                              ? shortenModelLabel(
                                  getDisplayModelTitle(
                                    draft.adapter,
                                    draft.model,
                                    currentModelOptions,
                                  ),
                                )
                              : defaultModelHint
                                ? L(`CLI 默认 · ${shortenModelLabel(defaultModelHint)}`, `CLI default · ${shortenModelLabel(defaultModelHint)}`)
                                : L("CLI 默认", "CLI default")}
                          </span>
                          {availableEffortLevels.length > 0 && (
                            <span
                              className="inset-effort-tag"
                              data-effort-tier={
                                resolveEffortTier(
                                  draft.reasoningEffort || defaultEffortHint,
                                  availableEffortLevels,
                                ) ?? undefined
                              }
                            >
                              {draft.reasoningEffort
                                ? formatEffortShort(draft.reasoningEffort)
                                : defaultEffortHint
                                  ? L(`默认·${formatEffortShort(defaultEffortHint)}`, `Default · ${formatEffortShort(defaultEffortHint)}`)
                                  : L("默认", "Default")}
                            </span>
                          )}
                          {draft.adapter === "codex" && draft.codexServiceTier && (
                            <span className="inset-effort-tag">
                              {draft.codexServiceTier === "default" ? L("标准", "Standard")
                                : fastSupported === false ? L("Fast 不可用", "Fast unavailable") : "Fast"}
                            </span>
                          )}
                          <ChevronDown size={13} className="custom-select-caret" />
                        </button>

                        {openPop === "model" && (
                          <ModelPickerPopover
                            adapter={draft.adapter}
                            harness={currentHarness}
                            options={currentModelOptions}
                            model={draft.model}
                            reasoningEffort={draft.reasoningEffort}
                            serviceTier={draft.codexServiceTier}
                            fastSupported={fastSupported}
                            onSelectTier={(codexServiceTier) =>
                              updateMemberDraft({ ...draft, codexServiceTier }, aliasesText, true)
                            }
                            scanning={scanning}
                            hasReadinessBanner={Boolean(selectedAgent?.runtimeUnavailable)}
                            anchorRef={modelTriggerRef}
                            onSelectModel={(nextModel, nextEffort, shouldClose) => {
                              updateMemberDraft(
                                {
                                  ...draft,
                                  model: nextModel,
                                  reasoningEffort: nextEffort,
                                },
                                aliasesText,
                                true,
                              );
                              if (shouldClose) setOpenPop("none");
                            }}
                            onSelectEffort={(lv) =>
                              updateMemberDraft(
                                { ...draft, reasoningEffort: lv },
                                aliasesText,
                                true,
                              )
                            }
                            onRefresh={() =>
                              void refreshHarnessesThenNotify(
                                () => loadHarnesses(true),
                                () => onAgentsChangedRef.current(),
                              )
                            }
                            onClose={() => setOpenPop("none")}
                          />
                        )}
                      </div>
                    </div>

                    {/* Quiet collapsible advanced options */}
                    <details className="member-adv">
                      <summary>
                        <ChevronRight size={12} />
                        <span>{L("高级选项（@标识 · 别名）", "Advanced (@handle · aliases)")}</span>
                      </summary>
                      <div className="member-adv-body">
                        <div className="settings-grid-2">
                          <div className="field">
                            <label>{L("主 @ 标识", "Primary @ handle")}</label>
                            <input
                              value={draft.name}
                              onCompositionStart={() => {
                                isComposingRef.current = true;
                              }}
                              onCompositionEnd={(e) => {
                                isComposingRef.current = false;
                                updateMemberDraft(
                                  { ...draft, name: e.currentTarget.value },
                                  aliasesText,
                                );
                              }}
                              onChange={(e) =>
                                updateMemberDraft(
                                  { ...draft, name: e.target.value },
                                  aliasesText,
                                )
                              }
                              onBlur={() => flushPendingMemberSave()}
                            />
                          </div>
                          <div className="field">
                            <label>{L("@ 别名（逗号分隔）", "@ aliases (comma-separated)")}</label>
                            <input
                              value={aliasesText}
                              onCompositionStart={() => {
                                isComposingRef.current = true;
                              }}
                              onCompositionEnd={(e) => {
                                isComposingRef.current = false;
                                updateMemberDraft(draft, e.currentTarget.value);
                              }}
                              onChange={(e) => updateMemberDraft(draft, e.target.value)}
                              onBlur={() => flushPendingMemberSave()}
                              placeholder={L("留空即可；可填额外外号", "Optional extra nicknames")}
                            />
                          </div>
                        </div>
                        <label
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            fontSize: "0.89286rem",
                            cursor: "pointer",
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={draft.available}
                            onChange={(e) =>
                              updateMemberDraft(
                                { ...draft, available: e.target.checked },
                                aliasesText,
                                true,
                              )
                            }
                          />
                          <span>{L("启用此成员", "Enable this member")}</span>
                        </label>
                      </div>
                    </details>
                      </>
                    )}
                  </div>

                  <div className="member-detail-foot">
                    <button
                      type="button"
                      className="icon-btn"
                      title={L("移除此成员", "Remove member")}
                      onClick={() => void handleDeleteMember()}
                    >
                      <Trash2 size={14} />
                    </button>
                    <div className="member-autosave-meta" aria-live="polite">
                      {savingMember ? (
                        <span className="member-autosave-saving">{L("保存中...", "Saving...")}</span>
                      ) : memberNotice ? (
                        <span className="member-autosave-saved">
                          <Check size={12} />
                          <span>{memberNotice}</span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="member-detail-empty">
                  <div className="member-empty-onboarding">
                    {unaddedInstalledHarnesses.length > 0 ? (
                      <>
                        <div className="member-empty-glyphs">
                          {unaddedInstalledHarnesses.map((h) => (
                            <span
                              key={h.id}
                              className="member-empty-glyph-chip"
                              title={h.label}
                            >
                              <HarnessGlyph adapter={h.id} size={22} />
                            </span>
                          ))}
                        </div>
                        <div className="member-empty-title">
                          {L(
                            `检测到 ${unaddedInstalledHarnesses.length} 个本机 CLI`,
                            `Detected ${unaddedInstalledHarnesses.length} local CLI(s)`,
                          )}
                        </div>
                        <div className="member-empty-desc">
                          {L(
                            "可直接预置为团队成员，模型与配置默认跟随各 CLI 自身设置。",
                            "Add them as team members right away. Models and defaults follow each CLI's own settings.",
                          )}
                        </div>
                        <div className="member-empty-actions">
                          <button
                            type="button"
                            className="btn primary"
                            disabled={syncingDetected}
                            onClick={() => void handleSyncDetected()}
                          >
                            <Plus size={14} />
                            <span>{syncingDetected ? L("预置中...", "Adding...") : L("一键预置全部成员", "Add all members")}</span>
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={scanning || syncingDetected}
                            onClick={() => void loadHarnesses(true)}
                          >
                            <RefreshCw size={13} className={scanning ? "is-spinning" : ""} />
                            <span>{L("重新扫描", "Rescan")}</span>
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="member-empty-title">{L("尚未检测到本机 AI CLI", "No local AI CLIs detected")}</div>
                        <div className="member-empty-desc">
                          {L(
                            "安装 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI 后，点下方按钮即可自动扫描并预置团队成员。",
                            "Install Claude Code, Codex, DeepSeek (dsh), or another supported CLI, then click below to scan and add members.",
                          )}
                        </div>
                        <div className="member-empty-actions">
                          <button
                            type="button"
                            className="btn primary"
                            disabled={scanning || syncingDetected}
                            onClick={() => void handleSyncDetected()}
                          >
                            <RefreshCw
                              size={13}
                              className={scanning || syncingDetected ? "is-spinning" : ""}
                            />
                            <span>
                              {scanning || syncingDetected ? L("正在扫描...", "Scanning...") : L("扫描本机 CLI", "Scan local CLIs")}
                            </span>
                          </button>
                        </div>
                      </>
                    )}
                    {scanFeedback && <div className="member-empty-feedback">{scanFeedback}</div>}
                    {memberErr && <div className="member-empty-err">{memberErr}</div>}
                  </div>
                </div>
              )}
            </div>
          ) : (
            tab === "feedback" ? (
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
            )
          )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
