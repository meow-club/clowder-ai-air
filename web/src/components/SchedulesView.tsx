import {
  ArrowUpRight,
  Check,
  Clock,
  FolderPlus,
  Play,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type Locale,
  type PaseoSchedulePreview,
  type Project,
  type Schedule,
  type ScheduleCheckResult,
  type ScheduleRunSummary,
  type ScheduleTopicMode,
  type Topic,
} from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import { SelectField } from "./SelectField";
import { WorkingIndicator } from "./WorkingIndicator";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import "./SchedulesView.css";

interface SchedulesViewProps {
  agents: Agent[];
  projects: Project[];
  topics: Topic[];
  schedules: Schedule[];
  paseoAvailable: PaseoSchedulePreview[];
  refreshRevision: number;
  onRefresh: () => Promise<void>;
  onJumpToTopic: (topicId: string, messageId?: string) => void;
}

interface DraftState {
  isNew: boolean;
  id: string;
  name: string;
  cronExpr: string;
  timezone: string;
  prompt: string;
  checkCmd: string;
  checkTimeoutSec: number;
  agentIds: string[];
  projectPaths: string[];
  topicMode: ScheduleTopicMode;
  topicId: string;
  freshSession: boolean;
  enabled: boolean;
}

function getCronPresets(locale?: Locale): { label: string; expr: string }[] {
  return [
    { label: tr("每天 03:00", "Daily 03:00", locale), expr: "0 3 * * *" },
    { label: tr("每小时", "Hourly", locale), expr: "0 * * * *" },
    { label: tr("每 2 小时", "Every 2h", locale), expr: "0 */2 * * *" },
    { label: tr("每周一 09:00", "Mon 09:00", locale), expr: "0 9 * * 1" },
  ];
}

const CRON_PRESET_EXPRS = new Set(["0 3 * * *", "0 * * * *", "0 */2 * * *", "0 9 * * 1"]);

export function humanizeCron(expr: string, locale?: Locale): string {
  const s = expr.trim();
  const preset = getCronPresets(locale).find((p) => p.expr === s);
  if (preset) return preset.label;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return s;
  const [min, hour, dom, mon, dow] = parts;
  if (dom === "*" && mon === "*" && dow === "*") {
    if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
      const hm = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
      return tr(`每天 ${hm}`, `Daily ${hm}`, locale);
    }
    if (min === "0" && hour.startsWith("*/")) {
      const n = hour.slice(2);
      return tr(`每 ${n} 小时`, `Every ${n}h`, locale);
    }
    if (min.startsWith("*/") && hour === "*") {
      const n = min.slice(2);
      return tr(`每 ${n} 分钟`, `Every ${n}m`, locale);
    }
  }
  return s;
}

function formatCountdown(iso?: string, locale?: Locale): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diffMin = Math.round((t - Date.now()) / 60000);
  if (diffMin <= 0) return tr("即将触发", "Due soon", locale);
  if (diffMin < 60) return tr(`${diffMin} 分钟后`, `in ${diffMin}m`, locale);
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return tr(`${diffHr} 小时后`, `in ${diffHr}h`, locale);
  const diffDay = Math.round(diffHr / 24);
  return tr(`${diffDay} 天后`, `in ${diffDay}d`, locale);
}

function formatDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function tildePath(p: string): string {
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function scheduleToDraft(s: Schedule): DraftState {
  return {
    isNew: false,
    id: s.id,
    name: s.name,
    cronExpr: s.cronExpr,
    timezone: s.timezone || "Asia/Shanghai",
    prompt: s.prompt,
    checkCmd: s.checkCmd ?? "",
    checkTimeoutSec: s.checkTimeoutSec && s.checkTimeoutSec > 0 ? s.checkTimeoutSec : 30,
    agentIds: [...(s.agentIds ?? [])],
    projectPaths: [...(s.projectPaths ?? [])],
    topicMode: s.topicMode === "new" ? "new" : "reuse",
    topicId: s.topicId ?? "",
    freshSession: s.freshSession,
    enabled: s.enabled,
  };
}

function createEmptyDraft(agents: Agent[], projects: Project[]): DraftState {
  const firstAvail = agents.find((a) => isAgentReady(a));
  return {
    isNew: true,
    id: "__new__",
    name: "",
    cronExpr: "0 3 * * *",
    timezone: "Asia/Shanghai",
    prompt: "",
    checkCmd: "",
    checkTimeoutSec: 30,
    agentIds: firstAvail ? [firstAvail.id] : [],
    projectPaths: projects[0]?.path ? [projects[0].path] : [],
    topicMode: "reuse",
    topicId: "",
    freshSession: true,
    enabled: true,
  };
}

export function SchedulesView({
  agents,
  projects,
  topics,
  schedules,
  paseoAvailable,
  refreshRevision,
  onRefresh,
  onJumpToTopic,
}: SchedulesViewProps) {
  const { L, resolvedLocale } = useI18n();
  const cronPresets = useMemo(() => getCronPresets(resolvedLocale), [resolvedLocale]);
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

  const availableAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentMap = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const topicMap = useMemo(() => {
    const map = new Map<string, Topic>();
    for (const t of topics) map.set(t.id, t);
    return map;
  }, [topics]);

  const unimportedPaseoCount = useMemo(
    () => paseoAvailable.filter((p) => !p.alreadyImported).length,
    [paseoAvailable],
  );

  const activeCount = useMemo(
    () => schedules.filter((s) => s.enabled).length,
    [schedules],
  );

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
      // Refresh server-managed topicId / enabled if updated externally (e.g. RunNow created topic).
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
      const next = res.runs ?? [];
      setCached(cacheKey, next, {
        bucketPrefix: VIEW_CACHE_KEYS.scheduleRunsPrefix,
        maxBucketEntries: 24,
      });
      setRuns(next);
    } catch {
      if (!hit) setRuns([]);
    }
  }, []);

  useEffect(() => {
    if (!selectedId || draft?.isNew) {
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

  const handleFlushText = () => {
    if (!draft || draft.isNew) return;
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
      void persistPatch(draft);
    }
  };

  const handleCreateNew = async () => {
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
  };

  const handleStartNew = () => {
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
  };

  const handleSelect = (s: Schedule) => {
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
  };

  const handleTestCheck = async () => {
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
  };

  const handleRunNow = async (skipCheck = false) => {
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
  };

  const handleDelete = async () => {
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
  };

  const handleImportPaseo = async () => {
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
  };

  const handlePickProjectDir = async () => {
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
  };

  const statusDotClass = (s: Schedule) => {
    if (s.lastStatus === "running") return "sched-dot is-running";
    if (!s.enabled) return "sched-dot";
    if (s.lastStatus === "error" || s.lastCheckStatus === "error") return "sched-dot is-error";
    return "sched-dot is-enabled";
  };

  const boundTopicTitle = draft?.topicId
    ? topicMap.get(draft.topicId)?.title || L("绑定话题", "Bound topic")
    : "";

  const subtitleIsError = Boolean(
    !draft?.isNew &&
      (selectedSchedule?.lastStatus === "error" || selectedSchedule?.lastCheckStatus === "error"),
  );

  const subtitleText = useMemo(() => {
    if (!draft) return "";
    if (draft.isNew) {
      return L(
        "填写规则后点击创建 · 休眠错过自动跳过",
        "Configure rules and create · Missed runs while asleep are skipped",
      );
    }
    if (selectedSchedule?.lastStatus === "running") {
      return L("成员正在执行本次定时任务…", "Members are running this scheduled task…");
    }
    if (selectedSchedule?.lastStatus === "error") {
      return (
        selectedSchedule.lastError ||
        L("上次执行出错，请进入对应话题查看", "Last run failed — open the topic for details")
      );
    }
    if (selectedSchedule?.lastCheckStatus === "error") {
      const at = selectedSchedule.lastCheckAt ? `${formatDateTime(selectedSchedule.lastCheckAt)} ` : "";
      const summary =
        selectedSchedule.lastCheckSummary ||
        L("请点击试跑检查排查脚本", "Click Test Check to debug the script");
      return L(`上次检查 ${at}异常 · ${summary}`, `Last check ${at}error · ${summary}`);
    }
    if (!draft.enabled) return L("当前已暂停", "Paused");
    const parts: string[] = [];
    const hasCheck = Boolean(draft.checkCmd.trim());
    if (hasCheck && selectedSchedule?.lastCheckAt) {
      const label =
        selectedSchedule.lastCheckStatus === "matched"
          ? L("已命中", "matched")
          : selectedSchedule.lastCheckStatus === "skipped"
            ? L("未命中", "skipped")
            : L("已检查", "checked");
      parts.push(
        L(
          `上次检查 ${formatDateTime(selectedSchedule.lastCheckAt)}（${label}）`,
          `Last check ${formatDateTime(selectedSchedule.lastCheckAt)} (${label})`,
        ),
      );
    }
    if (selectedSchedule?.lastRunAt && hasCheck) {
      parts.push(
        L(
          `上次唤醒 ${formatDateTime(selectedSchedule.lastRunAt)}`,
          `Last triggered ${formatDateTime(selectedSchedule.lastRunAt)}`,
        ),
      );
    }
    if (selectedSchedule?.nextRunAt) {
      const nextAt = formatDateTime(selectedSchedule.nextRunAt);
      const cd = formatCountdown(selectedSchedule.nextRunAt, resolvedLocale);
      parts.push(
        hasCheck
          ? L(`下次检查 ${nextAt}（${cd}）`, `Next check ${nextAt} (${cd})`)
          : L(`下次触发 ${nextAt}（${cd}）`, `Next run ${nextAt} (${cd})`),
      );
    }
    if (parts.length === 0) return L("休眠错过自动跳过", "Missed runs while asleep are skipped");
    return parts.join(" · ");
  }, [draft, selectedSchedule, L, resolvedLocale]);

  return (
    <section className="sched-island" aria-label={L("定时任务", "Schedules")}>
      <header className="sched-topbar">
        <div className="sched-topbar-left">
          <span className="sched-topbar-title">{L("定时任务", "Schedules")}</span>
          <span className="sched-topbar-sub">
            {schedules.length > 0
              ? L(`${activeCount} / ${schedules.length} 项启用中`, `${activeCount} / ${schedules.length} active`)
              : L("共 0 项", "0 schedules")}
          </span>
        </div>
        <div className="sched-topbar-actions">
          {saveState === "saving" && <span className="sched-save-pill">{L("保存中…", "Saving…")}</span>}
          {saveState === "saved" && (
            <span className="sched-save-pill is-ok">
              <Check size={12} />
              <span>{L("已自动保存", "Saved")}</span>
            </span>
          )}
          {saveState === "error" && (
            <span className="sched-save-pill is-error">{saveError}</span>
          )}
          {unimportedPaseoCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={importing}
              onClick={() => void handleImportPaseo()}
            >
              {L(`导入 Paseo (${unimportedPaseoCount})`, `Import Paseo (${unimportedPaseoCount})`)}
            </button>
          )}
          <button type="button" className="btn primary btn-sm" onClick={handleStartNew}>
            <Plus size={14} />
            <span>{L("新建定时任务", "New Schedule")}</span>
          </button>
        </div>
      </header>

      <div className="sched-layout">
        <aside className="sched-rail">
          <div className="sched-rail-list">
            {draft?.isNew && (
              <div className="sched-rail-item is-selected">
                <div className="sched-rail-top">
                  <span className="sched-dot is-enabled" />
                  <span className="sched-rail-name">
                    {draft.name.trim() || L("未命名定时任务", "Untitled Schedule")}
                  </span>
                </div>
                <div className="sched-rail-meta">
                  <span>
                    {humanizeCron(draft.cronExpr, resolvedLocale)}
                    {L(" · 草稿", " · Draft")}
                  </span>
                </div>
              </div>
            )}
            {schedules.map((s) => {
              const selected = !draft?.isNew && s.id === selectedId;
              const countdown = s.enabled
                ? formatCountdown(s.nextRunAt, resolvedLocale)
                : L("已暂停", "Paused");
              return (
                <div
                  key={s.id}
                  className={`sched-rail-item${selected ? " is-selected" : ""}${!s.enabled ? " is-paused" : ""}`}
                  onClick={() => handleSelect(s)}
                >
                  <div className="sched-rail-top">
                    {s.lastStatus === "running" ? (
                      <WorkingIndicator size={12} />
                    ) : (
                      <span className={statusDotClass(s)} />
                    )}
                    <span className="sched-rail-name">{s.name}</span>
                  </div>
                  <div className="sched-rail-meta">
                    <span>
                      {humanizeCron(s.cronExpr, resolvedLocale)}
                      {countdown ? ` · ${countdown}` : ""}
                    </span>
                    <span className="sched-rail-avatars">
                      {s.agentIds.map((aid) => {
                        const ag = agentMap.get(aid);
                        return ag ? <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.compact} /> : null;
                      })}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        <div className="sched-detail">
          {!draft ? (
            <div className="sched-empty">
              <div className="sched-empty-icon">
                <Clock size={20} />
              </div>
              <div className="sched-empty-title">{L("还没有定时任务", "No schedules yet")}</div>
              <div className="sched-empty-desc">
                {L(
                  "到点后会自动往对应话题发送指令并唤醒成员，运行中在左栏亮蓝点、完成后亮未读提醒。",
                  "Sends prompts and wakes members in the target topic on schedule — shows a live dot while running and an unread badge when done.",
                )}
              </div>
              <div className="sched-inset-ctrl">
                {unimportedPaseoCount > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleImportPaseo()}
                  >
                    {L(`导入 Paseo (${unimportedPaseoCount})`, `Import Paseo (${unimportedPaseoCount})`)}
                  </button>
                )}
                <button type="button" className="btn primary btn-sm" onClick={handleStartNew}>
                  <Plus size={14} />
                  <span>{L("新建定时任务", "New Schedule")}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="sched-detail-head">
                <div className="sched-title-col">
                  <div className="sched-name-wrap">
                    {selectedSchedule?.lastStatus === "running" ? (
                      <WorkingIndicator size={12} />
                    ) : (
                      <span
                        className={
                          selectedSchedule
                            ? statusDotClass(selectedSchedule)
                            : "sched-dot is-enabled"
                        }
                      />
                    )}
                    <input
                      className="sched-name-input"
                      value={draft.name}
                      placeholder={L(
                        "输入定时任务名称（如：每日夜间教训复盘）",
                        "Schedule name (e.g. Nightly retrospective)",
                      )}
                      onChange={(e) =>
                        updateDraftDebounced((prev) => ({ ...prev, name: e.target.value }))
                      }
                      onBlur={handleFlushText}
                    />
                  </div>
                  <div
                    className={`sched-subtitle${subtitleIsError ? " is-error" : ""}`}
                  >
                    {subtitleText}
                  </div>
                </div>

                <div className="sched-head-actions">
                  {!draft.isNew && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={runningNow}
                      onClick={() => void handleRunNow(false)}
                    >
                      <Play size={12} />
                      <span>{runningNow ? L("执行中…", "Running…") : L("立即跑一次", "Run Now")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`sched-switch${draft.enabled ? " is-on" : ""}`}
                    aria-label={draft.enabled ? L("暂停定时任务", "Pause schedule") : L("启用定时任务", "Enable schedule")}
                    onClick={() =>
                      updateDraftImmediate((prev) => ({ ...prev, enabled: !prev.enabled }))
                    }
                  />
                  <button
                    type="button"
                    className={`btn btn-sm${confirmDelete ? " danger" : " ghost"}`}
                    onClick={() => void handleDelete()}
                  >
                    <span>
                      {draft.isNew
                        ? L("取消", "Cancel")
                        : confirmDelete
                          ? L("确认删除", "Confirm Delete")
                          : L("删除", "Delete")}
                    </span>
                  </button>
                </div>
              </div>

              {/* Group 1: Inset Rules */}
              <div className="sched-inset-group">
                <div className="sched-inset-row">
                  <span className="sched-inset-label">{L("执行周期", "Frequency")}</span>
                  <div className="sched-inset-ctrl">
                    {cronPresets.map((p) => (
                      <button
                        key={p.expr}
                        type="button"
                        className={`sched-preset-btn${draft.cronExpr.trim() === p.expr ? " is-on" : ""}`}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({ ...prev, cronExpr: p.expr }))
                        }
                      >
                        {p.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="sched-link"
                      onClick={() => setCustomCronOpen((v) => !v)}
                    >
                      {customCronOpen ? L("收起 Cron", "Hide Cron") : L("自定义", "Custom")}
                    </button>
                  </div>
                </div>

                {customCronOpen && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">
                        {L("Cron 与时区", "Cron & Timezone")}
                        <span className="sched-inset-hint">{L("分 时 日 月 周", "min hr dom mon dow")}</span>
                      </span>
                      <div className="sched-inset-ctrl">
                        <input
                          className="sched-inset-input is-mono"
                          style={{ width: 132 }}
                          value={draft.cronExpr}
                          placeholder="0 3 * * *"
                          onChange={(e) =>
                            updateDraftDebounced((prev) => ({
                              ...prev,
                              cronExpr: e.target.value,
                            }))
                          }
                          onBlur={handleFlushText}
                        />
                        <input
                          className="sched-inset-input is-mono"
                          style={{ width: 132 }}
                          value={draft.timezone}
                          placeholder="Asia/Shanghai"
                          onChange={(e) =>
                            updateDraftDebounced((prev) => ({
                              ...prev,
                              timezone: e.target.value,
                            }))
                          }
                          onBlur={handleFlushText}
                        />
                      </div>
                    </div>
                  </>
                )}

                <div className="sched-inset-div" />
                <div className="sched-inset-row">
                  <span className="sched-inset-label">
                    {L("执行成员", "Members")}
                    {draft.agentIds.length === 0 && (
                      <span className="sched-inset-hint">
                        {L("未指定时按话题默认成员", "Uses topic default when unset")}
                      </span>
                    )}
                  </span>
                  <div className="sched-inset-ctrl">
                    <div className="sched-av-grid" role="group" aria-label={L("选择执行成员", "Select members")}>
                      {availableAgents.map((a) => {
                        const active = draft.agentIds.includes(a.id);
                        const hasAny = draft.agentIds.length > 0;
                        return (
                          <button
                            key={a.id}
                            type="button"
                            className={`sched-av-btn${active ? " is-active" : hasAny ? " is-dim" : " is-idle"}`}
                            aria-pressed={active}
                            title={
                              active
                                ? L(`${a.displayName}（已选 · 点击取消）`, `${a.displayName} (Selected · Click to remove)`)
                                : L(`${a.displayName}（点击加入）`, `${a.displayName} (Click to add)`)
                            }
                            onClick={() =>
                              updateDraftImmediate((prev) => ({
                                ...prev,
                                agentIds: prev.agentIds.includes(a.id)
                                  ? prev.agentIds.filter((id) => id !== a.id)
                                  : [...prev.agentIds, a.id],
                              }))
                            }
                          >
                            <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                            {active && (
                              <span className="sched-av-check" aria-hidden="true">
                                <Check size={8} strokeWidth={3} />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="sched-inset-div" />
                <div className="sched-inset-row">
                  <span className="sched-inset-label">
                    {L("目标话题", "Target Topic")}
                    <span className="sched-inset-hint">
                      {draft.topicMode === "reuse"
                        ? draft.freshSession
                          ? L("每轮重置 CLI 会话", "Reset CLI session each run")
                          : L("延续话题上下文", "Keep topic context")
                        : L("按日期新建话题", "Create a new topic by date")}
                    </span>
                  </span>
                  <div className="sched-inset-ctrl">
                    <div className="seg seg-sm" role="group" aria-label={L("目标话题模式", "Target topic mode")}>
                      <button
                        type="button"
                        className={`seg-btn${draft.topicMode === "reuse" ? " is-active" : ""}`}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({ ...prev, topicMode: "reuse" }))
                        }
                      >
                        {L("复用固定话题", "Reuse Topic")}
                      </button>
                      <button
                        type="button"
                        className={`seg-btn${draft.topicMode === "new" ? " is-active" : ""}`}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({ ...prev, topicMode: "new" }))
                        }
                      >
                        {L("每次新建话题", "New Topic Each Run")}
                      </button>
                    </div>
                    {draft.topicMode === "reuse" && (
                      <button
                        type="button"
                        className={`sched-toggle-chip${draft.freshSession ? " is-on" : ""}`}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({
                            ...prev,
                            freshSession: !prev.freshSession,
                          }))
                        }
                        title={L(
                          "保留同一话题聊天时间线，但每轮清空 CLI --resume 防止上下文膨胀",
                          "Keep the same topic timeline while resetting CLI --resume each run to prevent context bloat",
                        )}
                      >
                        {draft.freshSession ? L("✓ 每轮新会话", "✓ Fresh session") : L("延续会话", "Continue session")}
                      </button>
                    )}
                  </div>
                </div>

                {draft.topicMode === "reuse" && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">{L("指定到话题", "Bound Topic")}</span>
                      <div className="sched-inset-ctrl">
                        <SelectField
                          variant="inset"
                          defaultValue=""
                          ariaLabel={L("指定到话题", "Bound Topic")}
                          value={draft.topicId}
                          options={[
                            {
                              value: "",
                              label: L("首次触发自动新建专属话题", "Auto-create dedicated topic on first run"),
                            },
                            ...(draft.topicId && !topicMap.has(draft.topicId)
                              ? [
                                  {
                                    value: draft.topicId,
                                    label: L("当前绑定话题（已归档）", "Bound topic (archived)"),
                                  },
                                ]
                              : []),
                            ...topics.map((t) => ({ value: t.id, label: t.title })),
                          ]}
                          onChange={(next) =>
                            updateDraftImmediate((prev) => ({
                              ...prev,
                              topicId: next,
                            }))
                          }
                        />
                        {draft.topicId && (
                          <button
                            type="button"
                            className="sched-link"
                            onClick={() => onJumpToTopic(draft.topicId)}
                          >
                            <span>{L("打开", "Open")}</span>
                            <ArrowUpRight size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                )}

                <div className="sched-inset-div" />
                <div className="sched-inset-row">
                  <span className="sched-inset-label">{L("关联项目", "Projects")}</span>
                  <div className="sched-inset-ctrl">
                    {draft.projectPaths.map((p) => (
                      <span key={p} className="sched-path-tag" title={p}>
                        <span>{tildePath(p)}</span>
                        <button
                          type="button"
                          className="sched-path-del"
                          aria-label={L(`移除 ${p}`, `Remove ${p}`)}
                          onClick={() =>
                            updateDraftImmediate((prev) => ({
                              ...prev,
                              projectPaths: prev.projectPaths.filter((x) => x !== p),
                            }))
                          }
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                    {projects.some((p) => !draft.projectPaths.includes(p.path)) && (
                      <SelectField
                        variant="action"
                        placeholder={L("+ 工作区项目…", "+ Workspace project…")}
                        ariaLabel={L("添加工作区项目", "Add workspace project")}
                        maxWidth={172}
                        value=""
                        options={projects
                          .filter((p) => !draft.projectPaths.includes(p.path))
                          .map((p) => ({ value: p.path, label: p.name }))}
                        onChange={(p) => {
                          if (p && !draft.projectPaths.includes(p)) {
                            updateDraftImmediate((prev) => ({
                              ...prev,
                              projectPaths: [...prev.projectPaths, p],
                            }));
                          }
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handlePickProjectDir()}
                    >
                      <FolderPlus size={13} />
                      <span>{L("目录", "Folder")}</span>
                    </button>
                  </div>
                </div>

                {!checkSectionOpen && !draft.checkCmd.trim() && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">
                        {L("前置条件", "Pre-flight Check")}
                        <span className="sched-inset-hint">
                          {L("先跑脚本，命中条件再唤醒成员", "Run a script first; only wake members if matched")}
                        </span>
                      </span>
                      <div className="sched-inset-ctrl">
                        <button
                          type="button"
                          className="sched-link"
                          onClick={() => setCheckSectionOpen(true)}
                        >
                          <Terminal size={12} />
                          <span>{L("添加条件脚本", "Add Check Script")}</span>
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Group 1.5: Optional Pre-flight Condition Script */}
              {(checkSectionOpen || Boolean(draft.checkCmd.trim())) && (
                <div className="sched-inset-group">
                  <div className="sched-prompt-wrap">
                    <div className="sched-prompt-head">
                      <span className="sched-check-head-left">
                        <Terminal size={12} />
                        <span>{L("前置条件脚本", "Pre-flight Check Script")}</span>
                        <span className="sched-inset-hint">
                          {L(
                            "退出码 0 唤醒并附输出 · 1 静默跳过 · 其他报错",
                            "Exit 0 to trigger with output · 1 to skip silently · other = error",
                          )}
                        </span>
                      </span>
                      <div className="sched-check-head-actions">
                        <div className="sched-timeout-field">
                          <span>{L("超时", "Timeout")}</span>
                          <NumberField
                            value={draft.checkTimeoutSec}
                            onChange={(next: number) =>
                              setDraft((prev) => (prev ? { ...prev, checkTimeoutSec: next } : prev))
                            }
                            onCommit={(next: number) =>
                              updateDraftImmediate((prev) => ({ ...prev, checkTimeoutSec: next }))
                            }
                            presets={[
                              { value: 10, label: "10s" },
                              { value: 30, label: "30s" },
                              { value: 60, label: "60s" },
                              { value: 120, label: "120s" },
                            ]}
                            min={1}
                            max={300}
                            unit="s"
                            popTitle={L("脚本超时时间", "Script timeout")}
                            rangeHint={L("1–300 秒", "1–300 sec")}
                            variant="inset"
                            size="sm"
                            ariaLabel={L("脚本超时秒数", "Script timeout in seconds")}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={testingCheck || !draft.checkCmd.trim()}
                          onClick={() => void handleTestCheck()}
                        >
                          <Play size={11} />
                          <span>{testingCheck ? L("试跑中…", "Testing…") : L("试跑检查", "Test Check")}</span>
                        </button>
                        <button
                          type="button"
                          className="sched-link sched-link-muted"
                          onClick={() => {
                            setTestResult(null);
                            setTestResultFromRun(false);
                            setCheckSectionOpen(false);
                            if (draft.checkCmd.trim()) {
                              updateDraftImmediate((prev) => ({ ...prev, checkCmd: "" }));
                            }
                          }}
                        >
                          {L("移除", "Remove")}
                        </button>
                      </div>
                    </div>
                    <textarea
                      className="sched-check-ta"
                      value={draft.checkCmd}
                      spellCheck={false}
                      placeholder={L(
                        "例：git fetch -q && git status -sb | grep -q behind\n命中后 stdout 会自动附给成员（也可在下方指令中用 {{check_output}} 指定位置）",
                        "e.g. git fetch -q && git status -sb | grep -q behind\nOn match, stdout is passed to members (or use {{check_output}} in the prompt below)",
                      )}
                      onChange={(e) =>
                        updateDraftDebounced((prev) => ({ ...prev, checkCmd: e.target.value }))
                      }
                      onBlur={handleFlushText}
                    />
                  </div>

                  {testResult && (
                    <>
                      <div className="sched-inset-div" />
                      <div className="sched-check-result">
                        <div className="sched-check-result-head">
                          <span
                            className={`sched-dot${
                              testResult.status === "matched"
                                ? " is-enabled"
                                : testResult.status === "error"
                                  ? " is-error"
                                  : ""
                            }`}
                          />
                          <span
                            className={`sched-check-result-status${
                              testResult.status === "error" ? " is-error" : ""
                            }`}
                          >
                            {testResult.status === "matched"
                              ? L("命中条件（将唤醒成员）", "Condition matched (will trigger)")
                              : testResult.status === "skipped"
                                ? L("未命中条件（静默跳过）", "Not matched (skipped silently)")
                                : testResult.timedOut
                                  ? L("检查超时（不唤醒）", "Check timed out (not triggered)")
                                  : L("脚本异常（不唤醒）", "Script error (not triggered)")}
                          </span>
                          <span className="sched-check-result-meta">
                            exit {testResult.exitCode} · {testResult.durationMs}ms
                            {testResult.workingDir ? ` · ${tildePath(testResult.workingDir)}` : ""}
                          </span>
                          <div className="sched-check-result-actions">
                            {testResultFromRun && !draft.isNew && testResult.status !== "matched" && (
                              <button
                                type="button"
                                className="sched-link"
                                disabled={runningNow}
                                onClick={() => void handleRunNow(true)}
                              >
                                {L("跳过条件直接唤醒", "Skip check & run")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="sched-path-del"
                              aria-label={L("关闭试跑结果", "Dismiss check result")}
                              onClick={() => {
                                setTestResult(null);
                                setTestResultFromRun(false);
                              }}
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                        {testResult.stdout && (
                          <pre className="sched-check-out">{testResult.stdout}</pre>
                        )}
                        {testResult.stderr && (
                          <pre className="sched-check-out is-stderr">{testResult.stderr}</pre>
                        )}
                        {!testResult.stdout && !testResult.stderr && testResult.summary && (
                          <div className="sched-inset-hint">{testResult.summary}</div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Group 2: Prompt */}
              <div className="sched-inset-group">
                <div className="sched-prompt-wrap">
                  <div className="sched-prompt-head">
                    <span>
                      {draft.isNew
                        ? L("指令 Prompt", "Prompt")
                        : L("指令 Prompt（即时自动保存）", "Prompt (auto-saved)")}
                    </span>
                    {draft.topicMode === "reuse" && draft.topicId && (
                      <button
                        type="button"
                        className="sched-link"
                        onClick={() => onJumpToTopic(draft.topicId)}
                      >
                        <span>{L(`打开「${boundTopicTitle}」`, `Open “${boundTopicTitle}”`)}</span>
                        <ArrowUpRight size={13} />
                      </button>
                    )}
                  </div>
                  <textarea
                    className="sched-prompt-ta"
                    value={draft.prompt}
                    placeholder={L(
                      "定时到达时发给成员的执行指令（以主人一等指令执行）",
                      "Prompt sent to members when triggered (runs as a direct user instruction)",
                    )}
                    onChange={(e) =>
                      updateDraftDebounced((prev) => ({ ...prev, prompt: e.target.value }))
                    }
                    onBlur={handleFlushText}
                  />
                </div>
              </div>

              {draft.isNew && (
                <div className="sched-create-bar">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleDelete()}
                  >
                    {L("取消", "Cancel")}
                  </button>
                  <button
                    type="button"
                    className="btn primary btn-sm"
                    disabled={saveState === "saving"}
                    onClick={() => void handleCreateNew()}
                  >
                    {saveState === "saving" ? L("创建中…", "Creating…") : L("创建定时任务", "Create Schedule")}
                  </button>
                </div>
              )}

              {!draft.isNew && (
                <div className="sched-runs">
                  <div className="sched-runs-title">
                    {L("最近触发（结果留在话题中）", "Recent Runs (output stays in topic)")}
                  </div>
                  {runs.length === 0 ? (
                    <div className="sched-inset-hint">
                      {L(
                        "暂无触发记录，可点击右上角「立即跑一次」验证。",
                        "No runs yet. Click “Run Now” above to test.",
                      )}
                    </div>
                  ) : (
                    runs.map((r) => (
                      <div key={r.messageId} className="sched-run-row">
                        {r.status === "running" ? (
                          <WorkingIndicator size={11} />
                        ) : (
                          <span
                            className={`sched-dot${r.status === "error" ? " is-error" : " is-enabled"}`}
                          />
                        )}
                        <span className="sched-run-time">{formatDateTime(r.triggeredAt)}</span>
                        {r.manual && <span className="sched-chip">{L("手动", "Manual")}</span>}
                        <span className="sched-run-summary" title={r.summary}>
                          {r.summary}
                        </span>
                        <button
                          type="button"
                          className="sched-link"
                          onClick={() => onJumpToTopic(r.topicId, r.messageId)}
                        >
                          <span>{L("进话题", "Open Topic")}</span>
                          <ArrowUpRight size={13} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
