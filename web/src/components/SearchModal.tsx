import { Archive, Hash, MessageSquare, Search, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  STATUS_META,
  type Agent,
  type Locale,
  type MessageSearchHit,
  type Project,
  type SearchResult,
  type Topic,
  type TopicSearchHit,
} from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import { WorkingIndicator } from "./WorkingIndicator";
import "./SearchModal.css";

interface SearchModalProps {
  initialQuery?: string;
  projects: Project[];
  agents: Agent[];
  onJump: (topicId: string, messageId?: string) => void;
  onClose: () => void;
}

type FlatItem =
  | { kind: "topic"; key: string; hit: TopicSearchHit }
  | { kind: "message"; key: string; hit: MessageSearchHit };

function formatShortTime(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const tag = formatLocaleTag(locale);
  if (sameDay) {
    return d.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString(tag, { month: "numeric", day: "numeric" });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightText(text: string, query: string) {
  const terms = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return text;
  const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const parts = text.split(re);
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark className="search-mark" key={idx}>
        {part}
      </mark>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

export function SearchModal({
  initialQuery = "",
  projects,
  agents,
  onJump,
  onClose,
}: SearchModalProps) {
  const { L, resolvedLocale } = useI18n();
  const [query, setQuery] = useState(initialQuery);
  const [projectId, setProjectId] = useState("");
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SearchResult>({
    query: "",
    topics: [],
    messages: [],
  });
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResult({ query: "", topics: [], messages: [] });
      if (!archivedOnly) {
        setArchivedTopics([]);
        setLoading(false);
        setSelectedIdx(0);
        return;
      }

      let cancelled = false;
      setLoading(true);
      void api
        .listTopics({ archived: "only" })
        .then((list) => {
          if (cancelled) return;
          const filtered = projectId
            ? list.filter((t) => t.projects.some((p) => p.id === projectId))
            : list;
          setArchivedTopics(filtered);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (!cancelled) setArchivedTopics([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }

    setArchivedTopics([]);
    let cancelled = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .search({
          q: trimmed,
          projectId: projectId || undefined,
          archived: archivedOnly ? "only" : undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          setResult(res);
          setSelectedIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setResult({ query: trimmed, topics: [], messages: [] });
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, projectId, archivedOnly]);

  const browseArchivedHits: TopicSearchHit[] = useMemo(() => {
    if (query.trim() || !archivedOnly) return [];
    return archivedTopics.map((t) => ({
      topicId: t.id,
      title: t.title,
      status: t.status,
      archived: true,
      projects: t.projects,
      updatedAt: t.archivedAt || t.updatedAt,
    }));
  }, [query, archivedOnly, archivedTopics]);

  const displayTopics = query.trim() ? result.topics : browseArchivedHits;

  const items: FlatItem[] = useMemo(() => {
    const out: FlatItem[] = [];
    for (const t of displayTopics) {
      out.push({ kind: "topic", key: `t-${t.topicId}`, hit: t });
    }
    for (const m of result.messages) {
      out.push({ kind: "message", key: `m-${m.messageId}`, hit: m });
    }
    return out;
  }, [displayTopics, result.messages]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        if (items.length === 0) return;
        e.preventDefault();
        setSelectedIdx((prev) => (prev + 1) % items.length);
        return;
      }
      if (e.key === "ArrowUp") {
        if (items.length === 0) return;
        e.preventDefault();
        setSelectedIdx((prev) => (prev - 1 + items.length) % items.length);
        return;
      }
      if (e.key === "Enter" && items[selectedIdx]) {
        e.preventDefault();
        const picked = items[selectedIdx];
        if (picked.kind === "topic") {
          onJump(picked.hit.topicId);
        } else {
          onJump(picked.hit.topicId, picked.hit.messageId);
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items, selectedIdx, onJump, onClose]);

  const trimmed = query.trim();
  const topicCount = displayTopics.length;

  return (
    <div
      className="modal-backdrop search-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="search-modal"
        role="dialog"
        aria-modal="true"
        aria-label={L("全局搜索猫咖话题与消息", "Search Clowder topics and messages")}
      >
        <div className="search-input-row">
          <Search size={15} className="search-input-icon" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={L("搜索猫咖话题与消息内容…", "Search topics and messages…")}
            aria-label={L("搜索关键词", "Search query")}
          />
          {query && (
            <button
              type="button"
              className="search-clear-btn"
              title={L("清空", "Clear")}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          )}
          <kbd className="search-esc">Esc</kbd>
        </div>

        <div className="search-filter-bar">
          <button
            type="button"
            className={`search-chip is-scope${!archivedOnly ? " is-active" : ""}`}
            onClick={() => setArchivedOnly(false)}
          >
            {L("全部", "All")}
          </button>
          <button
            type="button"
            className={`search-chip is-scope${archivedOnly ? " is-active" : ""}`}
            onClick={() => setArchivedOnly((v) => !v)}
          >
            <Archive size={11.5} />
            <span>{L("已归档", "Archived")}</span>
          </button>
          {projects.length > 1 && (
            <>
              <span className="search-chip-sep" aria-hidden="true" />
              <button
                type="button"
                className={`search-chip${projectId === "" ? " is-active" : ""}`}
                onClick={() => setProjectId("")}
              >
                {L("全部项目", "All Projects")}
              </button>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`search-chip${projectId === p.id ? " is-active" : ""}`}
                  onClick={() => setProjectId((prev) => (prev === p.id ? "" : p.id))}
                >
                  {p.name}
                </button>
              ))}
            </>
          )}
        </div>

        <div className="search-results">
          {!trimmed && !archivedOnly && (
            <div className="search-empty">
              {L(
                "输入关键词实时检索全部话题与消息（含已归档），或点击上方「已归档」浏览历史",
                "Type to search all topics and messages (including archived), or click Archived above to browse history",
              )}
            </div>
          )}

          {!trimmed && archivedOnly && loading && items.length === 0 && (
            <div className="search-empty">{L("加载已归档话题…", "Loading archived topics…")}</div>
          )}

          {!trimmed && archivedOnly && !loading && items.length === 0 && (
            <div className="search-empty">{L("暂无已归档的话题", "No archived topics")}</div>
          )}

          {trimmed && loading && items.length === 0 && (
            <div className="search-empty">{L("搜索中…", "Searching…")}</div>
          )}

          {trimmed && !loading && items.length === 0 && (
            <div className="search-empty">
              {archivedOnly
                ? L(
                    `没有找到与「${trimmed}」相关的已归档话题或消息`,
                    `No archived topics or messages matching "${trimmed}"`,
                  )
                : L(
                    `没有找到与「${trimmed}」相关的话题或消息`,
                    `No topics or messages matching "${trimmed}"`,
                  )}
            </div>
          )}

          {displayTopics.length > 0 && (
            <div className="search-group">
              <div className="search-group-label">
                {!trimmed && archivedOnly ? L("已归档话题", "Archived Topics") : L("话题", "Topics")}
              </div>
              {displayTopics.map((t, idx) => {
                const st = STATUS_META[t.status] ?? STATUS_META.idle;
                const projLabel =
                  t.projects && t.projects.length > 1
                    ? L("跨仓", "Multi-repo")
                    : t.projects && t.projects.length === 1
                      ? t.projects[0].name
                      : "";
                return (
                  <button
                    key={t.topicId}
                    type="button"
                    className={`search-row${selectedIdx === idx ? " is-selected" : ""}`}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => {
                      onJump(t.topicId);
                      onClose();
                    }}
                  >
                    <div className="search-row-top">
                      {t.archived ? (
                        <Archive size={13} className="search-row-icon" />
                      ) : (
                        <>
                          <Hash size={13} className="search-row-icon" />
                          {t.status === "working" ? (
                            <WorkingIndicator size={12} />
                          ) : (
                            <span className="dot" style={{ background: st.color }} />
                          )}
                        </>
                      )}
                      <span className="search-row-title">{highlightText(t.title, trimmed)}</span>
                      {t.archived && !archivedOnly && (
                        <span className="search-row-archived">{L("已归档", "Archived")}</span>
                      )}
                      {projLabel && <span className="search-row-tag">{projLabel}</span>}
                      <span className="search-row-time">{formatShortTime(t.updatedAt, resolvedLocale)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {result.messages.length > 0 && (
            <div className="search-group">
              <div className="search-group-label">{L("消息", "Messages")}</div>
              {result.messages.map((m, idx) => {
                const flatIdx = topicCount + idx;
                const sender =
                  m.senderType === "user"
                    ? L("你", "You")
                    : m.senderType === "event"
                      ? L(`事件 · ${m.senderName || "外部"}`, `Event · ${m.senderName || "External"}`)
                      : m.senderType === "schedule"
                        ? L(`定时 · ${m.senderName || "任务"}`, `Schedule · ${m.senderName || "Job"}`)
                        : m.agentId
                          ? agentMap.get(m.agentId)?.displayName ?? m.senderName ?? m.agentId
                          : m.senderName || L("系统", "System");
                return (
                  <button
                    key={m.messageId}
                    type="button"
                    className={`search-row${selectedIdx === flatIdx ? " is-selected" : ""}`}
                    onMouseEnter={() => setSelectedIdx(flatIdx)}
                    onClick={() => {
                      onJump(m.topicId, m.messageId);
                      onClose();
                    }}
                  >
                    <div className="search-row-top">
                      <MessageSquare size={12.5} className="search-row-icon" />
                      <span className="search-row-title">{m.topicTitle}</span>
                      {m.archived && !archivedOnly && (
                        <span className="search-row-archived">{L("已归档", "Archived")}</span>
                      )}
                      <span className="search-row-sender">
                        {sender}
                        {m.channel === "dm" ? L(" · 私聊", " · DM") : ""}
                      </span>
                      <span className="search-row-time">{formatShortTime(m.createdAt, resolvedLocale)}</span>
                    </div>
                    <div className="search-row-snippet">{highlightText(m.snippet, trimmed)}</div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="search-footer">
          <span>{L("↑↓ 选择", "↑↓ Navigate")}</span>
          <span>{L("Enter 跳转", "Enter Open")}</span>
          <span>{L("Esc 关闭", "Esc Close")}</span>
        </div>
      </div>
    </div>
  );
}
