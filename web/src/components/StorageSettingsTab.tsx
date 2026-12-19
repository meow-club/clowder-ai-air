import { useEffect, useState } from "react";
import { ChevronRight, FolderOpen, HardDrive, RefreshCw, X } from "lucide-react";
import { api, subscribeGlobalEvents, type Agent, type StorageEntry, type StorageSnapshot } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { storageRows, storageSize as size } from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import { SelectField } from "./SelectField";
import "./StorageSettingsTab.css";

interface Props {
  agents: Agent[];
  onClose: () => void;
  onWorks: () => void;
  onPlugins: () => void;
  onTopic: (id: string) => void;
}

export function StorageSettingsTab({ agents, onClose, onWorks, onPlugins, onTopic }: Props) {
  const { L, t } = useI18n();
  const [snapshot, setSnapshot] = useState<StorageSnapshot>();
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [only, setOnly] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let pending = true;
    const unsubscribe = subscribeGlobalEvents({ onStorageScanUpdated: next => {
      pending = false;
      setSnapshot(next);
    } });
    api.storageSnapshot().then(next => { if (pending) setSnapshot(next); })
      .catch(err => { if (pending) setError(String(err)); });
    return () => { pending = false; unsubscribe(); };
  }, []);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 3800);
    return () => clearTimeout(id);
  }, [toast]);

  const labels: Record<string, string> = {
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
    working: L("使用中", "Active"), main: L("主仓库", "Main"),
    pending: L("有改动或未合并", "Changed or unmerged"), merged: L("已合并", "Merged"),
  };
  const warnings: Record<string, string> = {
    rotated_log: L("保留正在写入的日志。", "The current log will be kept."),
    library_backup: L("删除后无法再用这些备份恢复资源库。", "These backups will no longer be available for recovery."),
    dsh_cache: L("下次使用时会重新生成缓存。", "The cache will be recreated on next use."),
    orphan_topic_dir: L("此目录中的遗留文件将永久删除。", "All remaining files here will be permanently deleted."),
    merged_worktree: L("将移除此工作树并尝试删除已合并的本地分支。", "Removes this worktree and attempts to delete its merged local branch."),
  };
  const entries = (snapshot?.entries ?? []).map(e => ({
    ...e, name: e.cleanKind === "orphan_topic_dir"
      ? (e.category === "works" ? L("已删除作品的遗留目录", "Deleted work files") : L("已删除话题的遗留目录", "Deleted topic files"))
      : e.name || labels[e.category] || e.category,
  }));
  const groups = [
    { value: "clowder", label: L("猫咖数据", "Clowder"), color: "var(--blue)" },
    { value: "worktrees", label: L("项目工作树", "Worktrees"), color: "var(--green)" },
    { value: "cli", label: L("CLI 本地目录", "CLI folders"), color: "var(--ink-3)" },
  ].map(g => ({ ...g, bytes: entries.reduce((sum, e) => sum + (e.group === g.value ? e.bytes : 0), 0) }));
  const rows = storageRows(entries, group, query, only);
  const scanning = snapshot?.status === "scanning";
  const hasResults = snapshot && (snapshot.status === "done" || entries.length > 0);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await fn(); } catch (err) { setError(String(err)); } finally { setBusy(false); }
  }
  function scan() {
    setOnly(false);
    setQuery("");
    setGroup("");
    setExpanded([]);
    void run(async () => {
      await api.scanStorage();
      setSnapshot(await api.storageSnapshot());
    });
  }
  function clean(e: StorageEntry) {
    if (!window.confirm([L("确认清理", "Confirm cleanup"), e.name, size(e.bytes), e.path, warnings[e.cleanKind]].join("\n"))) return;
    void run(async () => {
      const result = await api.cleanStorage(e);
      setToast(L("已释放 ", "Freed ") + size(result.freedBytes));
      const next = await api.storageSnapshot();
      setSnapshot(next);
      if (!next.cleanBytes) setOnly(false);
    });
  }
  const scanButton = <button className={hasResults ? "btn" : "btn primary"} disabled={busy} onClick={scan}>
    <RefreshCw size={14} />{L("扫描占用", "Scan storage")}
  </button>;
  const reveal = L("在文件夹中显示", "Show in folder");
  return <>
    <div className="settings-head">
      <span>{t("settings.tab.storage")}</span>
      <button className="icon-btn" title={t("common.close")} onClick={onClose}><X size={16} /></button>
    </div>
    <div className="settings-body storage-body">
      {toast && <div className="storage-toast" role="status">{toast}</div>}
      {(error || snapshot?.error) && <div role="alert">{L("操作失败", "Operation failed")} · {error || snapshot?.error}</div>}
      {snapshot?.status === "canceled" && <small>{L("已取消扫描", "Scan canceled")}</small>}
      {scanning ? <div className="storage-empty" role="status">
        <RefreshCw size={28} />
        <strong>{L("正在扫描", "Scanning")} {groups.find(g => g.value === snapshot.current)?.label}</strong>
        <span>{snapshot.files.toLocaleString()} {L("个文件", "files")} · {size(snapshot.bytes)}</span>
        <button className="btn" disabled={busy} onClick={() => void run(() => api.cancelStorage())}>{L("取消扫描", "Cancel scan")}</button>
      </div> : !hasResults ? <div className="storage-empty">
        <HardDrive size={32} />
        <strong>{L("查看本机存储占用", "Check local storage")}</strong>
        <small>{L("按需扫描猫咖数据、项目工作树和 CLI 本地目录。扫描不会删除文件。", "Scan Clowder, worktrees and CLI folders on demand. Scanning never deletes files.")}</small>
        {scanButton}
      </div> : <>
        <div className="storage-line"><small>{L("按文件大小统计，实际占用以磁盘为准", "File sizes may differ from disk usage")}</small>{scanButton}</div>
        {snapshot.truncated && <div role="alert">{L("扫描已截断，达到 50 万个文件或 30 秒上限，仅显示已扫描的内容。", "Partial results. Reached 500,000 files or 30 seconds.")}</div>}
        {!!snapshot.unreadableCount && <div role="alert">{L("无法读取的项目", "Unreadable items")} · {snapshot.unreadableCount}</div>}
        <div className="storage-card">
          <div className="storage-line">
            <div><small>{L("已统计文件大小", "Total file size")}</small><strong className="storage-total">{size(snapshot.bytes)}</strong></div>
            {snapshot.cleanBytes ? <button className="storage-link" aria-pressed={only} onClick={() => { setOnly(!only); setQuery(""); setGroup(""); }}>
              {only ? L("仅可清理 ×", "Cleanable only ×") : L("可清理 ", "Cleanable ") + size(snapshot.cleanBytes)}
            </button> : <small>{L("暂无可清理项", "Nothing to clean")}</small>}
          </div>
          <div className="storage-meter">{groups.map(g => <span key={g.value} style={{ flex: g.bytes, background: g.color }} />)}</div>
          <div className="storage-line">{groups.map(g => <button key={g.value} aria-pressed={group === g.value}
            onClick={() => setGroup(group === g.value ? "" : g.value)}><i style={{ background: g.color }} />{g.label} {size(g.bytes)}</button>)}</div>
          <div className="storage-volumes"><span><HardDrive size={13} /> {L("磁盘可用 / 总容量", "Free / total")}</span>
            {snapshot.volumes?.map(v => <span key={v.name}>{v.name} {size(v.free)} / {size(v.total)}</span>)}
          </div>
        </div>
        <div className="storage-line">
          <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={L("搜索名称或路径", "Search name or path")} />
          <SelectField variant="filter" value={group} onChange={setGroup} options={[{ value: "", label: L("全部分类", "All categories") }, ...groups]} />
        </div>
        {groups.map(g => {
          if (group && group !== g.value) return null;
          const items = rows.filter(e => e.group === g.value);
          if (!items.length) return g.value === "worktrees" && !query && !only && !snapshot.truncated
            ? <small key={g.value}>{L("暂无关联的 Git 项目", "No linked Git projects")}</small> : null;
          return <section key={g.value}>
            <h4>{g.label} · {items.length}</h4>
            <div className="storage-list">{items.map(e => {
              const open = expanded.includes(e.path);
              return <div className="storage-item" key={e.path}>
                <div className="storage-line">
                  <button className="storage-row" aria-expanded={open} onClick={() => setExpanded(open ? expanded.filter(p => p !== e.path) : [...expanded, e.path])}>
                    <ChevronRight size={14} />
                    <span><b>{e.name}</b><small title={e.path}>{e.path}</small></span>
                    {agents.filter(a => e.agentIds?.includes(a.id)).map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
                    <b>{size(e.bytes)}</b>
                  </button>
                  <button className="icon-btn" title={reveal} aria-label={reveal} disabled={busy || !!e.unreadableCount && !e.dirs}
                    onClick={() => void run(() => api.revealStorage(e.path))}><FolderOpen size={15} /></button>
                  {e.cleanTargetId && <button className="storage-clean" disabled={busy} onClick={() => clean(e)}>{L("清理", "Clean")}</button>}
                </div>
                {!!e.unreadableCount && <small>{L("无权限或无法读取", "Access denied or unreadable")} · {e.unreadableCount}</small>}
                {open && <div className="storage-detail">
                  <div>{e.path}</div>
                  <small>{lifecycle[e.lifecycle]} {e.files} {L("个文件", "files")} · {L("跳过", "Skipped")} {e.skippedCount}</small>
                  {e.topChildren?.map(c => <div className="storage-line" key={c.name}><span>{c.name || L("其他", "Other")}</span>{size(c.bytes)}</div>)}
                  <div className="storage-line">
                    {e.category === "works" && <button onClick={onWorks}>{L("前往作品库", "Open works")}</button>}
                    {e.category === "plugins" && <button onClick={onPlugins}>{L("前往插件设置", "Plugin settings")}</button>}
                    {e.topicId && <button onClick={() => onTopic(e.topicId)}>{L("前往话题", "Open topic")}</button>}
                  </div>
                </div>}
              </div>;
            })}</div>
          </section>;
        })}
        {!rows.length && (query || only || group !== "worktrees") && <small>{L("没有匹配的项目", "No matches")}</small>}
      </>}
    </div>
  </>;
}
