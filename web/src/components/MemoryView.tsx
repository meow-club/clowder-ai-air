import {
  AlertTriangle,
  Brain,
  Folder,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  api,
  type Agent,
  type MemoryDreamRun,
  type MemoryItem,
  type MemoryKind,
  type MemoryStatus,
  type Project,
} from "../lib/api";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { MemorySettingsDrawer } from "./MemorySettingsDrawer";
import {
  findMemoryProject,
  formatMemoryDateTime,
  isMemoryKind,
  MEMORY_KINDS,
  memoryKindLabel,
  memoryScopeLabel,
} from "./memoryViewUtils";
import "./MemoryView.css";

interface MemoryViewProps {
  agents: Agent[];
  projects: Project[];
  scopeTabs: ReactNode;
}

function agentName(agent: Agent): string {
  return agent.displayName || agent.name || agent.id;
}

export function MemoryView({ agents, projects, scopeTabs }: MemoryViewProps) {
  const cachedStatus = getCached<MemoryStatus>(VIEW_CACHE_KEYS.memoryStatus) ?? null;
  const [status, setStatus] = useState<MemoryStatus | null>(cachedStatus);
  const [statusLoading, setStatusLoading] = useState(!cachedStatus);
  const [statusErr, setStatusErr] = useState<string | null>(null);

  const [items, setItems] = useState<MemoryItem[]>([]);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [itemsErr, setItemsErr] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [view, setView] = useState<"items" | "dreams">("items");

  const [dreams, setDreams] = useState<MemoryDreamRun[]>([]);
  const [dreamsLoading, setDreamsLoading] = useState(false);
  const [dreamsErr, setDreamsErr] = useState<string | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [refreshSpinning, setRefreshSpinning] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editKind, setEditKind] = useState<MemoryKind>("fact");
  const [editSaving, setEditSaving] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(null);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);

  const statusReqSeq = useRef(0);
  const itemsReqSeq = useRef(0);
  const dreamsReqSeq = useRef(0);

  const agentMap = useMemo(() => new Map(agents.map((agent) => [agent.id, agent])), [agents]);

  const loadStatus = useCallback(
    async (opts?: { force?: boolean; showLoading?: boolean }) => {
      const seq = ++statusReqSeq.current;
      if (opts?.showLoading) setStatusLoading(true);
      try {
        const next = await fetchCached(
          VIEW_CACHE_KEYS.memoryStatus,
          () => api.getMemoryStatus(),
          { force: opts?.force },
        );
        if (seq !== statusReqSeq.current) return;
        setStatus(next);
        setStatusErr(null);
        setCached(VIEW_CACHE_KEYS.memoryStatus, next);
      } catch (e) {
        if (seq !== statusReqSeq.current) return;
        setStatusErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === statusReqSeq.current) setStatusLoading(false);
      }
    },
    [],
  );

  const loadItems = useCallback(
    async (query: string, opts?: { showLoading?: boolean; quiet?: boolean }) => {
      const seq = ++itemsReqSeq.current;
      if (opts?.showLoading) setItemsLoading(true);
      try {
        const res = await api.listMemoryItems(query);
        if (seq !== itemsReqSeq.current) return;
        setItems(Array.isArray(res.items) ? res.items : []);
        setItemsErr(null);
      } catch (e) {
        if (seq !== itemsReqSeq.current) return;
        if (!opts?.quiet) setItemsErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === itemsReqSeq.current && opts?.showLoading) setItemsLoading(false);
      }
    },
    [],
  );

  const loadDreams = useCallback(async (opts?: { showLoading?: boolean }) => {
    const seq = ++dreamsReqSeq.current;
    if (opts?.showLoading) setDreamsLoading(true);
    try {
      const res = await api.listMemoryDreams();
      if (seq !== dreamsReqSeq.current) return;
      setDreams(Array.isArray(res.runs) ? res.runs : []);
      setDreamsErr(null);
    } catch (e) {
      if (seq !== dreamsReqSeq.current) return;
      setDreamsErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === dreamsReqSeq.current) setDreamsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus({ showLoading: !getCached(VIEW_CACHE_KEYS.memoryStatus) });
  }, [loadStatus]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    void loadItems(debouncedQuery, { showLoading: true });
  }, [debouncedQuery, loadItems]);

  useEffect(() => {
    if (view !== "dreams") return;
    void loadDreams({ showLoading: true });
  }, [view, loadDreams]);

  const refreshStatusFromServer = useCallback(async () => {
    const next = await api.getMemoryStatus();
    setStatus(next);
    setStatusErr(null);
    setCached(VIEW_CACHE_KEYS.memoryStatus, next);
    return next;
  }, []);

  const handleStatusChange = useCallback((next: MemoryStatus) => {
    setStatus(next);
    setStatusErr(null);
    setCached(VIEW_CACHE_KEYS.memoryStatus, next);
  }, []);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const handleRefresh = async () => {
    setRefreshSpinning(true);
    try {
      await Promise.all([
        loadStatus({ force: true }),
        loadItems(debouncedQuery, { showLoading: false }),
        view === "dreams" ? loadDreams({ showLoading: false }) : Promise.resolve(),
      ]);
    } finally {
      setRefreshSpinning(false);
    }
  };

  const startEdit = (item: MemoryItem) => {
    setEditingId(item.id);
    setEditText(item.text);
    setEditKind(isMemoryKind(item.kind) ? item.kind : "fact");
    setEditErr(null);
    setConfirmDeleteId(null);
    setNotice(null);
  };

  const cancelEdit = () => {
    if (editSaving) return;
    setEditingId(null);
    setEditText("");
    setEditErr(null);
  };

  const handleSaveEdit = async (item: MemoryItem) => {
    const text = editText.trim();
    if (!text) {
      setEditErr("记忆内容不能为空");
      return;
    }
    if (!isMemoryKind(editKind)) {
      setEditErr("请选择有效的记忆类型");
      return;
    }
    setEditSaving(true);
    setEditErr(null);
    try {
      await api.updateMemoryItem(item.id, { text, kind: editKind });
      setItems((prev) =>
        prev.map((entry) => (entry.id === item.id ? { ...entry, text, kind: editKind } : entry)),
      );
      setEditingId(null);
      setEditText("");
      setNotice({ kind: "ok", text: "已保存记忆修改" });
      void loadItems(debouncedQuery, { showLoading: false, quiet: true });
    } catch (e) {
      setEditErr(e instanceof Error ? e.message : String(e));
    } finally {
      setEditSaving(false);
    }
  };

  const handleDelete = async (item: MemoryItem) => {
    setDeletingId(item.id);
    setNotice(null);
    try {
      await api.deleteMemoryItem(item.id);
      setItems((prev) => prev.filter((entry) => entry.id !== item.id));
      setConfirmDeleteId(null);
      if (editingId === item.id) setEditingId(null);
      setNotice({ kind: "ok", text: "已遗忘该条记忆" });
    } catch (e) {
      setNotice({ kind: "err", text: `遗忘失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setDeletingId(null);
    }
  };

  const handleRollback = async (run: MemoryDreamRun) => {
    setRollingBackId(run.id);
    setNotice(null);
    try {
      await api.rollbackMemoryDream(run.id);
      setConfirmRollbackId(null);
      setNotice({ kind: "ok", text: "已回滚该次做梦运行" });
      await loadDreams({ showLoading: false });
      void loadItems(debouncedQuery, { showLoading: false, quiet: true });
    } catch (e) {
      setNotice({ kind: "err", text: `回滚失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setRollingBackId(null);
    }
  };

  const handleViewTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = view === "items" ? "dreams" : "items";
    setView(next);
    window.setTimeout(() => document.getElementById(`mem-tab-${next}`)?.focus(), 0);
  };

  return (
    <div
      className="mem-island"
      id="data-panel-memory"
      role="tabpanel"
      aria-labelledby="data-tab-memory"
    >
      <div className="data-topbar mem-topbar">
        <div className="data-topbar-left mem-topbar-left">{scopeTabs}</div>
        <div className="data-topbar-right mem-topbar-right">
          {status && (
            <span
              className={`mem-status-pill${status.installed ? " is-on" : ""}`}
              title={
                status.installed
                  ? "clowder-memory 已接入资源库并同步给所有 CLI"
                  : "尚未安装 clowder-memory MCP"
              }
            >
              <span className="mem-status-dot" />
              <span>{status.installed ? "MCP 已接入" : "MCP 未接入"}</span>
            </span>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="刷新长期记忆"
            title="刷新长期记忆"
            disabled={refreshSpinning}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={14} className={refreshSpinning ? "is-spinning" : undefined} />
          </button>
          <button
            type="button"
            className="mem-settings-btn"
            aria-expanded={settingsOpen}
            aria-controls="memory-settings-drawer"
            onClick={() => setSettingsOpen(true)}
          >
            <SlidersHorizontal size={13} />
            <span>设置</span>
          </button>
        </div>
      </div>

      <div className="mem-toolbar">
        <div
          className="data-mode-seg mem-view-seg"
          role="tablist"
          aria-label="长期记忆内容"
          onKeyDown={handleViewTabKeyDown}
        >
          <button
            id="mem-tab-items"
            type="button"
            role="tab"
            aria-selected={view === "items"}
            aria-controls="mem-panel-items"
            tabIndex={view === "items" ? 0 : -1}
            className={view === "items" ? "is-active" : ""}
            onClick={() => setView("items")}
          >
            记忆条目
          </button>
          <button
            id="mem-tab-dreams"
            type="button"
            role="tab"
            aria-selected={view === "dreams"}
            aria-controls="mem-panel-dreams"
            tabIndex={view === "dreams" ? 0 : -1}
            className={view === "dreams" ? "is-active" : ""}
            onClick={() => setView("dreams")}
          >
            做梦日志
          </button>
        </div>

        {view === "items" ? (
          <div className="mem-toolbar-right">
            <span className="mem-count">
              {itemsLoading && items.length === 0 ? "读取中…" : `${items.length} 条`}
            </span>
            <div className="data-search-box mem-search">
              <Search size={13} />
              <input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="搜索全部范围的记忆…"
                aria-label="搜索长期记忆"
              />
              {searchInput && (
                <button
                  type="button"
                  className="data-search-clear"
                  title="清空搜索"
                  aria-label="清空搜索"
                  onClick={() => setSearchInput("")}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="mem-toolbar-right">
            <span className="mem-count">
              {dreamsLoading && dreams.length === 0 ? "读取中…" : `${dreams.length} 次运行`}
            </span>
          </div>
        )}
      </div>

      <div className="mem-body thin-scroll">
        {notice && (
          <div
            className={`mem-banner ${notice.kind === "ok" ? "is-ok" : "is-err"}`}
            role={notice.kind === "err" ? "alert" : "status"}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              className="mem-banner-x"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {statusErr && (
          <div className="mem-banner is-err" role="alert">
            <span>读取记忆状态失败：{statusErr}</span>
            <button
              type="button"
              className="mem-btn is-ghost"
              onClick={() => void loadStatus({ showLoading: true, force: true })}
            >
              重试
            </button>
          </div>
        )}

        {view === "items" && (
          <div
            id="mem-panel-items"
            role="tabpanel"
            aria-labelledby="mem-tab-items"
            className="mem-panel"
          >
            {itemsErr && items.length > 0 && (
              <div className="mem-banner is-err" role="alert">
                <span>刷新记忆失败：{itemsErr}</span>
                <button
                  type="button"
                  className="mem-btn is-ghost"
                  onClick={() => void loadItems(debouncedQuery, { showLoading: true })}
                >
                  重试
                </button>
              </div>
            )}

            {itemsLoading && items.length === 0 ? (
              <div className="mem-state" role="status">
                <RefreshCw size={18} className="is-spinning" />
                <span>正在读取长期记忆…</span>
              </div>
            ) : itemsErr && items.length === 0 ? (
              <div className="mem-state is-error">
                <div className="mem-state-ico">
                  <AlertTriangle size={19} />
                </div>
                <div className="mem-state-title">读取记忆失败</div>
                <div className="mem-state-desc">{itemsErr}</div>
                <div className="mem-state-actions">
                  <button
                    type="button"
                    className="mem-btn"
                    onClick={() => void loadItems(debouncedQuery, { showLoading: true })}
                  >
                    重试
                  </button>
                </div>
              </div>
            ) : items.length === 0 ? (
              <div className="mem-state">
                <div className="mem-state-ico">
                  <Brain size={20} />
                </div>
                <div className="mem-state-title">
                  {debouncedQuery ? `没有匹配「${debouncedQuery}」的记忆` : "还没有长期记忆"}
                </div>
                <div className="mem-state-desc">
                  {debouncedQuery
                    ? "试试更短的关键词，或清空搜索查看全部范围的记忆。"
                    : status && !status.installed
                      ? "尚未接入 Clowder Memory MCP。可先在资源库 → MCP → 猫咖内置 MCP 添加，或打开设置复制外部 CLI 配置。"
                      : "成员通过 Clowder Memory MCP 写入后，会按全局、项目与成员范围汇总到这里。"}
                </div>
                <div className="mem-state-actions">
                  {debouncedQuery ? (
                    <button
                      type="button"
                      className="mem-btn"
                      onClick={() => setSearchInput("")}
                    >
                      清空搜索
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mem-btn"
                      onClick={() => setSettingsOpen(true)}
                    >
                      <SlidersHorizontal size={12} />
                      <span>打开设置</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {itemsLoading && (
                  <div className="mem-loading-line" role="status">
                    <RefreshCw size={12} className="is-spinning" />
                    正在更新…
                  </div>
                )}
                <div className="mem-list">
                  {items.map((item) => {
                    const agent = item.agentId ? agentMap.get(item.agentId) : undefined;
                    const project = item.projectId
                      ? findMemoryProject(projects, item.projectId)
                      : undefined;
                    const isEditing = editingId === item.id;
                    const isConfirmDelete = confirmDeleteId === item.id;
                    const scopeClass =
                      item.scope === "global"
                        ? "mem-scope-global"
                        : item.scope === "project"
                          ? "mem-scope-project"
                          : "mem-scope-agent";
                    return (
                      <article key={item.id} className="mem-item">
                        <div className="mem-item-top">
                          <div className="mem-item-tags">
                            <span className={`mem-tag ${scopeClass}`}>
                              {memoryScopeLabel(item.scope)}
                            </span>
                            <span className="mem-tag mem-kind">
                              {memoryKindLabel(item.kind)}
                            </span>
                            {item.agentId && (
                              <span className="mem-owner" title={`成员 ID：${item.agentId}`}>
                                {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.chip} />}
                                <span>{agent ? agentName(agent) : item.agentId}</span>
                              </span>
                            )}
                            {item.projectId && (
                              <span
                                className="mem-owner"
                                title={project ? `项目路径：${project.path}` : `项目：${item.projectId}`}
                              >
                                <Folder size={11} />
                                <span>{project?.name || item.projectId}</span>
                              </span>
                            )}
                          </div>
                          <div className="mem-item-meta">
                            <time dateTime={item.updatedAt} title={item.updatedAt}>
                              {formatMemoryDateTime(item.updatedAt)}
                            </time>
                          </div>
                        </div>

                        {isEditing ? (
                          <div className="mem-edit">
                            <label
                              className="mem-edit-label"
                              htmlFor={`mem-edit-kind-${item.id}`}
                            >
                              记忆类型
                            </label>
                            <select
                              id={`mem-edit-kind-${item.id}`}
                              className="mem-input mem-edit-kind"
                              value={editKind}
                              disabled={editSaving}
                              onChange={(e) =>
                                setEditKind(isMemoryKind(e.target.value) ? e.target.value : "fact")
                              }
                            >
                              {MEMORY_KINDS.map((kind) => (
                                <option key={kind.value} value={kind.value}>
                                  {kind.label}（{kind.value}）
                                </option>
                              ))}
                            </select>
                            <label
                              className="mem-edit-label"
                              htmlFor={`mem-edit-text-${item.id}`}
                            >
                              记忆内容
                            </label>
                            <textarea
                              id={`mem-edit-text-${item.id}`}
                              className="mem-textarea"
                              rows={4}
                              value={editText}
                              disabled={editSaving}
                              autoFocus
                              onChange={(e) => {
                                setEditText(e.target.value);
                                setEditErr(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  e.preventDefault();
                                  cancelEdit();
                                } else if (
                                  e.key === "Enter" &&
                                  (e.ctrlKey || e.metaKey) &&
                                  !editSaving
                                ) {
                                  e.preventDefault();
                                  void handleSaveEdit(item);
                                }
                              }}
                            />
                            {editErr && (
                              <div className="mem-inline-err" role="alert">
                                {editErr}
                              </div>
                            )}
                            <div className="mem-edit-actions">
                              <button
                                type="button"
                                className="mem-btn is-primary"
                                disabled={editSaving}
                                onClick={() => void handleSaveEdit(item)}
                              >
                                {editSaving ? "保存中…" : "保存修改"}
                              </button>
                              <button
                                type="button"
                                className="mem-btn"
                                disabled={editSaving}
                                onClick={cancelEdit}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <p className="mem-item-text">{item.text}</p>
                            {isConfirmDelete ? (
                              <div className="mem-confirm-row" role="alert">
                                <span>遗忘后不可恢复，确认删除这条记忆？</span>
                                <div className="mem-confirm-actions">
                                  <button
                                    type="button"
                                    className="mem-btn is-danger-fill"
                                    disabled={deletingId === item.id}
                                    onClick={() => void handleDelete(item)}
                                  >
                                    {deletingId === item.id ? "遗忘中…" : "确认遗忘"}
                                  </button>
                                  <button
                                    type="button"
                                    className="mem-btn"
                                    disabled={deletingId === item.id}
                                    autoFocus
                                    onClick={() => setConfirmDeleteId(null)}
                                  >
                                    取消
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="mem-item-actions">
                                <button
                                  type="button"
                                  className="mem-btn is-ghost"
                                  onClick={() => startEdit(item)}
                                >
                                  <Pencil size={12} />
                                  <span>编辑</span>
                                </button>
                                <button
                                  type="button"
                                  className="mem-btn is-ghost is-danger"
                                  onClick={() => {
                                    setEditingId(null);
                                    setConfirmDeleteId(item.id);
                                    setNotice(null);
                                  }}
                                >
                                  <Trash2 size={12} />
                                  <span>遗忘</span>
                                </button>
                              </div>
                            )}
                          </>
                        )}
                      </article>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {view === "dreams" && (
          <div
            id="mem-panel-dreams"
            role="tabpanel"
            aria-labelledby="mem-tab-dreams"
            className="mem-panel"
          >
            {dreamsLoading && dreams.length === 0 ? (
              <div className="mem-state" role="status">
                <RefreshCw size={18} className="is-spinning" />
                <span>正在读取做梦日志…</span>
              </div>
            ) : dreamsErr && dreams.length === 0 ? (
              <div className="mem-state is-error">
                <div className="mem-state-ico">
                  <AlertTriangle size={19} />
                </div>
                <div className="mem-state-title">读取做梦日志失败</div>
                <div className="mem-state-desc">{dreamsErr}</div>
                <div className="mem-state-actions">
                  <button
                    type="button"
                    className="mem-btn"
                    onClick={() => void loadDreams({ showLoading: true })}
                  >
                    重试
                  </button>
                </div>
              </div>
            ) : dreams.length === 0 ? (
              <div className="mem-state">
                <div className="mem-state-ico">
                  <Sparkles size={20} />
                </div>
                <div className="mem-state-title">还没有做梦日志</div>
                <div className="mem-state-desc">
                  启用自动摘要后，每次做梦运行都会记录在这里，并可回滚到运行前的记忆状态。
                </div>
                <div className="mem-state-actions">
                  <button
                    type="button"
                    className="mem-btn"
                    onClick={() => setSettingsOpen(true)}
                  >
                    <SlidersHorizontal size={12} />
                    <span>打开设置</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                {dreamsErr && (
                  <div className="mem-banner is-err" role="alert">
                    <span>刷新做梦日志失败：{dreamsErr}</span>
                    <button
                      type="button"
                      className="mem-btn is-ghost"
                      onClick={() => void loadDreams({ showLoading: true })}
                    >
                      重试
                    </button>
                  </div>
                )}
                {dreamsLoading && (
                  <div className="mem-loading-line" role="status">
                    <RefreshCw size={12} className="is-spinning" />
                    正在更新…
                  </div>
                )}
                <div className="mem-list">
                  {dreams.map((run) => {
                    const isConfirmRollback = confirmRollbackId === run.id;
                    return (
                      <article key={run.id} className="mem-item mem-dream">
                        <div className="mem-item-top">
                          <div className="mem-item-tags">
                            <span className="mem-tag mem-kind">
                              <Sparkles size={11} />
                              做梦运行
                            </span>
                            {run.rolledBack && (
                              <span className="mem-tag mem-tag-muted">已回滚</span>
                            )}
                          </div>
                          <div className="mem-item-meta">
                            <time dateTime={run.createdAt} title={run.createdAt}>
                              {formatMemoryDateTime(run.createdAt)}
                            </time>
                          </div>
                        </div>
                        <p className="mem-item-text">{run.summary || "（无摘要）"}</p>
                        {run.rolledBack ? (
                          <div className="mem-item-actions">
                            <span className="mem-rolled-note">本次运行已回滚</span>
                          </div>
                        ) : isConfirmRollback ? (
                          <div className="mem-confirm-row" role="alert">
                            <span>回滚会撤销本次做梦对记忆的改动且不可恢复，确认回滚？</span>
                            <div className="mem-confirm-actions">
                              <button
                                type="button"
                                className="mem-btn is-danger-fill"
                                disabled={rollingBackId === run.id}
                                onClick={() => void handleRollback(run)}
                              >
                                {rollingBackId === run.id ? "回滚中…" : "确认回滚"}
                              </button>
                              <button
                                type="button"
                                className="mem-btn"
                                disabled={rollingBackId === run.id}
                                autoFocus
                                onClick={() => setConfirmRollbackId(null)}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="mem-item-actions">
                            <button
                              type="button"
                              className="mem-btn is-ghost is-danger"
                              onClick={() => {
                                setConfirmRollbackId(run.id);
                                setNotice(null);
                              }}
                            >
                              <RotateCcw size={12} />
                              <span>回滚</span>
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <MemorySettingsDrawer
        open={settingsOpen}
        status={status}
        statusLoading={statusLoading}
        statusErr={statusErr}
        agents={agents}
        projects={projects}
        onClose={closeSettings}
        onStatusChange={handleStatusChange}
        onRefreshStatus={refreshStatusFromServer}
        onRetryStatus={() => void loadStatus({ showLoading: true, force: true })}
      />
    </div>
  );
}
