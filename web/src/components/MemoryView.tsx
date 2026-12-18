import {
  AlertTriangle, Brain, Folder, Pencil, Plus, RefreshCw,
  RotateCcw, Search, SlidersHorizontal, Sparkles, Trash2, X,
} from "lucide-react";
import {
  useCallback, useEffect, useMemo, useRef, useState, type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
} from "react";
import {
  api, type Agent, type MemoryCreateRequest, type MemoryDreamRun,
  type MemoryItem, type MemoryKind, type MemoryScope, type MemoryStatus, type Project,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { MemorySettingsDrawer } from "./MemorySettingsDrawer";
import {
  agentName, buildMemoryProjectMap, errorText, findReadyMemoryAgent, formatMemoryDateTime, isMemoryKind,
  MEMORY_KINDS, MEMORY_SCOPES, memoryKindLabel, memoryScopeLabel,
  memoryStatusLabel, readyMemoryAgents, withEditingMemoryItem,
} from "./memoryViewUtils";
import "./MemoryView.css";
interface MemoryViewProps {
  agents: Agent[]; projects: Project[]; scopeTabs: ReactNode;
  onOpenMemberSettings?: () => void;
}
const KIND_OPTIONS = MEMORY_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>);
const SCOPE_OPTIONS = MEMORY_SCOPES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>);

function State(props: { error?: boolean; children: ReactNode }) {
  return <div className={`mem-state${props.error ? " is-error" : ""}`} role="status">{props.children}</div>;
}

interface ItemFormProps {
  item?: MemoryItem; agents: Agent[]; projects: Project[];
  onSubmit: (body: MemoryCreateRequest) => Promise<void>; onCancel: () => void;
}

function ItemForm({ item, agents, projects, onSubmit, onCancel }: ItemFormProps) {
  const editing = Boolean(item);
  const [text, setText] = useState(item?.text ?? "");
  const [kind, setKind] = useState<MemoryKind>(isMemoryKind(item?.kind) ? item.kind : "fact");
  const [scope, setScope] = useState<MemoryScope>(
    item?.scope === "project" || item?.scope === "agent" ? item.scope : "global");
  const [projectId, setProjectId] = useState(item?.projectId ?? "");
  const [agentId, setAgentId] = useState(item?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return setErr("记忆内容不能为空");
    if (!editing && scope === "project" && !projectId) return setErr("请选择项目");
    if (!editing && scope === "agent" && !agentId) return setErr("请选择成员");
    setBusy(true); setErr(null);
    try {
      await onSubmit({ text: value, kind, scope, projectId: scope === "project" ? projectId : "",
        agentId: scope === "agent" ? agentId : "" });
      setBusy(false); if (!editing) onCancel();
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  return (
    <form className="mem-form" onSubmit={(e) => void submit(e)}>
      <textarea className="mem-textarea" rows={editing ? 4 : 3} value={text} disabled={busy}
        autoFocus={editing} placeholder="写下值得长期记住的内容…" aria-label="记忆内容"
        onChange={(e) => { setText(e.target.value); setErr(null); }}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onCancel(); } }} />
      <div className="mem-form-grid">
        <select className="mem-input" aria-label="记忆类型" value={kind} disabled={busy}
          onChange={(e) => setKind(isMemoryKind(e.target.value) ? e.target.value : "fact")}>{KIND_OPTIONS}</select>
        {!editing && <select className="mem-input" aria-label="记忆范围" value={scope} disabled={busy}
          onChange={(e) => setScope(e.target.value as MemoryScope)}>{SCOPE_OPTIONS}</select>}
        {!editing && scope === "project" && (
          <select className="mem-input" aria-label="选择项目" value={projectId} disabled={busy}
            onChange={(e) => setProjectId(e.target.value)}><option value="">选择项目…</option>
            {projects.map((p) => <option key={p.id} value={p.path}>{p.name}</option>)}
          </select>)}
      </div>
      {!editing && scope === "agent" && (
        <div className="mem-avatar-pick" role="group" aria-label="选择成员">
          {agents.length === 0 ? <span className="mem-note">暂无成员可选</span> : agents.map((agent) => (
            <button key={agent.id} type="button" disabled={busy} title={agentName(agent)}
              className={`mem-avatar-btn${agentId === agent.id ? " is-selected" : ""}`}
              aria-label={agentName(agent)} aria-pressed={agentId === agent.id}
              onClick={() => setAgentId(agent.id)}><AgentAvatar agent={agent} size={AVATAR_SIZE.control} /></button>
          ))}
        </div>
      )}
      {err && <div className="mem-note is-err" role="alert">{err}</div>}
      <div className="mem-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>取消</button>
        <button type="submit" className="btn btn-sm primary" disabled={busy}>
          {busy ? "保存中…" : editing ? "保存修改" : "保存记忆"}</button>
      </div>
    </form>
  );
}
export function MemoryView({ agents, projects, scopeTabs, onOpenMemberSettings }: MemoryViewProps) {
  const [status, setStatus] = useState<MemoryStatus | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [itemsErr, setItemsErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | "">("");
  const [view, setView] = useState<"items" | "dreams">("items");
  const [creating, setCreating] = useState(false);
  const [editingItem, setEditingItem] = useState<MemoryItem | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState("");
  const [dreams, setDreams] = useState<MemoryDreamRun[]>([]);
  const [dreamsLoading, setDreamsLoading] = useState(false);
  const [dreamsErr, setDreamsErr] = useState<string | null>(null);
  const [runningDream, setRunningDream] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const itemsSeq = useRef(0);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const projectMap = useMemo(() => buildMemoryProjectMap(projects), [projects]);
  const config = status?.config;
  const readyAgents = useMemo(() => readyMemoryAgents(agents), [agents]);
  const readyAgent = findReadyMemoryAgent(agents, config?.agentId ?? "");
  const boundAgentUnavailable = Boolean(config?.agentId) && !readyAgent;
  const loadStatus = useCallback(async () => {
    try { setStatus(await api.getMemoryStatus()); setStatusErr(null); }
    catch (e) { setStatusErr(errorText(e)); }
  }, []);
  const loadItems = useCallback(async (q: string, scope: MemoryScope | "") => {
    const seq = ++itemsSeq.current;
    setItemsLoading(true);
    try {
      const res = await api.listMemoryItems(q, scope);
      if (seq !== itemsSeq.current) return;
      setItems(Array.isArray(res.items) ? res.items : []); setItemsErr(null);
    } catch (e) {
      if (seq === itemsSeq.current) setItemsErr(errorText(e));
    } finally {
      if (seq === itemsSeq.current) setItemsLoading(false);
    }
  }, []);
  const loadDreams = useCallback(async () => {
    setDreamsLoading(true);
    try {
      const res = await api.listMemoryDreams();
      setDreams(Array.isArray(res.runs) ? res.runs : []); setDreamsErr(null);
    } catch (e) { setDreamsErr(errorText(e)); }
    finally { setDreamsLoading(false); }
  }, []);
  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);
  useEffect(() => { void loadItems(debounced, scopeFilter); }, [debounced, scopeFilter, loadItems]);
  useEffect(() => { if (view === "dreams") void loadDreams(); }, [view, loadDreams]);
  const reload = async () => { await Promise.all([loadDreams(), loadItems(debounced, scopeFilter)]); };
  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        loadStatus(), loadItems(debounced, scopeFilter),
        view === "dreams" ? loadDreams() : Promise.resolve(),
      ]);
    } finally { setRefreshing(false); }
  };
  const handleCreate = async (body: MemoryCreateRequest) => {
    await api.createMemoryItem(body);
    await loadItems(debounced, scopeFilter);
    setNotice({ kind: "ok", text: "已新建记忆" });
  };
  const handleUpdate = async (item: MemoryItem, body: MemoryCreateRequest) => {
    await api.updateMemoryItem(item.id, { text: body.text, kind: body.kind });
    setItems((prev) => prev.map((entry) => (
      entry.id === item.id ? { ...entry, text: body.text, kind: body.kind } : entry)));
    setEditingItem(null); setNotice({ kind: "ok", text: "已保存记忆修改" });
    if (!items.some((entry) => entry.id === item.id)) void loadItems(debounced, scopeFilter);
  };
  const handleDelete = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      await api.deleteMemoryItem(item.id);
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      setConfirmDeleteId(null); setNotice({ kind: "ok", text: "已遗忘该条记忆" });
    } catch (e) { setNotice({ kind: "err", text: `遗忘失败：${errorText(e)}` }); }
    finally { setBusyId(""); }
  };
  const handleDream = async () => {
    if (!readyAgent) {
      if (readyAgents.length > 0) setSettingsOpen(true);
      else onOpenMemberSettings?.();
      return;
    }
    setRunningDream(true);
    try { await api.runMemoryDream(); await reload(); setNotice({ kind: "ok", text: "已整理记忆" }); }
    catch (e) { setNotice({ kind: "err", text: `整理失败：${errorText(e)}` }); }
    finally { setRunningDream(false); }
  };
  const handleRollback = async (run: MemoryDreamRun) => {
    setBusyId(run.id);
    try { await api.rollbackMemoryDream(run.id); await reload(); setNotice({ kind: "ok", text: "已回滚该次整理" }); }
    catch (e) { setNotice({ kind: "err", text: `回滚失败：${errorText(e)}` }); }
    finally { setBusyId(""); }
  };
  const selectView = (next: "items" | "dreams") => { setView(next); setNotice(null); };
  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = view === "items" ? "dreams" : "items";
    selectView(next); window.setTimeout(() => document.getElementById(`mem-tab-${next}`)?.focus(), 0);
  };
  const visibleItems = withEditingMemoryItem(items, editingItem);
  return (
    <div className="data-island mem-island" id="data-panel-memory" role="tabpanel" aria-labelledby="data-tab-memory">
        <div className="data-topbar">
          <div className="data-topbar-left">{scopeTabs}</div>
          <div className="data-topbar-right">
          <span className="data-live-pill" title={config?.enabled && boundAgentUnavailable
            ? "原负责整理的猫猫已不可用，当前仅本机手动管理记忆"
            : "猫咖内置长期记忆，默认本机启用"}>
            <span className="data-live-dot" />
            <span>{memoryStatusLabel(config, agents)}</span>
          </span>
          <button type="button" className={`icon-btn data-refresh-btn${refreshing ? " is-spinning" : ""}`}
            title="立即刷新" aria-label="立即刷新" onClick={() => void handleRefresh()}>
            <RefreshCw size={14} />
          </button>
          <button type="button" className="btn btn-sm subtle" aria-expanded={settingsOpen}
            aria-controls="memory-settings-drawer" onClick={() => setSettingsOpen(true)}>
            <SlidersHorizontal size={13} /><span>设置</span></button></div>
      </div>
      <div className="data-topbar mem-toolbar">
        <div className="data-mode-seg" role="tablist" aria-label="长期记忆内容" onKeyDown={onTabKeyDown}>
          {(["items", "dreams"] as const).map((tab) => (
            <button key={tab} id={`mem-tab-${tab}`} type="button" role="tab" aria-selected={view === tab}
              aria-controls={`mem-panel-${tab}`} tabIndex={view === tab ? 0 : -1}
              className={view === tab ? "is-active" : ""} onClick={() => selectView(tab)}>
              {tab === "items" ? "记忆条目" : "做梦日志"}</button>))}
        </div>
        {view === "items" ? (
          <div className="mem-toolbar-right">
            <div className="data-search-box mem-search">
              <Search size={13} />
              <input value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索记忆…" aria-label="搜索长期记忆" />
              {query && <button type="button" className="data-search-clear" aria-label="清空搜索"
                onClick={() => setQuery("")}><X size={11} /></button>}
            </div>
            <select className="mem-scope-select" aria-label="按范围筛选" value={scopeFilter}
              onChange={(e) => setScopeFilter(e.target.value as MemoryScope | "")}>
              <option value="">全部范围</option>{SCOPE_OPTIONS}</select>
            <button type="button" className="btn btn-sm primary" aria-expanded={creating}
              onClick={() => setCreating((v) => !v)}>
              <Plus size={13} /><span>新建</span></button></div>
        ) : (
          <div className="mem-toolbar-right">
            <button type="button" className="btn btn-sm primary" disabled={runningDream}
              title={readyAgent ? undefined : readyAgents.length === 0
                ? "还没有可用团队成员，请先前往 设置 → 团队成员"
                : "先选择一只可用的猫猫负责整理记忆"}
              onClick={() => void handleDream()}>
              <Sparkles size={13} /><span>{runningDream ? "整理中…" : "立即整理"}</span></button></div>)}
      </div>
      <div className="mem-body thin-scroll">
        {notice && (
          <div className={`mem-banner ${notice.kind === "ok" ? "is-ok" : "is-err"}`}
            role={notice.kind === "err" ? "alert" : "status"}>
            <span>{notice.text}</span>
            <button type="button" className="btn btn-sm ghost" aria-label="关闭提示"
              onClick={() => setNotice(null)}><X size={12} /></button></div>)}
        {view === "items" && (
          <div id="mem-panel-items" role="tabpanel" aria-labelledby="mem-tab-items" className="mem-panel">
            {creating && (
              <ItemForm agents={agents} projects={projects} onSubmit={handleCreate}
                onCancel={() => setCreating(false)} />)}
            {itemsLoading && visibleItems.length === 0 ? (
              <State><RefreshCw size={17} className="is-spinning"/><span>正在读取长期记忆…</span></State>)
            : itemsErr && visibleItems.length === 0 ? (
              <State error><AlertTriangle size={18} /><span>{itemsErr}</span><button type="button"
                className="btn btn-sm" onClick={() => void loadItems(debounced, scopeFilter)}>重试</button></State>)
            : visibleItems.length === 0 ? (
              creating ? null : <State>
                <Brain size={20} />
                <strong>{debounced || scopeFilter ? "没有匹配的记忆" : "还没有长期记忆"}</strong>
                <span>{debounced || scopeFilter ? "换个关键词或范围试试。" : "在这里直接记下值得跨会话复用的信息，也可以交给成员写入。"}</span>
                {(debounced || scopeFilter) && <button type="button" className="btn btn-sm"
                  onClick={() => { setQuery(""); setScopeFilter(""); }}>清空筛选</button>}
              </State>)
            : (
              <div className="mem-list">
                {visibleItems.map((item) => {
                  const project = item.projectId ? projectMap.get(item.projectId) : undefined;
                  const agent = item.agentId ? agentMap.get(item.agentId) : undefined;
                  return (
                    <article key={item.id} className="mem-item">
                      <div className="mem-item-head">
                        <div className="mem-tags">
                          <span className={`mem-tag is-${item.scope}`}>{memoryScopeLabel(item.scope)}</span>
                          <span className="mem-tag">{memoryKindLabel(item.kind)}</span>
                          {project && <span className="mem-owner"><Folder size={11}/><span>{project.name}</span></span>}
                          {agent && <span className="mem-owner">
                            <AgentAvatar agent={agent} size={AVATAR_SIZE.chip} /><span>{agentName(agent)}</span></span>}
                        </div>
                        <time className="mem-time" dateTime={item.updatedAt} title={item.updatedAt}>
                          {formatMemoryDateTime(item.updatedAt)}</time>
                      </div>
                      {editingItem?.id === item.id ? (
                        <ItemForm item={item} agents={agents} projects={projects}
                          onSubmit={(body) => handleUpdate(item, body)}
                          onCancel={() => setEditingItem(null)} />)
                      : confirmDeleteId === item.id ? (
                        <div className="mem-confirm" role="alert">
                          <span>遗忘后不可恢复，确认删除这条记忆？</span>
                          <div className="mem-form-actions">
                            <button type="button" className="btn btn-sm" autoFocus
                              disabled={busyId === item.id} onClick={() => setConfirmDeleteId(null)}>取消</button>
                            <button type="button" className="btn btn-sm danger" disabled={busyId === item.id}
                              onClick={() => void handleDelete(item)}>
                              {busyId === item.id ? "遗忘中…" : "确认遗忘"}</button></div>
                        </div>)
                      : (
                        <>
                          <p className="mem-item-text">{item.text}</p>
                          <div className="mem-item-actions">
                            <button type="button" className="btn btn-sm ghost"
                              onClick={() => { setEditingItem(item); setConfirmDeleteId(null); }}>
                              <Pencil size={12} /><span>编辑</span></button>
                            <button type="button" className="btn btn-sm ghost danger-ghost"
                              onClick={() => { setConfirmDeleteId(item.id); setEditingItem(null); }}>
                              <Trash2 size={12} /><span>遗忘</span></button></div>
                        </>)}
                    </article>
                  );
                })}
              </div>)}
          </div>
        )}
        {view === "dreams" && (
          <div id="mem-panel-dreams" role="tabpanel" aria-labelledby="mem-tab-dreams" className="mem-panel">
            {dreamsLoading && dreams.length === 0 ? (
              <State><RefreshCw size={17} className="is-spinning"/><span>正在读取做梦日志…</span></State>)
            : dreamsErr && dreams.length === 0 ? (
              <State error><AlertTriangle size={18} /><span>{dreamsErr}</span><button type="button"
                className="btn btn-sm" onClick={() => void loadDreams()}>重试</button></State>)
            : dreams.length === 0 && !readyAgent ? (
              readyAgents.length === 0 && onOpenMemberSettings ? (
                <State><Sparkles size={20}/><strong>还没有可用团队成员</strong>
                  <span>先在 设置 → 团队成员 添加并准备好一只猫猫，就能整理长期记忆。</span>
                  <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
                    <SlidersHorizontal size={13} /><span>前往 设置 → 团队成员</span></button></State>
              ) : (
                <State><Sparkles size={20}/><strong>还没有做梦日志</strong>
                  <span>先选择一只可用的猫猫负责整理记忆</span>
                  <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
                    <SlidersHorizontal size={13} /><span>打开设置选择猫猫</span></button></State>))
            : dreams.length === 0 ? (
              <State><Sparkles size={20}/><strong>还没有做梦日志</strong><span>点击「立即整理」手动归并记忆，或在设置中开启按周期自动整理。</span></State>
            ) : (
              <div className="mem-list">
                {dreams.map((run) => (
                  <article key={run.id} className="mem-item">
                    <div className="mem-item-head">
                      <div className="mem-tags">
                        <span className="mem-tag"><Sparkles size={11}/>整理运行</span>
                        {run.rolledBack && <span className="mem-tag is-muted">已回滚</span>}</div>
                      <time className="mem-time" dateTime={run.createdAt} title={run.createdAt}>
                        {formatMemoryDateTime(run.createdAt)}</time></div>
                    <p className="mem-item-text" aria-label="变更摘要">{run.summary || "本次整理未记录变更摘要"}</p>
                    {!run.rolledBack && (<div className="mem-item-actions">
                        <button type="button" className="btn btn-sm ghost danger-ghost"
                          disabled={busyId === run.id} onClick={() => void handleRollback(run)}>
                          <RotateCcw size={12} /><span>{busyId === run.id ? "回滚中…" : "回滚"}</span></button></div>)}
                  </article>
                ))}
              </div>)}
          </div>
        )}
      </div>
      <MemorySettingsDrawer open={settingsOpen} status={status} statusLoading={!status && !statusErr}
        statusErr={statusErr} agents={agents}
        onClose={() => setSettingsOpen(false)}
        onStatusChange={(next) => { setStatus(next); setStatusErr(null); }}
        onRetryStatus={() => void loadStatus()}
        onOpenMembersSettings={() => onOpenMemberSettings?.()} />
    </div>
  );
}
