import { useI18n } from "../lib/i18n";
import { SelectField } from "./SelectField";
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
  memorySummary, readyMemoryAgents, withEditingMemoryItem,
} from "./memoryViewUtils";
import "./MemoryView.css";
interface MemoryViewProps {
  memorySettingsTick?: number; onMemorySettingsConsumed?: () => void;
  agents: Agent[]; projects: Project[]; scopeTabs: ReactNode;
  onOpenMemberSettings?: () => void;
}

function State(props: { error?: boolean; children: ReactNode }) {
  return <div className={`mem-state${props.error ? " is-error" : ""}`} role="status">{props.children}</div>;
}

interface ItemFormProps {
  onOpenMemberSettings?: () => void;
  item?: MemoryItem; agents: Agent[]; projects: Project[];
  onSubmit: (body: MemoryCreateRequest) => Promise<void>; onCancel: () => void;
}

function ItemForm({ onOpenMemberSettings, item, agents, projects, onSubmit, onCancel }: ItemFormProps) {
  const { L } = useI18n();
  const editing = Boolean(item);
  const [text, setText] = useState(item?.text ?? "");
  const [kind, setKind] = useState<MemoryKind>(isMemoryKind(item?.kind) ? item.kind : "fact");
  const [scope, setScope] = useState<MemoryScope>(
    item?.scope === "project" || item?.scope === "agent" ? item.scope : "global");
  const [projectId, setProjectId] = useState(item?.projectId ?? "");
  const [agentId, setAgentId] = useState(item?.agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const missingMembers = !editing && scope === "agent" && !agents.length;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (missingMembers) return;
    const value = text.trim();
    if (!value) return setErr(L("记忆内容不能为空", "Enter a memory"));
    if (!editing && scope === "project" && !projectId) return setErr(L("请选择项目", "Choose a project"));
    if (!editing && scope === "agent" && !agentId) return setErr(L("请选择成员", "Choose a member"));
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
        autoFocus={editing} placeholder={L("写下值得长期记住的内容…", "Write something worth remembering…")} aria-label={L("记忆内容", "Memory content")}
        onChange={(e) => { setText(e.target.value); setErr(null); }}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onCancel(); } }} />
      <div className="mem-form-grid">
        <SelectField variant="field" fullWidth disabled={busy} ariaLabel={L("记忆类型", "Memory type")}
            value={kind} onChange={setKind} options={MEMORY_KINDS} />
        {!editing && <SelectField variant="field" fullWidth disabled={busy} ariaLabel={L("记忆范围", "Memory scope")}
            value={scope} onChange={setScope} options={MEMORY_SCOPES} />}
        {!editing && scope === "project" && (
          <SelectField variant="field" fullWidth disabled={busy} ariaLabel={L("选择项目", "Choose a project")}
            value={projectId} onChange={setProjectId} options={[{ value: "", label: L("选择项目…", "Choose a project…") }, ...projects.map((p) => ({ value: p.path, label: p.name }))]} />)}
      </div>
      {!editing && scope === "agent" && (
        <div className="mem-avatar-pick" role="group" aria-label={L("选择成员", "Choose a member")}>
          {missingMembers ? <>
            <span className="mem-note">{L("暂无成员可选", "No members available")}</span>
            <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
              {L("前往设置 → 团队成员", "Open Settings → Team members")}
            </button>
          </> : agents.map((agent) => (
            <button key={agent.id} type="button" disabled={busy} title={agentName(agent)}
              className={`mem-avatar-btn${agentId === agent.id ? " is-selected" : ""}`}
              aria-label={agentName(agent)} aria-pressed={agentId === agent.id}
              onClick={() => setAgentId(agent.id)}><AgentAvatar agent={agent} size={AVATAR_SIZE.control} /></button>
          ))}
        </div>
      )}
      {err && <div className="mem-note is-err" role="alert">{err}</div>}
      <div className="mem-form-actions">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>{L("取消", "Cancel")}</button>
        <button type="submit" className="btn btn-sm primary" disabled={busy || missingMembers}>
          {busy ? L("保存中…", "Saving…") : editing ? L("保存修改", "Save changes") : L("保存记忆", "Save memory")}</button>
      </div>
    </form>
  );
}
export function MemoryView({ memorySettingsTick = 0, onMemorySettingsConsumed, agents, projects, scopeTabs, onOpenMemberSettings }: MemoryViewProps) {
  const { L } = useI18n();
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
  const consumed = useRef(0);
  useEffect(() => {
    if (memorySettingsTick && consumed.current !== memorySettingsTick) {
      setSettingsOpen(true);
      onMemorySettingsConsumed?.();
    }
    consumed.current = memorySettingsTick;
  }, [memorySettingsTick, onMemorySettingsConsumed]);
  const config = status?.config;
  const summary = memorySummary(config, agents);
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
    setNotice({ kind: "ok", text: L("已新建记忆", "Memory created") });
  };
  const handleUpdate = async (item: MemoryItem, body: MemoryCreateRequest) => {
    await api.updateMemoryItem(item.id, { text: body.text, kind: body.kind });
    setItems((prev) => prev.map((entry) => (
      entry.id === item.id ? { ...entry, text: body.text, kind: body.kind } : entry)));
    setEditingItem(null); setNotice({ kind: "ok", text: L("已保存记忆修改", "Memory updated") });
    if (!items.some((entry) => entry.id === item.id)) void loadItems(debounced, scopeFilter);
  };
  const handleDelete = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      await api.deleteMemoryItem(item.id);
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      setConfirmDeleteId(null); setNotice({ kind: "ok", text: L("已遗忘该条记忆", "Memory forgotten") });
    } catch (e) { setNotice({ kind: "err", text: L("遗忘失败：", "Could not forget memory: ") + errorText(e) }); }
    finally { setBusyId(""); }
  };
  const handleDream = async () => {
    if (!readyAgent) {
      if (readyAgents.length > 0) setSettingsOpen(true);
      else onOpenMemberSettings?.();
      return;
    }
    setRunningDream(true);
    try { await api.runMemoryDream(); await reload(); setNotice({ kind: "ok", text: L("已整理记忆", "Memories organized") }); }
    catch (e) { setNotice({ kind: "err", text: L("整理失败：", "Could not organize memories: ") + errorText(e) }); }
    finally { setRunningDream(false); }
  };
  const handleRollback = async (run: MemoryDreamRun) => {
    setBusyId(run.id);
    try { await api.rollbackMemoryDream(run.id); await reload(); setNotice({ kind: "ok", text: L("已回滚该次整理", "Run rolled back") }); }
    catch (e) { setNotice({ kind: "err", text: L("回滚失败：", "Rollback failed: ") + errorText(e) }); }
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
  const staleError = view === "items"
    ? itemsErr
    : dreams.length > 0 && dreamsErr;
  return (
    <div className="data-island mem-island" id="data-panel-memory" role="tabpanel" aria-labelledby="data-tab-memory">
        <div className="data-topbar">
          <div className="data-topbar-left">{scopeTabs}</div>
          <div className="data-topbar-right">
          <span className="data-live-pill" title={config?.enabled && boundAgentUnavailable
            ? L("原负责整理的猫猫已不可用，当前仅本机手动管理记忆", "The selected cat is unavailable. Only manual local management is available.")
            : L("主猫「日常」的固定主题默认注入上下文。长尾记忆平时不占上下文，可通过 MCP 或 CLI 按需检索。", "Main Cat’s fixed Daily topics are included in context by default. Long-tail memories use context only when retrieved via MCP or CLI.")}>
            <span className={`data-live-dot ${statusErr || staleError || summary.state === "unavailable" ? "is-warn" : summary.state !== "on" ? "is-idle" : ""}`} />
            {!statusErr && summary.agent && <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />}
            <span>{statusErr ? L("记忆状态异常", "Status unavailable") : summary.label}</span>
          </span>
          <button type="button" className={`icon-btn data-refresh-btn${refreshing ? " is-spinning" : ""}`}
            title={L("立即刷新", "Refresh")} aria-label={L("立即刷新", "Refresh")} onClick={() => void handleRefresh()}>
            <RefreshCw size={14} />
          </button>
          <button type="button" className="btn btn-sm subtle" aria-expanded={settingsOpen}
            aria-controls="memory-settings-drawer" onClick={() => setSettingsOpen(true)}>
            <SlidersHorizontal size={13} /><span>{L("设置", "Settings")}</span></button></div>
      </div>
      <div className="data-topbar mem-toolbar">
        <div className="data-mode-seg" role="tablist" aria-label={L("长尾记忆内容", "Long-tail memory content")} onKeyDown={onTabKeyDown}>
          {(["items", "dreams"] as const).map((tab) => (
            <button key={tab} id={`mem-tab-${tab}`} type="button" role="tab" aria-selected={view === tab}
              aria-controls={`mem-panel-${tab}`} tabIndex={view === tab ? 0 : -1}
              className={view === tab ? "is-active" : ""} onClick={() => selectView(tab)}>
              {tab === "items" ? L("记忆条目", "Memories") : L("做梦日志", "Dream log")}</button>))}
        </div>
        {view === "items" ? (
          <div className="mem-toolbar-right">
            <div className="data-search-box mem-search">
              <Search size={13} />
              <input value={query} onChange={(e) => setQuery(e.target.value)}
                placeholder={L("搜索记忆…", "Search memories…")} aria-label={L("搜索长尾记忆", "Search long-tail memories")} />
              {query && <button type="button" className="data-search-clear" aria-label={L("清空搜索", "Clear search")}
                onClick={() => setQuery("")}><X size={11} /></button>}
            </div>
            <SelectField variant="filter" defaultValue="" ariaLabel={L("按范围筛选", "Filter by scope")}
            value={scopeFilter} onChange={setScopeFilter} options={[{ value: "", label: L("全部范围", "All scopes") }, ...MEMORY_SCOPES]} />
            <button type="button" className="btn btn-sm primary" aria-expanded={creating}
              onClick={() => setCreating((v) => !v)}>
              <Plus size={13} /><span>{L("新建", "New")}</span></button></div>
        ) : (
          <div className="mem-toolbar-right">
            <button type="button" className="btn btn-sm primary" disabled={runningDream}
              title={readyAgent ? undefined : readyAgents.length === 0
                ? L("还没有可用团队成员，请先前往 设置 → 团队成员", "No team member is ready. Open Settings → Team members.")
                : L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}
              onClick={() => void handleDream()}>
              <Sparkles size={13} /><span>{runningDream ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}</span></button></div>)}
      </div>
      <div className="mem-body thin-scroll">
        {notice && (
          <div className={`mem-banner ${notice.kind === "ok" ? "is-ok" : "is-err"}`}
            role={notice.kind === "err" ? "alert" : "status"}>
            <span>{notice.text}</span>
            <button type="button" className="btn btn-sm ghost" aria-label={L("关闭提示", "Dismiss")}
              onClick={() => setNotice(null)}><X size={12} /></button></div>)}
        {statusErr && <div className="mem-banner is-err" role="alert">
          <AlertTriangle size={15} /><span>{statusErr}</span>
          <button className="btn btn-sm" onClick={() => void loadStatus()}>{L("重试", "Retry")}</button>
        </div>}
        {!statusErr && summary.state === "unavailable" && <div className="mem-banner mem-warn" role="alert">
          <AlertTriangle size={15} /><span>{summary.label}</span>
          <button className="btn btn-sm" onClick={readyAgents.length ? () => setSettingsOpen(true) : onOpenMemberSettings}>
            {readyAgents.length ? L("重新选择", "Choose again") : L("添加成员", "Add member")}</button>
        </div>}
        {staleError && (
          <div className="mem-banner is-err" role="alert">
            <AlertTriangle size={15} /><span>{staleError}</span>
            <button type="button" className="btn btn-sm" disabled={view === "items" ? itemsLoading : dreamsLoading}
              onClick={() => void (view === "items" ? loadItems(debounced, scopeFilter) : loadDreams())}>
              {L("重试", "Retry")}
            </button>
          </div>)}
        {view === "items" && (
          <div id="mem-panel-items" role="tabpanel" aria-labelledby="mem-tab-items" className="mem-panel">
            {creating && (
              <ItemForm onOpenMemberSettings={onOpenMemberSettings} agents={agents} projects={projects} onSubmit={handleCreate}
                onCancel={() => setCreating(false)} />)}
            {itemsLoading && visibleItems.length === 0 ? (
              <State><RefreshCw size={17} className="is-spinning"/><span>{L("正在读取长尾记忆…", "Loading memories…")}</span></State>)
            : visibleItems.length === 0 && (itemsErr || statusErr) ? null
            : visibleItems.length === 0 && !status ? <State>{summary.label}</State>
            : visibleItems.length === 0 ? (
              creating ? null : <State>
                <Brain size={20} />
                <strong>{debounced || scopeFilter ? L("没有匹配的记忆", "No matching memories") : L("还没有长尾记忆", "No long-tail memories yet")}</strong>
                {debounced || scopeFilter ? <span>{L("换个关键词或范围试试。", "Try a different keyword or scope.")}</span> : <>
                  {summary.agent ? <span className="mem-inline"><AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />
                    {L(`${agentName(summary.agent)} 会从后续符合条件的对话中提炼记忆。`, `${agentName(summary.agent)} will summarize eligible future conversations.`)}</span>
                    : summary.state !== "unavailable" && <span>{readyAgents.length
                      ? L("自动摘要尚未开启。你可以手动新建记忆，也可以让猫猫从后续对话中提炼。", "Auto summary is off. Add memories manually or summarize future conversations.")
                      : L("添加可用成员后，才能自动提炼对话。", "Add an available member to summarize conversations.")}</span>}
                  <div className="mem-inline">
                    {summary.state === "off" && <button className="btn btn-sm primary" onClick={readyAgents.length ? () => setSettingsOpen(true) : onOpenMemberSettings}>
                      {readyAgents.length ? L("设置自动摘要", "Set up auto summary") : L("添加成员", "Add member")}</button>}
                    <button className="btn btn-sm" onClick={() => setCreating(true)}>{L("新建记忆", "New memory")}</button>
                  </div>
                </>}
                {(debounced || scopeFilter) && <button type="button" className="btn btn-sm"
                  onClick={() => { setQuery(""); setScopeFilter(""); }}>{L("清空筛选", "Clear filters")}</button>}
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
                          <span>{L("遗忘后不可恢复，确认删除这条记忆？", "Forget this memory permanently?")}</span>
                          <div className="mem-form-actions">
                            <button type="button" className="btn btn-sm" autoFocus
                              disabled={busyId === item.id} onClick={() => setConfirmDeleteId(null)}>{L("取消", "Cancel")}</button>
                            <button type="button" className="btn btn-sm danger" disabled={busyId === item.id}
                              onClick={() => void handleDelete(item)}>
                              {busyId === item.id ? L("遗忘中…", "Forgetting…") : L("确认遗忘", "Confirm")}</button></div>
                        </div>)
                      : (
                        <>
                          <p className="mem-item-text">{item.text}</p>
                          <div className="mem-item-actions">
                            <button type="button" className="btn btn-sm ghost"
                              onClick={() => { setEditingItem(item); setConfirmDeleteId(null); }}>
                              <Pencil size={12} /><span>{L("编辑", "Edit")}</span></button>
                            <button type="button" className="btn btn-sm ghost danger-ghost"
                              onClick={() => { setConfirmDeleteId(item.id); setEditingItem(null); }}>
                              <Trash2 size={12} /><span>{L("遗忘", "Forget")}</span></button></div>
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
              <State><RefreshCw size={17} className="is-spinning"/><span>{L("正在读取做梦日志…", "Loading dream log…")}</span></State>)
            : dreamsErr && dreams.length === 0 ? (
              <State error><AlertTriangle size={18} /><span>{dreamsErr}</span><button type="button"
                className="btn btn-sm" onClick={() => void loadDreams()}>{L("重试", "Retry")}</button></State>)
            : dreams.length === 0 && !readyAgent ? (
              readyAgents.length === 0 && onOpenMemberSettings ? (
                <State><Sparkles size={20}/><strong>{L("还没有可用团队成员", "No team member is ready")}</strong>
                  <span>{L("先在 设置 → 团队成员 添加并准备好一只猫猫，就能整理长尾记忆。", "Add a cat in Settings → Team members and make sure it is ready to organize memories.")}</span>
                  <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
                    <SlidersHorizontal size={13} /><span>{L("前往 设置 → 团队成员", "Open Settings → Team members")}</span></button></State>
              ) : (
                <State><Sparkles size={20}/><strong>{L("还没有做梦日志", "No dream runs yet")}</strong>
                  <span>{L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}</span>
                  <button type="button" className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
                    <SlidersHorizontal size={13} /><span>{L("打开设置选择猫猫", "Choose a cat in settings")}</span></button></State>))
            : dreams.length === 0 ? (
              <State><Sparkles size={20}/><strong>{L("还没有做梦日志", "No dream runs yet")}</strong><span>{L("点击「立即整理」手动归并记忆，或在设置中开启按周期自动整理。", "Select Organize now to merge memories manually, or enable automatic runs in settings.")}</span></State>
            ) : (
              <div className="mem-list">
                {dreams.map((run) => (
                  <article key={run.id} className="mem-item">
                    <div className="mem-item-head">
                      <div className="mem-tags">
                        <span className="mem-tag"><Sparkles size={11}/>{L("整理运行", "Dream run")}</span>
                        {run.rolledBack && <span className="mem-tag is-muted">{L("已回滚", "Rolled back")}</span>}</div>
                      <time className="mem-time" dateTime={run.createdAt} title={run.createdAt}>
                        {formatMemoryDateTime(run.createdAt)}</time></div>
                    <p className="mem-item-text" aria-label={L("变更摘要", "Change summary")}>{run.summary || L("本次整理未记录变更摘要", "No change summary recorded")}</p>
                    {!run.rolledBack && (<div className="mem-item-actions">
                        <button type="button" className="btn btn-sm ghost danger-ghost"
                          disabled={busyId === run.id} onClick={() => void handleRollback(run)}>
                          <RotateCcw size={12} /><span>{busyId === run.id ? L("回滚中…", "Rolling back…") : L("回滚", "Roll back")}</span></button></div>)}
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
