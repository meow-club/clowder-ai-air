import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type CatCafePreset,
  type DetectedHarness,
  type UIStyle,
} from "../../lib/api";
import type { AvatarGroupId } from "../../lib/avatarCatalog";
import {
  buildMemberUpdatePayload,
  hasMemberChanges,
  pickUniqueMemberName,
} from "../../lib/memberDraft";
import { findCatCafePreset } from "../../lib/uiStyle";
import { getHarnessInfo, resizeImageToAvatarDataURL } from "../AgentAvatar";
import type { AgentProfileSaveFeedback } from "../AgentProfilePane";
import { useMemberDragReorder } from "./useMemberDragReorder";

export type MemberPopover = "none" | "add" | "avatar" | "harness" | "account" | "model";

const MEMBER_AUTOSAVE_DEBOUNCE_MS = 450;
const MEMBER_SAVED_NOTICE_MS = 1800;

export interface UseMembersDraftOptions {
  agents: Agent[];
  harnesses: DetectedHarness[];
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  initialMemberId?: string;
  onAgentsChanged: (nextAgents?: Agent[]) => Promise<void> | void;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  L: (zh: string, en: string) => string;
}

export function useMembersDraft({
  agents,
  harnesses,
  presets,
  uiStyle,
  initialMemberId,
  onAgentsChanged,
  loadHarnesses,
  L,
}: UseMembersDraftOptions) {
  const [selectedId, setSelectedId] = useState<string>(() => initialMemberId ?? agents[0]?.id ?? "");
  const [memberDetailTab, setMemberDetailTab] = useState<"config" | "profile">("config");
  const [draft, setDraft] = useState<Agent | null>(null);
  const [aliasesText, setAliasesText] = useState("");
  const [openPop, setOpenPop] = useState<MemberPopover>("none");
  const [avatarGroup, setAvatarGroup] = useState<AvatarGroupId>("builtin");
  const [savingMember, setSavingMember] = useState(false);
  const [memberNotice, setMemberNotice] = useState("");
  const [memberErr, setMemberErr] = useState("");
  const [syncingDetected, setSyncingDetected] = useState(false);
  const [scanFeedback, setScanFeedback] = useState("");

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
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  const {
    displayedAgents,
    dragState,
    memberScrollRef,
    suppressClickRef,
    commitAgentOrder,
    handleMemberPointerDown,
  } = useMemberDragReorder({
    agents,
    onAgentsChangedRef,
    onError: setMemberErr,
  });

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
          setOpenPop((current) => (current === "model" ? "none" : current));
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
    [clearMemberNoticeTimer, L],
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

  const clearMemberDraftAfterStyleSwitch = useCallback(() => {
    activeAgentIdRef.current = "";
    syncedAgentSigRef.current = "";
    draftRef.current = { draft: null, aliasesText: "" };
  }, []);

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

  const handleSelectMember = useCallback(
    (id: string) => {
      if (id === selectedId) return;
      flushPendingMemberSave();
      setSelectedId(id);
    },
    [flushPendingMemberSave, selectedId],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      flushPendingMemberSave();
      mountedRef.current = false;
      clearMemberNoticeTimer();
    };
  }, [clearMemberNoticeTimer, flushPendingMemberSave]);

  useEffect(() => {
    const next = new Map<string, Agent>();
    for (const a of agents) next.set(a.id, a);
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

  const handleSyncDetected = async (adapters?: string[]) => {
    if (syncingDetected) return;
    setMemberErr("");
    setScanFeedback("");
    setSyncingDetected(true);
    try {
      const res = await api.syncDetectedAgents(adapters);
      await onAgentsChangedRef.current();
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
        setScanFeedback(
          L("本机已就绪 CLI 均已在团队中", "All ready local CLIs are already in your team"),
        );
      }
      void loadHarnesses(true);
    } catch (e) {
      setMemberErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncingDetected(false);
    }
  };

  const handleResetDefaultName = async () => {
    if (!draft) return;
    setMemberErr("");
    clearMemberSaveTimer();
    try {
      const updated = await api.updateAgent(draft.id, { ...draft, resetDefaultName: true });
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
    const baseName = uiStyle === "catcafe" && preset ? preset.nickname : h.label.split(" ")[0];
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
      await onAgentsChangedRef.current();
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
      await onAgentsChangedRef.current();
      setSelectedId(remaining[0]?.id ?? "");
    } catch (e) {
      deletedAgentIdsRef.current.delete(targetId);
      setMemberErr(e instanceof Error ? e.message : String(e));
    }
  };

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

  return {
    selectedId,
    selectedAgent,
    memberDetailTab,
    setMemberDetailTab,
    draft,
    aliasesText,
    openPop,
    setOpenPop,
    avatarGroup,
    setAvatarGroup,
    savingMember,
    memberNotice,
    memberErr,
    syncingDetected,
    scanFeedback,
    displayedAgents,
    dragState,
    memberScrollRef,
    suppressClickRef,
    isComposingRef,
    installedHarnesses,
    readyInstalledHarnesses,
    unauthInstalledHarnesses,
    missingHarnesses,
    unaddedInstalledHarnesses,
    clearMemberSaveTimer,
    flushPendingMemberSave,
    clearMemberDraftAfterStyleSwitch,
    updateMemberDraft,
    handleProfileFeedback,
    handleProfileSaved,
    handleSelectMember,
    commitAgentOrder,
    handleMemberPointerDown,
    handleSyncDetected,
    handleResetDefaultName,
    handleAddFromHarness,
    handleUploadAvatar,
    handleDeleteMember,
  };
}
