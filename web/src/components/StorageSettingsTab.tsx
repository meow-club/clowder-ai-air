import { branchReceipt, WorktreePRHint } from "./WorktreePRHint";
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { GitBranch, ChevronRight, FolderOpen, HardDrive, RefreshCw, X } from "lucide-react";
import { api, subscribeGlobalEvents, type Agent, type StorageEntry, type WorktreeCleanupResult, type StorageSnapshot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { aggregateStorage, canRevealStorage, storageRepos, canPrioritize, mergedWorktrees, storageRows, storageSize as size } from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import { FolderPickerPopover } from "./FolderPickerPopover";
import { SearchField } from "./SearchField";
import { SelectField } from "./SelectField";
import { SettingsHeader } from "./SettingsHeader";
import "./StorageSettingsTab.css";

type BilingualFn = (zh: string, en: string) => string;
type StorageReceipt = ReturnType<typeof cleanupReceipt>;
type StorageGroupInfo = { value: string; label: string; color: string; bytes: number };
type StorageOperation = "running" | "cleaning" | undefined;

function ScanProgress({ snapshot, update }: {
  snapshot: StorageSnapshot;
  update: React.Ref<(next: StorageSnapshot) => void>;
}) {
  const { L } = useI18n();
  const [progress, setProgress] = useState(snapshot);
  useImperativeHandle(update, () => setProgress, []);
  return <span>{progress.files.toLocaleString()} {L("个文件", "files")} · {size(progress.bytes)}</span>;
}

function cleanupReceipt(targets: StorageEntry[], results: WorktreeCleanupResult[]) {
  const names = new Map(targets.map(e => [e.cleanTargetId, e.name]));
  const kept = results.filter(r => r.removed && r.branchStatus === "kept")
    .map(r => names.get(r.targetId) + " · " + branchReceipt(r));
  const skipped = results.filter(r => !r.removed).map(r => ({
    ...r, name: names.get(r.targetId) ?? "",
  }));
  return { removed: results.length - skipped.length, skipped, kept };
}

function buildStorageCopy(L: BilingualFn) {
  const labels: Record<string, string> = {
    memory: L("长期记忆", "Long-term memory"), config: L("配置文件", "Configuration files"),
    desktop_webview: L("桌面浏览器缓存", "Desktop browser cache"), quick_browser: L("随手看网页数据", "Quick Browser data"),
    database: L("主数据库", "Main database"), commons: L("共享协作库", "Shared database"),
    attachments: L("话题附件", "Attachments"), visuals: L("交互页与媒体", "Interactive pages and media"),
    works: L("作品快照", "Work snapshots"), library: L("资源库", "Library"),
    backups: L("资源库备份", "Library backups"), accounts: L("账号与隔离配置", "Accounts and profiles"),
    companion: L("主猫陪伴与活记忆", "Companion and memory"), plugins: L("外部插件", "Plugins"),
    log: L("运行日志", "Current log"), logs: L("轮转旧日志", "Rotated logs"),
    sessions: L("Pi 会话", "Pi sessions"), browser: L("浏览器扩展", "Browser extension"),
    bridge: L("DSH 桥接缓存", "DSH bridge cache"), other: L("其他数据", "Other data"),
  };
  const lifecycle: Record<string, string> = {
    locked: L("Git 已锁定", "Locked by Git"), check_failed: L("无法核实状态", "Could not verify status"),
    working: L("使用中", "Active"), main: L("主仓库", "Main"),
    pending: L("有改动或未合并", "Changed or unmerged"), merged: L("已合并", "Merged"),
  };
  const reasons: Record<string, string> = {
    ...lifecycle,
    dirty: L("有未提交改动", "Uncommitted or untracked files"),
    unmerged: L("未合并", "Not merged into the main worktree"),
    in_use: L("文件被占用，目录可能已部分移除。关闭相关程序后重新扫描", "File in use. Folder may be partially removed. Close the program and rescan"),
    junction_blocked: L("发现无法安全解除的链接，已停止清理。", "Cleanup stopped at an unsafe link."),
    remove_timeout: L("移除超时，请重新扫描确认结果。", "Removal timed out. Rescan to confirm."),
    partial_removed: L("Git 工位登记已移除，目录仍有残留，本地分支已保留。", "Git registration removed. Files remain and the local branch was kept."),
    remove_failed: L("移除失败，未能确定占用者。目录可能已部分移除，请重新扫描。", "Removal failed. Owner unknown. The folder may be partially removed. Rescan to check."),
  };
  const warnings: Record<string, string> = {
    rotated_log: L("保留正在写入的日志。", "The current log will be kept."),
    library_backup: L("删除后无法再用这些备份恢复资源库。", "These backups will no longer be available for recovery."),
    dsh_cache: L("下次使用时会重新生成缓存。", "The cache will be recreated on next use."),
    orphan_topic_dir: L("此目录中的遗留文件将永久删除。", "All remaining files here will be permanently deleted."),
    merged_worktree: L("将移除所列工作树（包括 Git 忽略的文件），并尝试删除已合入的本地分支。", "Removes the listed worktrees, including Git-ignored files, and attempts to delete merged local branches."),
  };
  return { labels, reasons, warnings };
}

function useStorageSnapshot(setError: (err: string) => void) {
  const [snapshot, setSnapshot] = useState<StorageSnapshot>();
  const progress = useRef<((next: StorageSnapshot) => void) | null>(null);
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const next = await api.storageSnapshot();
      if (request === revision.current) setSnapshot(next);
    } catch (err) {
      if (request === revision.current) setError(String(err));
    }
  }, [setError]);

  useEffect(() => {
    const unsubscribe = subscribeGlobalEvents({
      onReconnect: refresh,
      onStorageScanUpdated: next => {
        if (next.status === "scanning" && !next.entries && progress.current) {
          progress.current(next);
          return;
        }
        revision.current++;
        setSnapshot(prev => next.status === "scanning" && !next.entries && prev?.status === "scanning" ? { ...next, entries: prev.entries } : next);
      },
    });
    void refresh();
    return () => { revision.current++; unsubscribe(); };
  }, [refresh]);

  return { snapshot, progress, refresh };
}

function useStorageActions(
  L: BilingualFn,
  snapshot: StorageSnapshot | undefined,
  refresh: () => Promise<void>,
  setError: (err: string) => void,
  resetFilters: () => void,
  setOnly: (only: boolean) => void,
) {
  const [toast, setToast] = useState("");
  const [operation, setOperation] = useState<StorageOperation>();
  const [targets, setTargets] = useState<StorageEntry[]>([]);
  const [receipt, setReceipt] = useState<StorageReceipt>();
  const dialog = useRef<HTMLDialogElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const target = targets[0];

  useEffect(() => {
    if (!receipt && operation !== "cleaning") return;
    feedback.current?.focus({ preventScroll: true });
    feedback.current?.scrollIntoView({ block: "start" });
  }, [receipt, operation === "cleaning"]);

  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 3800);
    return () => clearTimeout(id);
  }, [toast]);

  async function run(fn: () => Promise<unknown>, action: "running" | "cleaning" = "running") {
    setOperation(action);
    setError("");
    try { await fn(); } catch (err) { setError(String(err)); } finally { setOperation(undefined); }
  }

  function scan(priorityPath?: string) {
    setReceipt(undefined);
    resetFilters();
    void run(async () => {
      await api.scanStorage(priorityPath);
      await refresh();
    });
  }

  function clean() {
    setReceipt(undefined);
    dialog.current?.close();
    void run(async () => {
      if (target.cleanKind === "merged_worktree") {
        const result = await api.cleanWorktrees(targets);
        const nextReceipt = cleanupReceipt(targets, result.results);
        setReceipt(nextReceipt);
        if (nextReceipt.skipped.length || snapshot?.cleanBytes === result.freedBytes) setOnly(false);
        await refresh();
        return;
      }
      const result = await api.cleanStorage(target);
      setToast(L("已释放 ", "Freed ") + size(result.freedBytes));
      await refresh();
      if (snapshot?.cleanBytes === target.bytes) setOnly(false);
    }, "cleaning");
  }

  return { toast, operation, targets, setTargets, receipt, dialog, feedback, run, scan, clean };
}

function StorageCleanupDialog({
  dialog, targets, warnings, busy, L, onClose, onConfirm,
}: {
  dialog: React.RefObject<HTMLDialogElement | null>;
  targets: StorageEntry[];
  warnings: Record<string, string>;
  busy: boolean;
  L: BilingualFn;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const target = targets[0];
  return (
    <dialog className="storage-confirm" ref={dialog} onClose={onClose}
      onKeyDown={e => e.stopPropagation()} aria-label={L("确认清理", "Confirm cleanup")}>
      {target && <>
        <h3>{L("确认清理", "Confirm cleanup")} · {targets.length === 1 ? target.name : L(targets.length + " 个工作树", targets.length + " worktrees")}</h3>
        <strong>{size(targets.reduce((total, e) => total + e.bytes, 0))}</strong>
        <div className="storage-targets">{targets.map(e => <p key={e.path}>{targets.length > 1 && <strong>{e.name} · {size(e.bytes)}<br /></strong>}{e.path}</p>)}</div>
        <p>{warnings[target.cleanKind]}</p>
        <b>{L("清理后无法撤销", "Cleanup cannot be undone")}</b>
        <div className="storage-line">
          <button className="btn" onClick={() => dialog.current?.close()}>{L("取消", "Cancel")}</button>
          <button className="btn" disabled={busy} onClick={onConfirm}>{L("确认清理", "Confirm cleanup")}</button>
        </div>
      </>}
    </dialog>
  );
}

function StorageStatusFeedback({
  operation, receipt, feedback, toast, snapshot, scanning, busy, progress, reasons, agents, L, onScan, onCancelScan, onTopic,
}: {
  operation: StorageOperation;
  receipt: StorageReceipt | undefined;
  feedback: React.RefObject<HTMLDivElement | null>;
  toast: string;
  snapshot: StorageSnapshot | undefined;
  scanning: boolean;
  busy: boolean;
  progress: React.RefObject<((next: StorageSnapshot) => void) | null>;
  reasons: Record<string, string>;
  agents: Agent[];
  L: BilingualFn;
  onScan: () => void;
  onCancelScan: () => void;
  onTopic: (id: string) => void;
}) {
  return <>
    {operation === "cleaning" && !receipt && <div ref={feedback} tabIndex={-1} role="status">{L("正在检查并清理…", "Checking and cleaning…")}</div>}
    {receipt && <div ref={feedback} tabIndex={-1} role="status" className="storage-receipt">
      <div className="storage-line">
        <strong>{L("已移除 ", "Removed ") + receipt.removed + L(" 项，跳过 ", ", skipped ") + receipt.skipped.length + L(" 项", "")}</strong>
        {!!receipt.skipped.length && <button className="storage-link" disabled={busy || scanning} onClick={onScan}>{L("重新扫描", "Rescan")}</button>}
      </div>
      {receipt.kept.map((line, i) => <div key={i}>{line}</div>)}
      {receipt.skipped.map(r => <div key={r.targetId}>
        {r.name} · {reasons[r.reason ?? ""] ?? reasons.check_failed} {r.file} {r.process} {r.pid}
        {r.probeUnavailable && L("（未安装 lsof）", " (lsof unavailable)")}
        {agents.filter(a => r.agentIds?.includes(a.id)).map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
        {r.topicId && <button className="storage-link" onClick={() => onTopic(r.topicId!)}>{L("前往话题", "Open topic")}</button>}
      </div>)}
    </div>}
    {toast && <div className="storage-toast" role="status">{toast}</div>}
    {snapshot?.error && <div role="alert">{L("操作失败", "Operation failed")} · {snapshot.error}</div>}
    {snapshot?.status === "canceled" && <small>{L("已取消扫描", "Scan canceled")}</small>}
    {scanning && snapshot && <div className="storage-line" role="status">
      <progress aria-label={L("正在扫描", "Scanning")} />
      <strong>{L("正在扫描", "Scanning")}</strong>
      <ScanProgress snapshot={snapshot} update={progress} />
      <button className="btn" disabled={busy} onClick={onCancelScan}>{L("取消扫描", "Cancel scan")}</button>
    </div>}
  </>;
}

function StorageSummaryCard({
  snapshot, groups, group, only, busy, scanButton, L, onScan, onToggleOnly, onSelectGroup,
}: {
  snapshot: StorageSnapshot;
  groups: StorageGroupInfo[];
  group: string;
  only: boolean;
  busy: boolean;
  scanButton: React.ReactNode;
  L: BilingualFn;
  onScan: () => void;
  onToggleOnly: () => void;
  onSelectGroup: (next: string) => void;
}) {
  return <>
    <div className="storage-line"><small>{L("按文件大小统计，实际占用以磁盘为准", "File sizes may differ from disk usage")}</small>{!snapshot.worktreeCheckFailed && scanButton}</div>
    {snapshot.worktreeCheckFailed && <div className="storage-line" role="alert">
      <span>{L("部分项目或 Git 仓库无法读取，工作树清单可能不完整。", "Some projects or Git repositories could not be read. The worktree list may be incomplete.")}</span>
      <button className="storage-link" disabled={busy} onClick={onScan}>{L("重新扫描", "Rescan")}</button>
    </div>}
    {snapshot.truncated && <div role="alert">{L("大小统计已达上限，可优先统计未完成的项目。", "Partial results. Reached 500,000 files or 30 seconds.")}</div>}
    {!!snapshot.unreadableCount && <div role="alert">{L("无法读取的项目", "Unreadable items")} · {snapshot.unreadableCount}</div>}
    <div className="storage-card">
      <div className="storage-line">
        <div><small>{L("已统计文件大小", "Total file size")}</small><strong className="storage-total">{size(snapshot.bytes)}</strong></div>
        {snapshot.cleanBytes ? <button className="storage-link" aria-pressed={only} onClick={onToggleOnly}>
          {only ? L("仅可清理 ×", "Cleanable only ×") : L("可清理 ", "Cleanable ") + size(snapshot.cleanBytes)}
        </button> : <small>{L("暂无可清理项", "Nothing to clean")}</small>}
      </div>
      <div className="storage-meter">{groups.map(g => <span key={g.value} style={{ flex: g.bytes, background: g.color }} />)}</div>
      <div className="storage-line">{groups.map(g => <button key={g.value} aria-pressed={group === g.value}
        onClick={() => onSelectGroup(group === g.value ? "" : g.value)}><i style={{ background: g.color }} />{g.label} {size(g.bytes)}</button>)}</div>
      <div className="storage-volumes"><span><HardDrive size={13} /> {L("磁盘可用 / 总容量", "Free / total")}</span>
        {snapshot.volumes?.map(v => <span key={v.name}>{v.name} {size(v.free)} / {size(v.total)}</span>)}
      </div>
    </div>
  </>;
}

function StorageEntryRow({
  entry: e, open, agents, scanning, busy, reveal, reasons, L, onToggle, onReveal, onPrioritize, onClean, onTopic, onWorks, onPlugins,
}: {
  entry: StorageEntry;
  open: boolean;
  agents: Agent[];
  scanning: boolean;
  busy: boolean;
  reveal: string;
  reasons: Record<string, string>;
  L: BilingualFn;
  onToggle: () => void;
  onReveal: () => void;
  onPrioritize: () => void;
  onClean: () => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  const active = open ? agents.filter(a => e.agentIds?.includes(a.id)) : [];
  return (
    <div className="storage-item">
      <div className="storage-line storage-main">
        <button className="storage-row" aria-expanded={open} onClick={onToggle}>
          <ChevronRight size={14} />
          <span><b className={e.prNumber ? "storage-pr" : undefined}>{e.prNumber ? <strong title={e.name}>{e.name}</strong> : e.name}{e.lifecycle && <span className={"is-" + e.lifecycle}> · {e.prNumber ? L("已合入 #", "Merged #") + e.prNumber : reasons[e.lifecycle]}</span>}</b><small title={e.path}>{e.path}</small></span>
          <b>{e.sizeState === "unmeasured" ? scanning ? "…" : L("未统计", "Unknown") : (e.sizeState === "partial" ? "≥ " : "") + size(e.bytes)}</b>
        </button>
        <button className="icon-btn" title={reveal} aria-label={reveal} disabled={busy || scanning || !canRevealStorage(e)}
          onClick={onReveal}><FolderOpen size={15} /></button>
        {!scanning && canPrioritize(e) ? <button className="storage-link" disabled={busy} onClick={onPrioritize}>{L("优先统计", "Prioritize")}</button> : e.cleanTargetId && <button className="storage-clean" disabled={busy} onClick={onClean}>{L("清理", "Clean")}</button>}
      </div>
      {!!e.unreadableCount && <small>{L("无权限或无法读取", "Access denied or unreadable")} · {e.unreadableCount}</small>}
      {open && <div className="storage-detail">
        {(active.length > 0 || e.topicId) && <div className="storage-line">
          {active.map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
          {e.topicId && <button className="storage-link" onClick={() => onTopic(e.topicId)}>{L("前往话题", "Open topic")}</button>}
        </div>}
        <small>{e.files} {L("个文件", "files")} · {L("跳过", "Skipped")} {e.skippedCount}</small>
        {e.topChildren?.map(c => <div className="storage-line" key={c.name}><span>{c.name || L("其他", "Other")}</span>{c.sizeState === "unmeasured" ? L("未统计", "Not measured") : (c.sizeState === "partial" ? "≥ " : "") + size(c.bytes)}</div>)}
        {(e.category === "works" || e.category === "plugins") && <div className="storage-line">
          {e.category === "works" && <button onClick={onWorks}>{L("前往作品库", "Open works")}</button>}
          {e.category === "plugins" && <button onClick={onPlugins}>{L("前往插件设置", "Plugin settings")}</button>}
        </div>}
      </div>}
    </div>
  );
}

function StorageGroupSection({
  groupInfo: g, items, snapshot, hasProjects, query, only, scanning, busy, expanded, agents, reveal, reasons, L,
  onPickProject, onSetTargets, onScan, onToggleExpand, onReveal, onTopic, onWorks, onPlugins,
}: {
  groupInfo: StorageGroupInfo;
  items: StorageEntry[];
  snapshot: StorageSnapshot;
  hasProjects: boolean;
  query: string;
  only: boolean;
  scanning: boolean;
  busy: boolean;
  expanded: string[];
  agents: Agent[];
  reveal: string;
  reasons: Record<string, string>;
  L: BilingualFn;
  onPickProject: () => void;
  onSetTargets: (entries: StorageEntry[]) => void;
  onScan: (priorityPath?: string) => void;
  onToggleExpand: (path: string) => void;
  onReveal: (path: string) => void;
  onTopic: (id: string) => void;
  onWorks: () => void;
  onPlugins: () => void;
}) {
  if (!items.length) {
    return g.value === "worktrees" && !query && !only && !scanning && !snapshot.worktreeCheckFailed
      ? <div className="storage-line">
          <small>{hasProjects ? L("关联目录及其一级子目录中未发现 Git 仓库", "No Git repositories in linked folders or their immediate children") : L("暂无关联的 Git 项目", "No linked Git projects")}</small>
          <button className="storage-link" onClick={onPickProject}>{hasProjects ? L("重新选择目录", "Choose another folder") : L("关联项目", "Link project")}</button>
        </div> : null;
  }
  const merged = mergedWorktrees(items);
  return (
    <section>
      <div className="storage-line">
        <h4>{g.label} · {items.length}</h4>
        {!!merged.length && <button className="storage-clean" disabled={busy} onClick={() => onSetTargets(merged)}>
          {L("清理已合入项（" + merged.length + "）", "Clean merged (" + merged.length + ")")}
        </button>}
      </div>
      {g.value === "worktrees" && <WorktreePRHint hint={snapshot} retry={() => onScan()} />}
      {g.value === "untracked" && <small>{L("未在 Git 登记的目录或链接空壳，仅供查看，不参与清理。", "Folders or links not registered with Git. View only, excluded from cleanup.")}</small>}
      {g.value === "cli" && <small>{L("CLI 目录可能包含历史记录和凭证，仅供查看。", "CLI folders may contain history and credentials. Read only.")}</small>}
      <div className="storage-list">{Array.from(storageRepos(items), ([path, list]) => <div key={path}>
        {path && <h4 title={path}><GitBranch size={14} /> {list[0].repoName} · {list.length}</h4>}
        {list.map(e => (
          <StorageEntryRow
            key={e.path}
            entry={e}
            open={expanded.includes(e.path)}
            agents={agents}
            scanning={scanning}
            busy={busy}
            reveal={reveal}
            reasons={reasons}
            L={L}
            onToggle={() => onToggleExpand(e.path)}
            onReveal={() => onReveal(e.path)}
            onPrioritize={() => onScan(e.path)}
            onClean={() => onSetTargets([e])}
            onTopic={onTopic}
            onWorks={onWorks}
            onPlugins={onPlugins}
          />
        ))}
      </div>)}</div>
    </section>
  );
}

interface Props {
  hasProjects: boolean;
  agents: Agent[];
  onRegisterProject: (path: string) => Promise<unknown>;
  onClose: () => void;
  onWorks: () => void;
  onPlugins: () => void;
  onTopic: (id: string) => void;
}

export function StorageSettingsTab({ hasProjects, agents, onRegisterProject, onClose, onWorks, onPlugins, onTopic }: Props) {
  const { L, t } = useI18n();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [only, setOnly] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState(false);
  const { snapshot, progress, refresh } = useStorageSnapshot(setError);
  const resetFilters = () => { setOnly(false); setQuery(""); setGroup(""); setExpanded([]); };
  const { toast, operation, targets, setTargets, receipt, dialog, feedback, run, scan, clean } =
    useStorageActions(L, snapshot, refresh, setError, resetFilters, setOnly);
  const busy = !!operation;

  const { labels, reasons, warnings } = buildStorageCopy(L);
  const entries = aggregateStorage(snapshot?.entries ?? []).map(e => ({
    ...e, name: e.orphan || e.cleanKind === "orphan_topic_dir"
      ? (e.category === "works" ? L("已删除作品的遗留目录", "Deleted work files") : L("已删除话题的遗留目录", "Deleted topic files"))
      : e.group === "clowder" && e.name ? labels[e.category] + " · " + e.name : e.name || labels[e.category] || e.category,
  }));
  const groups: StorageGroupInfo[] = [
    { value: "clowder", label: L("猫咖数据", "Clowder"), color: "var(--blue)" },
    { value: "worktrees", label: L("项目工作树", "Worktrees"), color: "var(--green)" },
    { value: "cli", label: L("CLI 本地目录", "CLI folders"), color: "var(--ink-3)" },
    { value: "untracked", label: L("未登记目录", "Unregistered directories"), color: "var(--hairline-strong)" },
  ].map(g => ({ ...g, bytes: entries.reduce((sum, e) => sum + (e.group === g.value ? e.bytes : 0), 0) }));
  const rows = storageRows(entries, group, query, only);
  const scanning = snapshot?.status === "scanning";
  const hasResults = snapshot && (snapshot.status === "done" || entries.length > 0);
  const scanButton = <button className={hasResults ? "btn" : "btn primary"} disabled={busy} onClick={() => scan()}>
    <RefreshCw size={14} />{L("扫描占用", "Scan storage")}
  </button>;
  const reveal = L("在文件夹中显示", "Show in folder");
  const toggleExpand = (path: string) => setExpanded(prev => prev.includes(path) ? prev.filter(p => p !== path) : [...prev, path]);

  return <>
    <SettingsHeader title={t("settings.tab.storage")} onClose={onClose} />
    {error && <div className="storage-error" role="alert">
      <span>{L("操作失败", "Operation failed")} · {error}</span>
      <button className="icon-btn" aria-label={t("common.close")} onClick={() => setError("")}><X size={14} /></button>
    </div>}
    {picking && <div className="storage-picker">
      <FolderPickerPopover projects={[]} selectedPaths={[]} onSelectProject={() => setPicking(false)}
        onSelectPath={async path => { await onRegisterProject(path); scan(); }} onClose={() => setPicking(false)} />
    </div>}
    <StorageCleanupDialog dialog={dialog} targets={targets} warnings={warnings} busy={busy} L={L}
      onClose={() => setTargets([])} onConfirm={clean} />
    <div className="settings-body storage-body">
      <StorageStatusFeedback
        operation={operation} receipt={receipt} feedback={feedback} toast={toast} snapshot={snapshot}
        scanning={scanning} busy={busy} progress={progress} reasons={reasons} agents={agents} L={L}
        onScan={() => scan()} onCancelScan={() => void run(async () => { await api.cancelStorage(); await refresh(); })}
        onTopic={onTopic}
      />
      {!hasResults ? scanning ? null : <div className="storage-empty">
        <HardDrive size={32} />
        <strong>{L("查看本机存储占用", "Check local storage")}</strong>
        <small>{L("按需扫描猫咖数据、项目工作树和 CLI 本地目录。扫描不会删除文件。", "Scan Clowder, worktrees and CLI folders on demand. Scanning never deletes files.")}</small>
        {scanButton}
      </div> : <>
        {!scanning && <StorageSummaryCard
          snapshot={snapshot} groups={groups} group={group} only={only} busy={busy} scanButton={scanButton} L={L}
          onScan={() => scan()} onToggleOnly={() => { setOnly(!only); setQuery(""); setGroup(""); }} onSelectGroup={setGroup}
        />}
        <div className="storage-filter-bar">
          <SearchField variant="card" size="md" fullWidth className="storage-search"
            value={query} onChange={setQuery} placeholder={L("搜索名称或路径", "Search name or path")} />
          <SelectField variant="filter" defaultValue="" align="right" ariaLabel={L("按分类筛选", "Filter by category")}
            className="storage-filter-select" value={group} onChange={setGroup}
            options={[{ value: "", label: L("全部分类", "All categories") }, ...groups]} />
        </div>
        {groups.map(g => (group && group !== g.value) ? null : (
          <StorageGroupSection
            key={g.value} groupInfo={g} items={rows.filter(e => e.group === g.value)} snapshot={snapshot}
            hasProjects={hasProjects} query={query} only={only} scanning={scanning} busy={busy} expanded={expanded}
            agents={agents} reveal={reveal} reasons={reasons} L={L}
            onPickProject={() => setPicking(true)} onSetTargets={setTargets} onScan={scan}
            onToggleExpand={toggleExpand} onReveal={path => void run(() => api.revealStorage(path))}
            onTopic={onTopic} onWorks={onWorks} onPlugins={onPlugins}
          />
        ))}
        {!rows.length && (query || only || (group && group !== "worktrees")) && <small>{L("没有匹配的项目", "No matches")}</small>}
      </>}
    </div>
  </>;
}
