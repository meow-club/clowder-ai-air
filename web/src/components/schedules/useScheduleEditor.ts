import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type Project,
  type Schedule,
  type ScheduleCheckResult,
  type ScheduleRunSummary,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { CRON_PRESET_EXPRS, createEmptyDraft, scheduleToDraft, type DraftState } from "./scheduleUtils";

export interface UseScheduleEditorArgs {
  agents: Agent[];
  projects: Project[];
  schedules: Schedule[];
  refreshRevision: number;
  onRefresh: () => Promise<void>;
}

export function useScheduleEditor({
  agents,
  projects,
  schedules,
  refreshRevision,
  onRefresh,
}: UseScheduleEditorArgs) {
  const { L } = useI18n();
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [runs, setRuns] = useState<ScheduleRunSummary[]>([]);
  const [customCronOpen, setCustomCronOpen] = useState(false);
  const [checkSectionOpen, setCheckSectionOpen] = useState(false);
  const [testingCheck, setTestingCheck] = useState(false);
  const [testResult, setTestResult] = useState<ScheduleCheckResult | null>(null);
  const [testResultFromRun, setTestResultFromRun] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState("");
  const [runningNow, setRunningNow] = useState(false);
  const [importing, setImporting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const debounceRef = useRef<number | null>(null);
  const savedHideRef = useRef<number | null>(null);
  const runsSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      if (savedHideRef.current !== null) window.clearTimeout(savedHideRef.current);
    };
  }, []);

  const flashSaved = useCallback(() => {
    setSaveState("saved");
    setSaveError("");
    if (savedHideRef.current !== null) window.clearTimeout(savedHideRef.current);
    savedHideRef.current = window.setTimeout(() => {
      setSaveState((prev) => (prev === "saved" ? "idle" : prev));
    }, 1800);
  }, []);

  // Sync selection when schedules load or change remotely.
  useEffect(() => {
    if (draft?.isNew) return;
    if (schedules.length === 0) {
      setSelectedId("");
      setDraft(null);
      return;
    }
    const found = schedules.find((s) => s.id === selectedId) ?? schedules[0];
    if (found && found.id !== selectedId) {
      setSelectedId(found.id);
      setDraft(scheduleToDraft(found));
      setCustomCronOpen(!CRON_PRESET_EXPRS.has(found.cronExpr.trim()));
      setCheckSectionOpen(Boolean(found.checkCmd?.trim()));
      setTestResult(null);
      setTestResultFromRun(false);
      setConfirmDelete(false);
      setSaveState("idle");
      setSaveError("");
    } else if (found && !draft) {
      setDraft(scheduleToDraft(found));
      setCustomCronOpen(!CRON_PRESET_EXPRS.has(found.cronExpr.trim()));
      setCheckSectionOpen(Boolean(found.checkCmd?.trim()));
    } else if (found && draft && draft.id === found.id && saveState !== "saving") {
      // Refresh server-managed topicId if updated externally (e.g. RunNow created topic).
      if (found.topicId !== draft.topicId && !draft.topicId) {
        setDraft((prev) => (prev ? { ...prev, topicId: found.topicId ?? "" } : prev));
      }
    }
  }, [schedules, selectedId, draft, saveState]);

  const selectedSchedule = useMemo(
    () => schedules.find((s) => s.id === selectedId) ?? null,
    [schedules, selectedId],
  );

  const loadRuns = useCallback(async (id: string) => {
    const seq = ++runsSeqRef.current;
    if (!id || id === "__new__") {
      setRuns([]);
      return;
    }
    const cacheKey = `${VIEW_CACHE_KEYS.scheduleRunsPrefix}${id}`;
    const hit = getCached<ScheduleRunSummary[]>(cacheKey);
    if (hit) {
      setRuns(hit);
    }
    try {
      const res = await api.listScheduleRuns(id);
      if (seq !== runsSeqRef.current) return;
      const next = res.runs ?? [];
      setCached(cacheKey, next, {
        bucketPrefix: VIEW_CACHE_KEYS.scheduleRunsPrefix,
        maxBucketEntries: 24,
      });
      setRuns(next);
    } catch {
      if (seq === runsSeqRef.current && !hit) setRuns([]);
    }
  }, []);

  useEffect(() => {
    if (!selectedId || draft?.isNew) {
      runsSeqRef.current++;
      setRuns([]);
      return;
    }
    void loadRuns(selectedId);
  }, [selectedId, draft?.isNew, refreshRevision, loadRuns]);

  const persistPatch = useCallback(
    async (nextDraft: DraftState) => {
      if (nextDraft.isNew) return;
      if (!nextDraft.name.trim()) {
        setSaveState("error");
        setSaveError(L("任务名称不能为空", "Schedule name cannot be empty"));
        return;
      }
      if (!nextDraft.prompt.trim()) {
        setSaveState("error");
        setSaveError(L("执行指令不能为空", "Prompt cannot be empty"));
        return;
      }
      setSaveState("saving");
      setSaveError("");
      try {
        await api.updateSchedule(nextDraft.id, {
          name: nextDraft.name.trim(),
          cronExpr: nextDraft.cronExpr.trim(),
          timezone: nextDraft.timezone.trim() || "Asia/Shanghai",
          prompt: nextDraft.prompt.trim(),
          checkCmd: nextDraft.checkCmd.trim(),
          checkTimeoutSec: nextDraft.checkTimeoutSec || 30,
          agentIds: nextDraft.agentIds,
          projectPaths: nextDraft.projectPaths,
          topicMode: nextDraft.topicMode,
          topicId: nextDraft.topicMode === "reuse" ? nextDraft.topicId : "",
          freshSession: nextDraft.freshSession,
          enabled: nextDraft.enabled,
        });
        await onRefresh();
        flashSaved();
      } catch (e) {
        setSaveState("error");
        setSaveError(e instanceof Error ? e.message : L("保存失败", "Save failed"));
      }
    },
    [onRefresh, flashSaved, L],
  );

  const updateDraftImmediate = useCallback(
    (updater: (prev: DraftState) => DraftState) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        if (!next.isNew) {
          if (debounceRef.current !== null) {
            window.clearTimeout(debounceRef.current);
            debounceRef.current = null;
          }
          void persistPatch(next);
        }
        return next;
      });
    },
    [persistPatch],
  );

  const updateDraftDebounced = useCallback(
    (updater: (prev: DraftState) => DraftState) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        if (!next.isNew) {
          if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
          debounceRef.current = window.setTimeout(() => {
            debounceRef.current = null;
            void persistPatch(next);
          }, 550);
        }
        return next;
      });
    },
    [persistPatch],
  );

  const handleFlushText = useCallback(() => {
    if (!draft || draft.isNew) return;
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
      void persistPatch(draft);
    }
  }, [draft, persistPatch]);

  const handleCreateNew = useCallback(async () => {
    if (!draft || !draft.isNew) return;
    if (!draft.name.trim()) {
      setSaveState("error");
      setSaveError(L("请填写任务名称", "Please enter a schedule name"));
      return;
    }
    if (!draft.prompt.trim()) {
      setSaveState("error");
      setSaveError(L("请填写执行指令", "Please enter a prompt"));
      return;
    }
    setSaveState("saving");
    setSaveError("");
    try {
      const created = await api.createSchedule({
        name: draft.name.trim(),
        cronExpr: draft.cronExpr.trim(),
        timezone: draft.timezone.trim() || "Asia/Shanghai",
        prompt: draft.prompt.trim(),
        checkCmd: draft.checkCmd.trim() || undefined,
        checkTimeoutSec: draft.checkCmd.trim() ? draft.checkTimeoutSec || 30 : undefined,
        agentIds: draft.agentIds,
        projectPaths: draft.projectPaths,
        topicMode: draft.topicMode,
        topicId: draft.topicMode === "reuse" && draft.topicId ? draft.topicId : undefined,
        freshSession: draft.freshSession,
        enabled: draft.enabled,
      });
      setSelectedId(created.id);
      setDraft(scheduleToDraft(created));
      await onRefresh();
      flashSaved();
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("创建失败", "Create failed"));
    }
  }, [draft, onRefresh, flashSaved, L]);

  const handleStartNew = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    setSelectedId("__new__");
    setDraft(createEmptyDraft(agents, projects));
    setCustomCronOpen(false);
    setCheckSectionOpen(false);
    setTestResult(null);
    setTestResultFromRun(false);
    setConfirmDelete(false);
    setSaveState("idle");
    setSaveError("");
  }, [agents, projects]);

  const handleSelect = useCallback(
    (s: Schedule) => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
        if (draft && !draft.isNew) void persistPatch(draft);
      }
      setSelectedId(s.id);
      setDraft(scheduleToDraft(s));
      setCustomCronOpen(!CRON_PRESET_EXPRS.has(s.cronExpr.trim()));
      setCheckSectionOpen(Boolean(s.checkCmd?.trim()));
      setTestResult(null);
      setTestResultFromRun(false);
      setConfirmDelete(false);
      setSaveState("idle");
      setSaveError("");
    },
    [draft, persistPatch],
  );

  const handleTestCheck = useCallback(async () => {
    if (!draft || testingCheck) return;
    const cmd = draft.checkCmd.trim();
    if (!cmd) {
      setSaveState("error");
      setSaveError(L("请先填写前置条件脚本", "Please enter a pre-flight check script first"));
      return;
    }
    setTestingCheck(true);
    setSaveError("");
    setTestResultFromRun(false);
    try {
      const res = await api.testScheduleCheck(draft.isNew ? null : draft.id, {
        checkCmd: cmd,
        checkTimeoutSec: draft.checkTimeoutSec || 30,
        projectPaths: draft.projectPaths,
        name: draft.name.trim() || undefined,
      });
      setTestResult(res);
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("试跑失败", "Test run failed"));
    } finally {
      setTestingCheck(false);
    }
  }, [draft, testingCheck, L]);

  const handleRunNow = useCallback(
    async (skipCheck = false) => {
      if (!draft || draft.isNew || runningNow) return;
      handleFlushText();
      setRunningNow(true);
      setSaveError("");
      try {
        const res = await api.runScheduleNow(draft.id, { skipCheck });
        await onRefresh();
        await loadRuns(draft.id);
        if (res.triggered) {
          setTestResult(res.checkResult ?? null);
          setTestResultFromRun(false);
          if (res.topicId && draft.topicMode === "reuse" && !draft.topicId) {
            setDraft((prev) => (prev ? { ...prev, topicId: res.topicId } : prev));
          }
          flashSaved();
        } else if (res.checkResult) {
          setCheckSectionOpen(true);
          setTestResult(res.checkResult);
          setTestResultFromRun(true);
        }
      } catch (e) {
        setSaveState("error");
        setSaveError(e instanceof Error ? e.message : L("触发失败", "Run failed"));
      } finally {
        setRunningNow(false);
      }
    },
    [draft, runningNow, handleFlushText, onRefresh, loadRuns, flashSaved, L],
  );

  const handleDelete = useCallback(async () => {
    if (!draft || draft.isNew) {
      const first = schedules[0];
      setSelectedId(first?.id ?? "");
      setDraft(first ? scheduleToDraft(first) : null);
      setSaveState("idle");
      setSaveError("");
      return;
    }
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    try {
      await api.deleteSchedule(draft.id);
      setConfirmDelete(false);
      setSelectedId("");
      setDraft(null);
      await onRefresh();
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("删除失败", "Delete failed"));
    }
  }, [draft, schedules, confirmDelete, onRefresh, L]);

  const handleImportPaseo = useCallback(async () => {
    if (importing) return;
    setImporting(true);
    setSaveError("");
    try {
      const res = await api.importPaseoSchedules();
      await onRefresh();
      if (res.imported.length > 0) {
        setSelectedId(res.imported[0].id);
        setDraft(scheduleToDraft(res.imported[0]));
        flashSaved();
      }
    } catch (e) {
      setSaveState("error");
      setSaveError(e instanceof Error ? e.message : L("导入失败", "Import failed"));
    } finally {
      setImporting(false);
    }
  }, [importing, onRefresh, flashSaved, L]);

  const handlePickProjectDir = useCallback(async () => {
    if (!draft) return;
    try {
      const res = await api.pickFolder();
      const picked = res.path;
      if (picked && !draft.projectPaths.includes(picked)) {
        updateDraftImmediate((prev) => ({
          ...prev,
          projectPaths: prev.projectPaths.includes(picked)
            ? prev.projectPaths
            : [...prev.projectPaths, picked],
        }));
      }
    } catch {
      // User cancelled native picker
    }
  }, [draft, updateDraftImmediate]);

  return {
    selectedId,
    selectedSchedule,
    draft,
    setDraft,
    runs,
    customCronOpen,
    setCustomCronOpen,
    checkSectionOpen,
    setCheckSectionOpen,
    testingCheck,
    testResult,
    setTestResult,
    testResultFromRun,
    setTestResultFromRun,
    saveState,
    saveError,
    runningNow,
    importing,
    confirmDelete,
    updateDraftImmediate,
    updateDraftDebounced,
    handleFlushText,
    handleCreateNew,
    handleStartNew,
    handleSelect,
    handleTestCheck,
    handleRunNow,
    handleDelete,
    handleImportPaseo,
    handlePickProjectDir,
  };
}
