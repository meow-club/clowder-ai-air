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
  type PaseoSchedulePreview,
  type Project,
  type Schedule,
  type ScheduleCheckResult,
  type ScheduleRunSummary,
  type ScheduleTopicMode,
  type Topic,
} from "../lib/api";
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

const CRON_PRESETS: { label: string; expr: string }[] = [
  { label: "每天 03:00", expr: "0 3 * * *" },
  { label: "每小时", expr: "0 * * * *" },
  { label: "每 2 小时", expr: "0 */2 * * *" },
  { label: "每周一 09:00", expr: "0 9 * * 1" },
];

export function humanizeCron(expr: string): string {
  const s = expr.trim();
  const preset = CRON_PRESETS.find((p) => p.expr === s);
  if (preset) return preset.label;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return s;
  const [min, hour, dom, mon, dow] = parts;
  if (dom === "*" && mon === "*" && dow === "*") {
    if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
      return `每天 ${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
    }
    if (min === "0" && hour.startsWith("*/")) {
      return `每 ${hour.slice(2)} 小时`;
    }
    if (min.startsWith("*/") && hour === "*") {
      return `每 ${min.slice(2)} 分钟`;
    }
  }
  return s;
}

function formatCountdown(iso?: string): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const diffMin = Math.round((t - Date.now()) / 60000);
  if (diffMin <= 0) return "即将触发";
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr} 小时后`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay} 天后`;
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
      setCustomCronOpen(!CRON_PRESETS.some((p) => p.expr === found.cronExpr.trim()));
      setCheckSectionOpen(Boolean(found.checkCmd?.trim()));
      setTestResult(null);
      setTestResultFromRun(false);
      setConfirmDelete(false);
      setSaveState("idle");
      setSaveError("");
    } else if (found && !draft) {
      setDraft(scheduleToDraft(found));
      setCustomCronOpen(!CRON_PRESETS.some((p) => p.expr === found.cronExpr.trim()));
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
        setSaveError("任务名称不能为空");
        return;
      }
      if (!nextDraft.prompt.trim()) {
        setSaveState("error");
        setSaveError("执行指令不能为空");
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
        setSaveError(e instanceof Error ? e.message : "保存失败");
      }
    },
    [onRefresh, flashSaved],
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
      setSaveError("请填写任务名称");
      return;
    }
    if (!draft.prompt.trim()) {
      setSaveState("error");
      setSaveError("请填写执行指令");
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
      setSaveError(e instanceof Error ? e.message : "创建失败");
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
    setCustomCronOpen(!CRON_PRESETS.some((p) => p.expr === s.cronExpr.trim()));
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
      setSaveError("请先填写前置条件脚本");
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
      setSaveError(e instanceof Error ? e.message : "试跑失败");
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
      setSaveError(e instanceof Error ? e.message : "触发失败");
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
      setSaveError(e instanceof Error ? e.message : "删除失败");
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
      setSaveError(e instanceof Error ? e.message : "导入失败");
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
    ? topicMap.get(draft.topicId)?.title || "绑定话题"
    : "";

  const subtitleIsError = Boolean(
    !draft?.isNew &&
      (selectedSchedule?.lastStatus === "error" || selectedSchedule?.lastCheckStatus === "error"),
  );

  const subtitleText = useMemo(() => {
    if (!draft) return "";
    if (draft.isNew) return "填写规则后点击创建 · 休眠错过自动跳过";
    if (selectedSchedule?.lastStatus === "running") return "成员正在执行本次定时任务…";
    if (selectedSchedule?.lastStatus === "error") {
      return selectedSchedule.lastError || "上次执行出错，请进入对应话题查看";
    }
    if (selectedSchedule?.lastCheckStatus === "error") {
      const at = selectedSchedule.lastCheckAt ? `${formatDateTime(selectedSchedule.lastCheckAt)} ` : "";
      return `上次检查 ${at}异常 · ${selectedSchedule.lastCheckSummary || "请点击试跑检查排查脚本"}`;
    }
    if (!draft.enabled) return "当前已暂停";
    const parts: string[] = [];
    const hasCheck = Boolean(draft.checkCmd.trim());
    if (hasCheck && selectedSchedule?.lastCheckAt) {
      const label =
        selectedSchedule.lastCheckStatus === "matched"
          ? "已命中"
          : selectedSchedule.lastCheckStatus === "skipped"
            ? "未命中"
            : "已检查";
      parts.push(`上次检查 ${formatDateTime(selectedSchedule.lastCheckAt)}（${label}）`);
    }
    if (selectedSchedule?.lastRunAt && hasCheck) {
      parts.push(`上次唤醒 ${formatDateTime(selectedSchedule.lastRunAt)}`);
    }
    if (selectedSchedule?.nextRunAt) {
      parts.push(
        `下次${hasCheck ? "检查" : "触发"} ${formatDateTime(selectedSchedule.nextRunAt)}（${formatCountdown(selectedSchedule.nextRunAt)}）`,
      );
    }
    if (parts.length === 0) return "休眠错过自动跳过";
    return parts.join(" · ");
  }, [draft, selectedSchedule]);

  return (
    <section className="sched-island" aria-label="定时任务">
      <header className="sched-topbar">
        <div className="sched-topbar-left">
          <span className="sched-topbar-title">定时任务</span>
          <span className="sched-topbar-sub">
            {schedules.length > 0 ? `${activeCount} / ${schedules.length} 项启用中` : "共 0 项"}
          </span>
        </div>
        <div className="sched-topbar-actions">
          {saveState === "saving" && <span className="sched-save-pill">保存中…</span>}
          {saveState === "saved" && (
            <span className="sched-save-pill is-ok">
              <Check size={12} />
              <span>已自动保存</span>
            </span>
          )}
          {saveState === "error" && (
            <span className="sched-save-pill is-error">{saveError}</span>
          )}
          {unimportedPaseoCount > 0 && (
            <button
              type="button"
              className="sched-btn"
              disabled={importing}
              onClick={() => void handleImportPaseo()}
            >
              导入 Paseo ({unimportedPaseoCount})
            </button>
          )}
          <button type="button" className="sched-btn is-primary" onClick={handleStartNew}>
            <Plus size={14} />
            <span>新建定时任务</span>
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
                  <span className="sched-rail-name">{draft.name.trim() || "未命名定时任务"}</span>
                </div>
                <div className="sched-rail-meta">
                  <span>{humanizeCron(draft.cronExpr)} · 草稿</span>
                </div>
              </div>
            )}
            {schedules.map((s) => {
              const selected = !draft?.isNew && s.id === selectedId;
              const countdown = s.enabled ? formatCountdown(s.nextRunAt) : "已暂停";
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
                      {humanizeCron(s.cronExpr)}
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
              <div className="sched-empty-title">还没有定时任务</div>
              <div className="sched-empty-desc">
                到点后会自动往对应话题发送指令并唤醒成员，运行中在左栏亮蓝点、完成后亮未读提醒。
              </div>
              <div className="sched-inset-ctrl">
                {unimportedPaseoCount > 0 && (
                  <button
                    type="button"
                    className="sched-btn"
                    onClick={() => void handleImportPaseo()}
                  >
                    导入 Paseo ({unimportedPaseoCount})
                  </button>
                )}
                <button type="button" className="sched-btn is-primary" onClick={handleStartNew}>
                  <Plus size={14} />
                  <span>新建定时任务</span>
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
                      placeholder="输入定时任务名称（如：每日夜间教训复盘）"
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
                      className="sched-btn"
                      disabled={runningNow}
                      onClick={() => void handleRunNow(false)}
                    >
                      <Play size={12} />
                      <span>{runningNow ? "执行中…" : "立即跑一次"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={`sched-switch${draft.enabled ? " is-on" : ""}`}
                    aria-label={draft.enabled ? "暂停定时任务" : "启用定时任务"}
                    onClick={() =>
                      updateDraftImmediate((prev) => ({ ...prev, enabled: !prev.enabled }))
                    }
                  />
                  <button
                    type="button"
                    className={`sched-btn${confirmDelete ? " is-danger" : " is-ghost"}`}
                    onClick={() => void handleDelete()}
                  >
                    <span>{draft.isNew ? "取消" : confirmDelete ? "确认删除" : "删除"}</span>
                  </button>
                </div>
              </div>

              {/* Group 1: Inset Rules */}
              <div className="sched-inset-group">
                <div className="sched-inset-row">
                  <span className="sched-inset-label">执行周期</span>
                  <div className="sched-inset-ctrl">
                    {CRON_PRESETS.map((p) => (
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
                      {customCronOpen ? "收起 Cron" : "自定义"}
                    </button>
                  </div>
                </div>

                {customCronOpen && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">
                        Cron 与时区
                        <span className="sched-inset-hint">分 时 日 月 周</span>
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
                    执行成员
                    {draft.agentIds.length === 0 && (
                      <span className="sched-inset-hint">未指定时按话题默认成员</span>
                    )}
                  </span>
                  <div className="sched-inset-ctrl">
                    <div className="sched-av-grid" role="group" aria-label="选择执行成员">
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
                                ? `${a.displayName}（已选 · 点击取消）`
                                : `${a.displayName}（点击加入）`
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
                    目标话题
                    <span className="sched-inset-hint">
                      {draft.topicMode === "reuse"
                        ? draft.freshSession
                          ? "每轮重置 CLI 会话"
                          : "延续话题上下文"
                        : "按日期新建话题"}
                    </span>
                  </span>
                  <div className="sched-inset-ctrl">
                    <div className="sched-seg" role="group" aria-label="目标话题模式">
                      <button
                        type="button"
                        className={draft.topicMode === "reuse" ? "is-on" : ""}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({ ...prev, topicMode: "reuse" }))
                        }
                      >
                        复用固定话题
                      </button>
                      <button
                        type="button"
                        className={draft.topicMode === "new" ? "is-on" : ""}
                        onClick={() =>
                          updateDraftImmediate((prev) => ({ ...prev, topicMode: "new" }))
                        }
                      >
                        每次新建话题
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
                        title="保留同一话题聊天时间线，但每轮清空 CLI --resume 防止上下文膨胀"
                      >
                        {draft.freshSession ? "✓ 每轮新会话" : "延续会话"}
                      </button>
                    )}
                  </div>
                </div>

                {draft.topicMode === "reuse" && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">指定到话题</span>
                      <div className="sched-inset-ctrl">
                        <SelectField
                          variant="inset"
                          defaultValue=""
                          ariaLabel="指定到话题"
                          value={draft.topicId}
                          options={[
                            { value: "", label: "首次触发自动新建专属话题" },
                            ...(draft.topicId && !topicMap.has(draft.topicId)
                              ? [{ value: draft.topicId, label: "当前绑定话题（已归档）" }]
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
                            <span>打开</span>
                            <ArrowUpRight size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                )}

                <div className="sched-inset-div" />
                <div className="sched-inset-row">
                  <span className="sched-inset-label">关联项目</span>
                  <div className="sched-inset-ctrl">
                    {draft.projectPaths.map((p) => (
                      <span key={p} className="sched-path-tag" title={p}>
                        <span>{tildePath(p)}</span>
                        <button
                          type="button"
                          className="sched-path-del"
                          aria-label={`移除 ${p}`}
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
                        placeholder="+ 工作区项目…"
                        ariaLabel="添加工作区项目"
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
                      className="sched-btn"
                      onClick={() => void handlePickProjectDir()}
                    >
                      <FolderPlus size={13} />
                      <span>目录</span>
                    </button>
                  </div>
                </div>

                {!checkSectionOpen && !draft.checkCmd.trim() && (
                  <>
                    <div className="sched-inset-div" />
                    <div className="sched-inset-row">
                      <span className="sched-inset-label">
                        前置条件
                        <span className="sched-inset-hint">先跑脚本，命中条件再唤醒成员</span>
                      </span>
                      <div className="sched-inset-ctrl">
                        <button
                          type="button"
                          className="sched-link"
                          onClick={() => setCheckSectionOpen(true)}
                        >
                          <Terminal size={12} />
                          <span>添加条件脚本</span>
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
                        <span>前置条件脚本</span>
                        <span className="sched-inset-hint">
                          退出码 0 唤醒并附输出 · 1 静默跳过 · 其他报错
                        </span>
                      </span>
                      <div className="sched-check-head-actions">
                        <div className="sched-timeout-field">
                          <span>超时</span>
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
                            popTitle="脚本超时时间"
                            rangeHint="1–300 秒"
                            variant="inset"
                            size="sm"
                            ariaLabel="脚本超时秒数"
                          />
                        </div>
                        <button
                          type="button"
                          className="sched-btn"
                          disabled={testingCheck || !draft.checkCmd.trim()}
                          onClick={() => void handleTestCheck()}
                        >
                          <Play size={11} />
                          <span>{testingCheck ? "试跑中…" : "试跑检查"}</span>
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
                          移除
                        </button>
                      </div>
                    </div>
                    <textarea
                      className="sched-check-ta"
                      value={draft.checkCmd}
                      spellCheck={false}
                      placeholder={
                        "例：git fetch -q && git status -sb | grep -q behind\n命中后 stdout 会自动附给成员（也可在下方指令中用 {{check_output}} 指定位置）"
                      }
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
                              ? "命中条件（将唤醒成员）"
                              : testResult.status === "skipped"
                                ? "未命中条件（静默跳过）"
                                : testResult.timedOut
                                  ? "检查超时（不唤醒）"
                                  : "脚本异常（不唤醒）"}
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
                                跳过条件直接唤醒
                              </button>
                            )}
                            <button
                              type="button"
                              className="sched-path-del"
                              aria-label="关闭试跑结果"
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
                      {draft.isNew ? "指令 Prompt" : "指令 Prompt（即时自动保存）"}
                    </span>
                    {draft.topicMode === "reuse" && draft.topicId && (
                      <button
                        type="button"
                        className="sched-link"
                        onClick={() => onJumpToTopic(draft.topicId)}
                      >
                        <span>打开「{boundTopicTitle}」</span>
                        <ArrowUpRight size={13} />
                      </button>
                    )}
                  </div>
                  <textarea
                    className="sched-prompt-ta"
                    value={draft.prompt}
                    placeholder="定时到达时发给成员的执行指令（以主人一等指令执行）"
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
                    className="sched-btn"
                    onClick={() => void handleDelete()}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="sched-btn is-primary"
                    disabled={saveState === "saving"}
                    onClick={() => void handleCreateNew()}
                  >
                    {saveState === "saving" ? "创建中…" : "创建定时任务"}
                  </button>
                </div>
              )}

              {!draft.isNew && (
                <div className="sched-runs">
                  <div className="sched-runs-title">最近触发（结果留在话题中）</div>
                  {runs.length === 0 ? (
                    <div className="sched-inset-hint">
                      暂无触发记录，可点击右上角「立即跑一次」验证。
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
                        {r.manual && <span className="sched-chip">手动</span>}
                        <span className="sched-run-summary" title={r.summary}>
                          {r.summary}
                        </span>
                        <button
                          type="button"
                          className="sched-link"
                          onClick={() => onJumpToTopic(r.topicId, r.messageId)}
                        >
                          <span>进话题</span>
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
