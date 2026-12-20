import { AlertTriangle, Plus, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type { Agent, MemoryCreateRequest, MemoryScope, Project } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { MemorySettingsDrawer } from "./MemorySettingsDrawer";
import { SearchField } from "./SearchField";
import { SelectField } from "./SelectField";
import { RefreshSpinner } from "./WorkingIndicator";
import {
  buildMemoryProjectMap,
  errorText,
  findReadyMemoryAgent,
  MEMORY_SCOPES,
  memorySummary,
  readyMemoryAgents,
} from "./memoryViewUtils";
import { MemoryDreamsPanel } from "./memory/MemoryDreamsPanel";
import { MemoryItemsPanel } from "./memory/MemoryItemsPanel";
import { useMemoryData } from "./memory/useMemoryData";
import "./MemoryView.css";

interface MemoryViewProps {
  memorySettingsTick?: number;
  onMemorySettingsConsumed?: () => void;
  agents: Agent[];
  projects: Project[];
  scopeTabs: ReactNode;
  onOpenMemberSettings?: () => void;
}

export function MemoryView({
  memorySettingsTick = 0,
  onMemorySettingsConsumed,
  agents,
  projects,
  scopeTabs,
  onOpenMemberSettings,
}: MemoryViewProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [scopeFilter, setScopeFilter] = useState<MemoryScope | "">("");
  const [view, setView] = useState<"items" | "dreams">("items");
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const data = useMemoryData({ debouncedQuery: debounced, scopeFilter, view });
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

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const config = data.status?.config;
  const summary = memorySummary(config, agents);
  const readyAgents = useMemo(() => readyMemoryAgents(agents), [agents]);
  const readyAgent = findReadyMemoryAgent(agents, config?.agentId ?? "");
  const boundAgentUnavailable = Boolean(config?.agentId) && !readyAgent;

  const handleCreate = async (body: MemoryCreateRequest) => {
    await data.createItem(body);
    setNotice({ kind: "ok", text: L("已新建记忆", "Memory created") });
  };

  const handleDream = async () => {
    if (!readyAgent) {
      if (readyAgents.length > 0) setSettingsOpen(true);
      else onOpenMemberSettings?.();
      return;
    }
    try {
      await data.runDream();
      setNotice({ kind: "ok", text: L("已整理记忆", "Memories organized") });
    } catch (e) {
      setNotice({ kind: "err", text: L("整理失败：", "Could not organize memories: ") + errorText(e) });
    }
  };

  const selectView = (next: "items" | "dreams") => {
    setView(next);
    setNotice(null);
  };

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = view === "items" ? "dreams" : "items";
    selectView(next);
    window.setTimeout(() => document.getElementById(`mem-tab-${next}`)?.focus(), 0);
  };

  const staleError = view === "items" ? data.itemsErr : data.dreams.length > 0 && data.dreamsErr;

  return (
    <div className="data-island mem-island" id="data-panel-memory" role="tabpanel" aria-labelledby="data-tab-memory">
      <div className="data-topbar">
        <div className="data-topbar-left">{scopeTabs}</div>
        <div className="data-topbar-right">
          <span
            className="data-live-pill"
            title={
              config?.enabled && boundAgentUnavailable
                ? L(
                    "原负责整理的猫猫已不可用，当前仅本机手动管理记忆",
                    "The selected cat is unavailable. Only manual local management is available.",
                  )
                : L(
                    "主猫「日常」的固定主题默认注入上下文。长尾记忆平时不占上下文，可通过 MCP 或 CLI 按需检索。",
                    "Main Cat’s fixed Daily topics are included in context by default. Long-tail memories use context only when retrieved via MCP or CLI.",
                  )
            }
          >
            <span
              className={`data-live-dot ${
                data.statusErr || staleError || summary.state === "unavailable"
                  ? "is-warn"
                  : summary.state !== "on"
                    ? "is-idle"
                    : ""
              }`}
            />
            {!data.statusErr && summary.agent && <AgentAvatar agent={summary.agent} size={AVATAR_SIZE.chip} />}
            <span>{data.statusErr ? L("记忆状态异常", "Status unavailable") : summary.label}</span>
          </span>
          <button
            type="button"
            className="icon-btn data-refresh-btn"
            title={L("立即刷新", "Refresh")}
            aria-label={L("立即刷新", "Refresh")}
            onClick={() => void data.refreshAll()}
          >
            <RefreshSpinner active={data.refreshing} size={14} />
          </button>
          <button
            type="button"
            className="btn btn-sm subtle"
            aria-expanded={settingsOpen}
            aria-controls="memory-settings-drawer"
            onClick={() => setSettingsOpen(true)}
          >
            <SlidersHorizontal size={13} />
            <span>{L("设置", "Settings")}</span>
          </button>
        </div>
      </div>

      <div className="data-topbar mem-toolbar">
        <div className="seg seg-sm" role="tablist" aria-label={L("长尾记忆内容", "Long-tail memory content")} onKeyDown={onTabKeyDown}>
          {(["items", "dreams"] as const).map((tab) => (
            <button
              key={tab}
              id={`mem-tab-${tab}`}
              type="button"
              role="tab"
              aria-selected={view === tab}
              aria-controls={`mem-panel-${tab}`}
              tabIndex={view === tab ? 0 : -1}
              className={`seg-btn${view === tab ? " is-active" : ""}`}
              onClick={() => selectView(tab)}
            >
              {tab === "items" ? L("记忆条目", "Memories") : L("做梦日志", "Dream log")}
            </button>
          ))}
        </div>
        {view === "items" ? (
          <div className="mem-toolbar-right">
            <SearchField
              variant="subtle"
              size="sm"
              className="mem-search"
              value={query}
              onChange={setQuery}
              placeholder={L("搜索记忆…", "Search memories…")}
              ariaLabel={L("搜索长尾记忆", "Search long-tail memories")}
            />
            <SelectField
              variant="filter"
              defaultValue=""
              ariaLabel={L("按范围筛选", "Filter by scope")}
              value={scopeFilter}
              onChange={setScopeFilter}
              options={[{ value: "", label: L("全部范围", "All scopes") }, ...MEMORY_SCOPES]}
            />
            <button
              type="button"
              className="btn btn-sm primary"
              aria-expanded={creating}
              onClick={() => setCreating((v) => !v)}
            >
              <Plus size={13} />
              <span>{L("新建", "New")}</span>
            </button>
          </div>
        ) : (
          <div className="mem-toolbar-right">
            <button
              type="button"
              className="btn btn-sm primary"
              disabled={data.runningDream}
              title={
                readyAgent
                  ? undefined
                  : readyAgents.length === 0
                    ? L("还没有可用团队成员，请先前往 设置 → 团队成员", "No team member is ready. Open Settings → Team members.")
                    : L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")
              }
              onClick={() => void handleDream()}
            >
              <Sparkles size={13} />
              <span>{data.runningDream ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}</span>
            </button>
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
              className="btn btn-sm ghost"
              aria-label={L("关闭提示", "Dismiss")}
              onClick={() => setNotice(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}
        {data.statusErr && (
          <div className="mem-banner is-err" role="alert">
            <AlertTriangle size={15} />
            <span>{data.statusErr}</span>
            <button className="btn btn-sm" onClick={() => void data.loadStatus()}>
              {L("重试", "Retry")}
            </button>
          </div>
        )}
        {!data.statusErr && summary.state === "unavailable" && (
          <div className="mem-banner mem-warn" role="alert">
            <AlertTriangle size={15} />
            <span>{summary.label}</span>
            <button className="btn btn-sm" onClick={readyAgents.length ? () => setSettingsOpen(true) : onOpenMemberSettings}>
              {readyAgents.length ? L("重新选择", "Choose again") : L("添加成员", "Add member")}
            </button>
          </div>
        )}
        {staleError && (
          <div className="mem-banner is-err" role="alert">
            <AlertTriangle size={15} />
            <span>{staleError}</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={view === "items" ? data.itemsLoading : data.dreamsLoading}
              onClick={() => void (view === "items" ? data.loadItems(debounced, scopeFilter) : data.loadDreams())}
            >
              {L("重试", "Retry")}
            </button>
          </div>
        )}

        {view === "items" && (
          <MemoryItemsPanel
            items={data.items}
            itemsLoading={data.itemsLoading}
            itemsErr={data.itemsErr}
            status={data.status}
            statusErr={data.statusErr}
            summary={summary}
            readyAgents={readyAgents}
            agents={agents}
            projects={projects}
            agentMap={agentMap}
            projectMap={projectMap}
            debouncedQuery={debounced}
            scopeFilter={scopeFilter}
            creating={creating}
            onSetCreating={setCreating}
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenMemberSettings={onOpenMemberSettings}
            onClearFilters={() => {
              setQuery("");
              setScopeFilter("");
            }}
            onCreate={handleCreate}
            onUpdate={data.updateItem}
            onDelete={data.deleteItem}
            onNotice={setNotice}
          />
        )}

        {view === "dreams" && (
          <MemoryDreamsPanel
            dreams={data.dreams}
            dreamsLoading={data.dreamsLoading}
            dreamsErr={data.dreamsErr}
            readyAgent={readyAgent}
            readyAgents={readyAgents}
            onRetryDreams={() => void data.loadDreams()}
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenMemberSettings={onOpenMemberSettings}
            onRollback={data.rollbackDream}
            onNotice={setNotice}
          />
        )}
      </div>

      <MemorySettingsDrawer
        open={settingsOpen}
        status={data.status}
        statusLoading={!data.status && !data.statusErr}
        statusErr={data.statusErr}
        agents={agents}
        onClose={() => setSettingsOpen(false)}
        onStatusChange={(next) => {
          data.setStatus(next);
          data.setStatusErr(null);
        }}
        onRetryStatus={() => void data.loadStatus()}
        onOpenMembersSettings={() => onOpenMemberSettings?.()}
      />
    </div>
  );
}
