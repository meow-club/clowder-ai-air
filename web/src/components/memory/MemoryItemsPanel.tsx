import { useCallback, useEffect, useRef, useState } from "react";
import { Brain, Folder, Languages, Pencil, Trash2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { api, type Agent, type MemoryCreateRequest, type MemoryItem, type MemoryScope, type MemoryStatus, type Project } from "../../lib/api";
import {
  agentName,
  errorText,
  formatMemoryDateTime,
  isEnglishMemoryText,
  isMemoryAgentRequiredError,
  memoryKindLabel,
  memoryScopeLabel,
  memorySummary,
  memoryTranslateErrorText,
  withEditingMemoryItem,
} from "../../lib/memoryViewUtils";
import { MemoryItemForm, MemoryStateBox } from "./MemoryItemForm";

export interface MemoryItemsPanelProps {
  items: MemoryItem[];
  itemsLoading: boolean;
  itemsErr: string | null;
  status: MemoryStatus | null;
  statusErr: string | null;
  summary: ReturnType<typeof memorySummary>;
  readyAgent?: Agent;
  readyAgents: Agent[];
  agents: Agent[];
  projects: Project[];
  agentMap: Map<string, Agent>;
  projectMap: Map<string, Project>;
  debouncedQuery: string;
  scopeFilter: MemoryScope | "";
  creating: boolean;
  onSetCreating: (next: boolean) => void;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onClearFilters: () => void;
  onCreate: (body: MemoryCreateRequest) => Promise<void>;
  onUpdate: (item: MemoryItem, body: MemoryCreateRequest) => Promise<void>;
  onDelete: (item: MemoryItem) => Promise<void>;
  onNotice: (notice: { kind: "ok" | "err"; text: string }) => void;
}

interface TranslationCacheEntry {
  sourceText: string;
  translatedText: string;
}

type TranslationIssue =
  | { kind: "no-agent" }
  | { kind: "err"; text: string };

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function useMemoryTranslationState(readyAgent: Agent | undefined) {
  const [cache, setCache] = useState<Record<string, TranslationCacheEntry>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [issues, setIssues] = useState<Record<string, TranslationIssue>>({});
  const inflightRef = useRef(new Map<string, { seq: number; ctrl: AbortController }>());
  const seqRef = useRef(0);

  const cancelItem = useCallback((id: string) => {
    const cur = inflightRef.current.get(id);
    if (cur) {
      cur.ctrl.abort();
      inflightRef.current.delete(id);
    }
    setLoading((prev) => (prev[id] ? { ...prev, [id]: false } : prev));
  }, []);

  const clearIssue = useCallback((id: string) => {
    setIssues((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const resetItem = useCallback((id: string, dropCache = false) => {
    cancelItem(id);
    clearIssue(id);
    if (!dropCache) return;
    setCache((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setShown((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, [cancelItem, clearIssue]);

  useEffect(() => {
    if (!readyAgent) return;
    setIssues((prev) => {
      let changed = false;
      const next: Record<string, TranslationIssue> = {};
      for (const [id, issue] of Object.entries(prev)) {
        if (issue.kind === "no-agent") { changed = true; continue; }
        next[id] = issue;
      }
      return changed ? next : prev;
    });
  }, [readyAgent]);

  useEffect(() => {
    const inflight = inflightRef.current;
    return () => {
      for (const entry of inflight.values()) entry.ctrl.abort();
      inflight.clear();
    };
  }, []);

  const requestTranslation = useCallback(async (item: MemoryItem) => {
    clearIssue(item.id);
    if (!readyAgent) {
      setIssues((prev) => ({ ...prev, [item.id]: { kind: "no-agent" } }));
      return;
    }
    cancelItem(item.id);
    const ctrl = new AbortController();
    const seq = ++seqRef.current;
    inflightRef.current.set(item.id, { seq, ctrl });
    setLoading((prev) => ({ ...prev, [item.id]: true }));
    try {
      const res = await api.translateMemoryItem(item.id, ctrl.signal);
      if (inflightRef.current.get(item.id)?.seq !== seq) return;
      setCache((prev) => ({
        ...prev,
        [item.id]: { sourceText: item.text, translatedText: res.text },
      }));
      setShown((prev) => ({ ...prev, [item.id]: true }));
    } catch (err) {
      if (isAbortError(err) || inflightRef.current.get(item.id)?.seq !== seq) return;
      if (isMemoryAgentRequiredError(err)) {
        setIssues((prev) => ({ ...prev, [item.id]: { kind: "no-agent" } }));
      } else {
        setIssues((prev) => ({ ...prev, [item.id]: { kind: "err", text: memoryTranslateErrorText(err) } }));
      }
    } finally {
      if (inflightRef.current.get(item.id)?.seq === seq) {
        inflightRef.current.delete(item.id);
        setLoading((prev) => ({ ...prev, [item.id]: false }));
      }
    }
  }, [cancelItem, clearIssue, readyAgent]);

  const toggleItem = useCallback((item: MemoryItem) => {
    const cached = cache[item.id];
    const hasValidCache = Boolean(cached && cached.sourceText === item.text);
    if (hasValidCache && shown[item.id]) {
      setShown((prev) => ({ ...prev, [item.id]: false }));
      clearIssue(item.id);
      return;
    }
    if (hasValidCache) {
      setShown((prev) => ({ ...prev, [item.id]: true }));
      clearIssue(item.id);
      return;
    }
    void requestTranslation(item);
  }, [cache, clearIssue, requestTranslation, shown]);

  return { cache, shown, loading, issues, toggleItem, retryItem: requestTranslation, clearIssue, resetItem };
}

function MemoryItemCard({
  item, project, agent, isEditing, isConfirmingDelete, busy, agents, projects,
  showTranslateBtn, translatedText, isTranslatedShown, isTranslating, issue, readyAgentsCount,
  onToggleTranslate, onRetryTranslate, onDismissIssue, onOpenSettings, onOpenMemberSettings,
  onStartEdit, onCancelEdit, onSaveEdit, onStartDelete, onCancelDelete, onConfirmDelete,
}: {
  item: MemoryItem;
  project?: Project;
  agent?: Agent;
  isEditing: boolean;
  isConfirmingDelete: boolean;
  busy: boolean;
  agents: Agent[];
  projects: Project[];
  showTranslateBtn: boolean;
  translatedText: string | null;
  isTranslatedShown: boolean;
  isTranslating: boolean;
  issue?: TranslationIssue;
  readyAgentsCount: number;
  onToggleTranslate: () => void;
  onRetryTranslate: () => void;
  onDismissIssue: () => void;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSaveEdit: (body: MemoryCreateRequest) => Promise<void>;
  onStartDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}) {
  const { L } = useI18n();
  return (
    <article className="mem-item">
      <div className="mem-item-head">
        <div className="mem-tags">
          <span className={`mem-tag is-${item.scope}`}>{memoryScopeLabel(item.scope)}</span>
          <span className="mem-tag">{memoryKindLabel(item.kind)}</span>
          {project && <span className="mem-owner"><Folder size={11} /><span>{project.name}</span></span>}
          {agent && <span className="mem-owner"><AgentAvatar agent={agent} size={AVATAR_SIZE.chip} /><span>{agentName(agent)}</span></span>}
        </div>
        <time className="mem-time" dateTime={item.updatedAt} title={item.updatedAt}>{formatMemoryDateTime(item.updatedAt)}</time>
      </div>
      {isEditing ? (
        <MemoryItemForm item={item} agents={agents} projects={projects} onSubmit={onSaveEdit} onCancel={onCancelEdit} />
      ) : isConfirmingDelete ? (
        <div className="mem-confirm" role="alert">
          <span>{L("遗忘后不可恢复，确认删除这条记忆？", "Forget this memory permanently?")}</span>
          <div className="mem-form-actions">
            <button type="button" className="btn btn-sm" autoFocus disabled={busy} onClick={onCancelDelete}>{L("取消", "Cancel")}</button>
            <button type="button" className="btn btn-sm danger" disabled={busy} onClick={onConfirmDelete}>{busy ? L("遗忘中…", "Forgetting…") : L("确认遗忘", "Confirm")}</button>
          </div>
        </div>
      ) : (
        <>
          <p className="mem-item-text">{isTranslatedShown && translatedText ? translatedText : item.text}</p>
          {isTranslatedShown && translatedText && (
            <div className="mem-tr-meta">
              <span className="mem-tr-dot" aria-hidden="true" />
              <span>{L("临时中文译文 · 原文未改动", "Temporary Chinese translation · original unchanged")}</span>
            </div>
          )}
          {issue?.kind === "no-agent" && (
            <div className="mem-inline-warn" role="status">
              <span>
                {readyAgentsCount > 0
                  ? L("尚未选择负责整理的猫猫，无法按需查看中文译文", "No organizing cat selected, cannot load Chinese translation yet.")
                  : L("还没有可用团队成员，无法按需查看中文译文", "No available team member yet, cannot load Chinese translation.")}
              </span>
              <div className="mem-form-actions">
                <button type="button" className="btn btn-sm ghost" onClick={onDismissIssue}>{L("关闭", "Dismiss")}</button>
                <button type="button" className="btn btn-sm primary" onClick={readyAgentsCount > 0 ? onOpenSettings : onOpenMemberSettings}>
                  {readyAgentsCount > 0 ? L("前往记忆设置", "Memory settings") : L("添加成员", "Add member")}
                </button>
              </div>
            </div>
          )}
          {issue?.kind === "err" && (
            <div className="mem-inline-err" role="alert">
              <span>{issue.text}</span>
              <div className="mem-form-actions">
                <button type="button" className="btn btn-sm ghost" onClick={onDismissIssue}>{L("关闭", "Dismiss")}</button>
                <button type="button" className="btn btn-sm" onClick={onRetryTranslate}>{L("重试", "Retry")}</button>
              </div>
            </div>
          )}
          <div className="mem-item-actions">
            {showTranslateBtn && (
              <button type="button" className="btn btn-sm ghost" disabled={isTranslating} onClick={onToggleTranslate}>
                <Languages size={12} />
                <span>{isTranslating ? L("翻译中…", "Translating…") : isTranslatedShown ? L("查看原文", "Original") : L("查看中文", "Chinese")}</span>
              </button>
            )}
            <button type="button" className="btn btn-sm ghost" onClick={onStartEdit}><Pencil size={12} /><span>{L("编辑", "Edit")}</span></button>
            <button type="button" className="btn btn-sm ghost danger-ghost" onClick={onStartDelete}><Trash2 size={12} /><span>{L("遗忘", "Forget")}</span></button>
          </div>
        </>
      )}
    </article>
  );
}

export function MemoryItemsPanel({
  items, itemsLoading, itemsErr, status, statusErr, summary, readyAgent, readyAgents, agents, projects,
  agentMap, projectMap, debouncedQuery, scopeFilter, creating, onSetCreating,
  onOpenSettings, onOpenMemberSettings, onClearFilters, onCreate, onUpdate, onDelete, onNotice,
}: MemoryItemsPanelProps) {
  const { L, isEn } = useI18n();
  const [editingItem, setEditingItem] = useState<MemoryItem | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState("");
  const trState = useMemoryTranslationState(readyAgent);
  const visibleItems = withEditingMemoryItem(items, editingItem);

  const handleUpdate = async (item: MemoryItem, body: MemoryCreateRequest) => {
    await onUpdate(item, body);
    trState.resetItem(item.id, true);
    setEditingItem(null);
    onNotice({ kind: "ok", text: L("已保存记忆修改", "Memory updated") });
  };

  const handleDelete = async (item: MemoryItem) => {
    setBusyId(item.id);
    try {
      await onDelete(item);
      trState.resetItem(item.id, true);
      setConfirmDeleteId(null);
      onNotice({ kind: "ok", text: L("已遗忘该条记忆", "Memory forgotten") });
    } catch (e) {
      onNotice({ kind: "err", text: L("遗忘失败：", "Could not forget memory: ") + errorText(e) });
    } finally {
      setBusyId("");
    }
  };

  return (
    <div id="mem-panel-items" role="tabpanel" aria-labelledby="mem-tab-items" className="mem-panel">
      {creating && (
        <MemoryItemForm onOpenMemberSettings={onOpenMemberSettings} agents={agents} projects={projects} onSubmit={onCreate} onCancel={() => onSetCreating(false)} />
      )}
      {itemsLoading && visibleItems.length === 0 ? (
        <MemoryStateBox><WorkingIndicator tone="inherit" size={17} /><span>{L("正在读取长尾记忆…", "Loading memories…")}</span></MemoryStateBox>
      ) : visibleItems.length === 0 && (itemsErr || statusErr) ? null : visibleItems.length === 0 && !status ? (
        <MemoryStateBox>{summary.label}</MemoryStateBox>
      ) : visibleItems.length === 0 ? (
        creating ? null : (
          <MemoryStateBox>
            <Brain size={20} />
            <strong>{debouncedQuery || scopeFilter ? L("没有匹配的记忆", "No matching memories") : L("还没有长尾记忆", "No long-tail memories yet")}</strong>
            {debouncedQuery || scopeFilter ? (
              <span>{L("换个关键词或范围试试。", "Try a different keyword or scope.")}</span>
            ) : (
              <>
                {summary.agent ? (
                  <span className="mem-inline">
                    <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />
                    {L(`${agentName(summary.agent)} 会从后续符合条件的对话中提炼记忆。`, `${agentName(summary.agent)} will summarize eligible future conversations.`)}
                  </span>
                ) : summary.state !== "unavailable" && (
                  <span>
                    {readyAgents.length
                      ? L("自动摘要尚未开启。你可以手动新建记忆，也可以让猫猫从后续对话中提炼。", "Auto summary is off. Add memories manually or summarize future conversations.")
                      : L("添加可用成员后，才能自动提炼对话。", "Add an available member to summarize conversations.")}
                  </span>
                )}
                <div className="mem-inline">
                  {summary.state === "off" && (
                    <button className="btn btn-sm primary" onClick={readyAgents.length ? onOpenSettings : onOpenMemberSettings}>
                      {readyAgents.length ? L("设置自动摘要", "Set up auto summary") : L("添加成员", "Add member")}
                    </button>
                  )}
                  <button className="btn btn-sm" onClick={() => onSetCreating(true)}>{L("新建记忆", "New memory")}</button>
                </div>
              </>
            )}
            {(debouncedQuery || scopeFilter) && <button type="button" className="btn btn-sm" onClick={onClearFilters}>{L("清空筛选", "Clear filters")}</button>}
          </MemoryStateBox>
        )
      ) : (
        <div className="mem-list">
          {visibleItems.map((item) => {
            const cached = trState.cache[item.id];
            const validCached = cached && cached.sourceText === item.text ? cached.translatedText : null;
            const showTranslateBtn = !isEn && isEnglishMemoryText(item.text);
            return (
              <MemoryItemCard
                key={item.id} item={item}
                project={item.projectId ? projectMap.get(item.projectId) : undefined}
                agent={item.agentId ? agentMap.get(item.agentId) : undefined}
                isEditing={editingItem?.id === item.id} isConfirmingDelete={confirmDeleteId === item.id}
                busy={busyId === item.id} agents={agents} projects={projects}
                showTranslateBtn={showTranslateBtn}
                translatedText={validCached}
                isTranslatedShown={Boolean(showTranslateBtn && validCached && trState.shown[item.id])}
                isTranslating={Boolean(trState.loading[item.id])}
                issue={trState.issues[item.id]}
                readyAgentsCount={readyAgents.length}
                onToggleTranslate={() => trState.toggleItem(item)}
                onRetryTranslate={() => void trState.retryItem(item)}
                onDismissIssue={() => trState.clearIssue(item.id)}
                onOpenSettings={onOpenSettings}
                onOpenMemberSettings={onOpenMemberSettings}
                onStartEdit={() => { trState.resetItem(item.id); setEditingItem(item); setConfirmDeleteId(null); }}
                onCancelEdit={() => setEditingItem(null)} onSaveEdit={(body) => handleUpdate(item, body)}
                onStartDelete={() => { trState.resetItem(item.id); setConfirmDeleteId(item.id); setEditingItem(null); }}
                onCancelDelete={() => setConfirmDeleteId(null)} onConfirmDelete={() => void handleDelete(item)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
