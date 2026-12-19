import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  KeyRound,
  Plus,
  Terminal,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type EventMode,
  type IngressSource,
  type Locale,
  type Project,
} from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { fetchCached, getCached, hasCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import { SelectField } from "./SelectField";
import "./IngressSettingsTab.css";

interface IngressSettingsTabProps {
  agents: Agent[];
  projects: Project[];
  onClose: () => void;
}

type IngressView = "list" | "detail" | "new";

interface SourceDraft {
  id: string;
  name: string;
  defaultMode: EventMode;
  defaultProjectId: string;
  defaultTargets: string[];
  maxWakesText: string;
  hmacSecret: string;
  clearHmac: boolean;
  enabled: boolean;
}

function blankDraft(): SourceDraft {
  return {
    id: "",
    name: "",
    defaultMode: "wake",
    defaultProjectId: "",
    defaultTargets: [],
    maxWakesText: "10",
    hmacSecret: "",
    clearHmac: false,
    enabled: true,
  };
}

function draftFromSource(src: IngressSource): SourceDraft {
  return {
    id: src.id,
    name: src.name,
    defaultMode: src.defaultMode,
    defaultProjectId: src.defaultProjectId ?? "",
    defaultTargets: [...(src.defaultTargets ?? [])],
    maxWakesText: String(src.maxWakesPerHour),
    hmacSecret: "",
    clearHmac: false,
    enabled: src.enabled,
  };
}

function parseMaxWakes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 10;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || String(n) !== trimmed) return null;
  if (n === 0 || n < -1 || n > 500) return null;
  return n;
}

function formatLastEvent(iso?: string, locale?: Locale): string {
  if (!iso) return tr("尚未收到事件", "No events yet", locale);
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return tr("尚未收到事件", "No events yet", locale);
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return tr("刚刚收到事件", "Just now", locale);
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr(`${diffMin} 分钟前`, `${diffMin}m ago`, locale);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return tr(`${diffHour} 小时前`, `${diffHour}h ago`, locale);
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return tr(`昨天 ${hh}:${mm}`, `Yesterday ${hh}:${mm}`, locale);
  }
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function sameTargets(a: string[] = [], b: string[] = []): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

export function IngressSettingsTab({ agents, projects, onClose }: IngressSettingsTabProps) {
  const { L, resolvedLocale } = useI18n();
  const maxWakesPresets = useMemo(
    () => [
      { value: -1, label: L("不限", "Unlimited"), sub: L("默认", "Default") },
      { value: 10, label: L("10 次", "10"), sub: L("保守", "Low") },
      { value: 30, label: L("30 次", "30"), sub: L("常规", "Normal") },
      { value: 60, label: L("60 次", "60"), sub: L("高频", "High") },
    ],
    [L],
  );
  const modeMeta = useMemo<Record<EventMode, { short: string; label: string; cls: string }>>(
    () => ({
      wake: { short: L("唤醒猫", "Wake"), label: L("唤醒猫处理", "Wake agent"), cls: "wake" },
      record: { short: L("仅留痕", "Log only"), label: L("仅留痕", "Log only"), cls: "record" },
      notify: { short: L("喊我", "Notify"), label: L("直接喊我", "Notify me"), cls: "notify" },
    }),
    [L],
  );
  const localCliExample = L(
    `clowder emit --source ci --key "pr-42" --title "CI 失败" "go test 超时"`,
    `clowder emit --source ci --key "pr-42" --title "CI failed" "go test timed out"`,
  );

  const [sources, setSources] = useState<IngressSource[]>(
    () => getCached<IngressSource[]>(VIEW_CACHE_KEYS.ingressSources) ?? [],
  );
  const [loading, setLoading] = useState(() => !hasCached(VIEW_CACHE_KEYS.ingressSources));
  const [err, setErr] = useState("");
  const [savedNotice, setSavedNotice] = useState("");

  const [view, setView] = useState<IngressView>("list");
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<SourceDraft>(blankDraft);
  const [submitting, setSubmitting] = useState(false);

  const [cliExpanded, setCliExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);

  // One-time revealed token after create or rotate
  const [freshToken, setFreshToken] = useState<{ sourceId: string; token: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState("");

  const availableAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3030";

  const selectedSource = useMemo(
    () => (view === "detail" ? sources.find((s) => s.id === selectedId) ?? null : null),
    [view, sources, selectedId],
  );

  const updateSources = (updater: (prev: IngressSource[]) => IngressSource[]) => {
    setSources((prev) => {
      const next = updater(prev);
      setCached(VIEW_CACHE_KEYS.ingressSources, next);
      return next;
    });
  };

  const loadSources = async () => {
    if (!hasCached(VIEW_CACHE_KEYS.ingressSources)) {
      setLoading(true);
    }
    setErr("");
    try {
      const list = await fetchCached(
        VIEW_CACHE_KEYS.ingressSources,
        () => api.listIngressSources(),
      );
      setSources(list);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSources();
  }, []);

  // Escape pops push subpage first before letting SettingsModal close
  useEffect(() => {
    if (view === "list") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setView("list");
        setSelectedId("");
        setConfirmDelete(false);
        setConfirmRotate(false);
        setErr("");
        setSavedNotice("");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [view]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 1600);
    });
  };

  const endpointOf = (id: string) => `${origin}/api/v1/ingest/${encodeURIComponent(id)}`;

  const curlOf = (src: IngressSource) => {
    const ep = endpointOf(src.id);
    const tokenPlaceholder =
      freshToken?.sourceId === src.id ? freshToken.token : "<YOUR_TOKEN>";
    const samplePayload = L(
      `'{"topicKey":"demo","title":"测试事件","body":"收到一条外部事件"}'`,
      `'{"topicKey":"demo","title":"Test event","body":"Received an external event"}'`,
    );
    return `curl -X POST ${ep} \\\n  -H "Authorization: Bearer ${tokenPlaceholder}" \\\n  -H "Idempotency-Key: evt-001" \\\n  -H "Content-Type: application/json" \\\n  -d ${samplePayload}`;
  };

  const openNew = () => {
    setDraft(blankDraft());
    setSelectedId("");
    setView("new");
    setErr("");
    setSavedNotice("");
    setConfirmDelete(false);
    setConfirmRotate(false);
  };

  const openDetail = (src: IngressSource) => {
    setSelectedId(src.id);
    setDraft(draftFromSource(src));
    setView("detail");
    setErr("");
    setSavedNotice("");
    setConfirmDelete(false);
    setConfirmRotate(false);
  };

  const backToList = () => {
    setView("list");
    setSelectedId("");
    setErr("");
    setSavedNotice("");
    setConfirmDelete(false);
    setConfirmRotate(false);
  };

  const toggleDraftTarget = (agentId: string) => {
    setDraft((prev) => ({
      ...prev,
      defaultTargets: prev.defaultTargets.includes(agentId)
        ? prev.defaultTargets.filter((id) => id !== agentId)
        : [...prev.defaultTargets, agentId],
    }));
  };

  const isDetailDirty = Boolean(
    view === "detail" &&
      selectedSource &&
      (draft.name.trim() !== selectedSource.name ||
        draft.defaultMode !== selectedSource.defaultMode ||
        draft.defaultProjectId !== (selectedSource.defaultProjectId ?? "") ||
        !sameTargets(draft.defaultTargets, selectedSource.defaultTargets ?? []) ||
        draft.maxWakesText.trim() !== String(selectedSource.maxWakesPerHour) ||
        draft.enabled !== selectedSource.enabled ||
        draft.hmacSecret.trim() !== "" ||
        draft.clearHmac),
  );

  const handleCreate = async () => {
    const id = draft.id.trim().toLowerCase();
    if (!id) {
      setErr(L("请填写收件口 ID（仅小写字母、数字、- 或 _）", "Enter an ingress ID (lowercase letters, numbers, - or _)"));
      return;
    }
    const maxWakes = parseMaxWakes(draft.maxWakesText);
    if (maxWakes === null) {
      setErr(L("每小时最多唤醒次数请填写 1–500，或填 -1 表示不限", "Max wakes per hour must be 1–500, or -1 for unlimited"));
      return;
    }
    setSubmitting(true);
    setErr("");
    try {
      const res = await api.createIngressSource({
        id,
        name: draft.name.trim() || id,
        defaultMode: draft.defaultMode,
        defaultProjectId: draft.defaultProjectId,
        defaultTargets: draft.defaultTargets,
        maxWakesPerHour: maxWakes,
        hmacSecret: draft.hmacSecret.trim(),
        enabled: true,
      });
      updateSources((prev) => [...prev.filter((s) => s.id !== res.source.id), res.source]);
      setFreshToken({ sourceId: res.source.id, token: res.token });
      setSelectedId(res.source.id);
      setDraft(draftFromSource(res.source));
      setView("detail");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSave = async () => {
    if (!selectedSource || submitting) return;
    const maxWakes = parseMaxWakes(draft.maxWakesText);
    if (maxWakes === null) {
      setErr(L("每小时最多唤醒次数请填写 1–500，或填 -1 表示不限", "Max wakes per hour must be 1–500, or -1 for unlimited"));
      return;
    }
    setSubmitting(true);
    setErr("");
    setSavedNotice("");
    try {
      const payload: Parameters<typeof api.updateIngressSource>[1] = {
        name: draft.name.trim() || selectedSource.id,
        defaultMode: draft.defaultMode,
        defaultProjectId: draft.defaultProjectId,
        defaultTargets: draft.defaultTargets,
        maxWakesPerHour: maxWakes,
        enabled: draft.enabled,
      };
      if (draft.clearHmac) {
        payload.hmacSecret = "";
      } else if (draft.hmacSecret.trim()) {
        payload.hmacSecret = draft.hmacSecret.trim();
      }
      const updated = await api.updateIngressSource(selectedSource.id, payload);
      updateSources((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      setDraft(draftFromSource(updated));
      const savedLabel = L("已保存", "Saved");
      setSavedNotice(savedLabel);
      setTimeout(() => setSavedNotice((c) => (c === savedLabel ? "" : c)), 1800);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickToggleEnabled = async () => {
    if (!selectedSource || submitting) return;
    const nextEnabled = !draft.enabled;
    setDraft((prev) => ({ ...prev, enabled: nextEnabled }));
    setErr("");
    try {
      const updated = await api.updateIngressSource(selectedSource.id, { enabled: nextEnabled });
      updateSources((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
    } catch (e) {
      setDraft((prev) => ({ ...prev, enabled: !nextEnabled }));
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRotate = async (src: IngressSource) => {
    setErr("");
    setConfirmRotate(false);
    try {
      const res = await api.rotateIngressSourceToken(src.id);
      setFreshToken({ sourceId: res.source.id, token: res.token });
      updateSources((prev) => prev.map((s) => (s.id === res.source.id ? res.source : s)));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleDelete = async (src: IngressSource) => {
    setErr("");
    try {
      await api.deleteIngressSource(src.id);
      if (freshToken?.sourceId === src.id) setFreshToken(null);
      updateSources((prev) => prev.filter((s) => s.id !== src.id));
      backToList();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const renderTokenBanner = (onlyForSourceId?: string) => {
    if (!freshToken) return null;
    if (onlyForSourceId && freshToken.sourceId !== onlyForSourceId) return null;
    const copied = copiedKey === "fresh-token";
    return (
      <div className="ingress-token-box">
        <div className="ingress-token-head">
          <span>
            <strong>{freshToken.sourceId}</strong>{" "}
            {L("新 Token（仅展示一次，请立即保存）", "new token (shown once — save it now)")}
          </span>
          <div className="ingress-inline-actions">
            <button
              type="button"
              className="btn primary btn-sm"
              onClick={() => copyText("fresh-token", freshToken.token)}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              <span>{copied ? L("已复制", "Copied") : L("复制 Token", "Copy token")}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              title={L("收起", "Dismiss")}
              onClick={() => setFreshToken(null)}
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <code className="ingress-token-val">{freshToken.token}</code>
      </div>
    );
  };

  // Push Subpage: Create or Detail/Edit
  if (view === "new" || (view === "detail" && selectedSource)) {
    const isNew = view === "new";
    const src = selectedSource;

    return (
      <>
        <div className="settings-head">
          <div className="ingress-head-left">
            <button type="button" className="ingress-back-btn" onClick={backToList}>
              <ChevronLeft size={15} />
              <span>{L("返回", "Back")}</span>
            </button>
            <span className="ingress-head-sep">/</span>
            <span className="ingress-head-crumb">{isNew ? L("新建收件口", "New ingress") : src?.name}</span>
          </div>
          <div className="ingress-inline-actions">
            {!isNew && src && (
              <button
                type="button"
                className={`ingress-toggle-pill${draft.enabled ? "" : " is-off"}`}
                onClick={() => void handleQuickToggleEnabled()}
              >
                <span className={`ingress-dot${draft.enabled ? "" : " is-off"}`} />
                <span>{draft.enabled ? L("已启用", "Enabled") : L("已停用", "Disabled")}</span>
              </button>
            )}
            <button type="button" className="icon-btn" title={L("关闭", "Close")} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="ingress-wrap">
          <div className="ingress-scroll">
            {err && (
              <div className="msg-error" style={{ marginLeft: 0 }}>
                {err}
              </div>
            )}

            {!isNew && src && renderTokenBanner(src.id)}

            {/* Group 1: Identity & Access */}
            <div className="inset-group">
              <div className="inset-row">
                <span className="inset-label">{L("显示名称", "Display name")}</span>
                <input
                  className="ingress-inset-input"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder={L("例如 GitHub Webhook", "e.g., GitHub Webhook")}
                />
              </div>
              <div className="inset-div" />
              <div className="inset-row">
                <span className="inset-label">{L("收件口 ID", "Ingress ID")}</span>
                {isNew ? (
                  <input
                    className="ingress-inset-input is-mono"
                    value={draft.id}
                    onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                    placeholder="github / monitor / feishu"
                  />
                ) : (
                  <code className="ingress-path-val">/api/v1/ingest/{src?.id}</code>
                )}
              </div>

              {!isNew && src && (
                <>
                  <div className="inset-div" />
                  <div className="inset-row">
                    <span className="inset-label">
                      {L("接入与调试", "Endpoint & test")}
                      {src.tokenPrefix && (
                        <code className="ingress-token-prefix">{src.tokenPrefix}</code>
                      )}
                    </span>
                    <div className="ingress-inline-actions">
                      <button
                        type="button"
                        className="btn subtle btn-sm"
                        onClick={() => copyText(`url:${src.id}`, endpointOf(src.id))}
                      >
                        {copiedKey === `url:${src.id}` ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedKey === `url:${src.id}` ? L("已复制 URL", "URL copied") : L("复制 URL", "Copy URL")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn subtle btn-sm"
                        onClick={() => copyText(`curl:${src.id}`, curlOf(src))}
                      >
                        {copiedKey === `curl:${src.id}` ? (
                          <Check size={12} />
                        ) : (
                          <Terminal size={12} />
                        )}
                        <span>{copiedKey === `curl:${src.id}` ? L("已复制 curl", "curl copied") : L("复制 curl", "Copy curl")}</span>
                      </button>
                      {confirmRotate ? (
                        <button
                          type="button"
                          className="btn danger btn-sm"
                          onClick={() => void handleRotate(src)}
                        >
                          {L("确认轮换", "Confirm rotate")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn subtle btn-sm"
                          onClick={() => setConfirmRotate(true)}
                        >
                          <KeyRound size={12} />
                          <span>{L("轮换 Token", "Rotate token")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Group 2: Routing & Limits */}
            <div className="inset-group">
              <div className="inset-row">
                <span className="inset-label">{L("默认处理方式", "Default handling")}</span>
                <div className="theme-seg">
                  {(["wake", "record", "notify"] as EventMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`theme-seg-btn${draft.defaultMode === m ? " is-active" : ""}`}
                      onClick={() => setDraft({ ...draft, defaultMode: m })}
                    >
                      {modeMeta[m].label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="inset-div" />
              <div className="inset-row">
                <span className="inset-label">{L("默认绑定项目", "Default project")}</span>
                <SelectField
                  variant="inset"
                  defaultValue=""
                  ariaLabel={L("默认绑定项目", "Default project")}
                  value={draft.defaultProjectId}
                  options={[
                    { value: "", label: L("不预设项目", "None") },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  onChange={(next) => setDraft({ ...draft, defaultProjectId: next })}
                />
              </div>
              <div className="inset-div" />
              <div className="inset-row">
                <span className="inset-label">{L("每小时最多唤醒次数", "Max wakes per hour")}</span>
                <NumberField
                  value={
                    draft.maxWakesText.trim() !== "" && Number.isFinite(Number(draft.maxWakesText))
                      ? Number(draft.maxWakesText)
                      : -1
                  }
                  min={-1}
                  max={500}
                  step={5}
                  unit={L("次", "/hr")}
                  sentinel={{ value: -1, label: L("不限", "Unlimited") }}
                  variant="inset"
                  size="sm"
                  popTitle={L("每小时唤醒上限", "Hourly wake limit")}
                  rangeHint={L("防循环触发", "Prevents loops")}
                  customPlaceholder={L("输入次数", "Enter count")}
                  presets={maxWakesPresets}
                  slider={{ min: 5, max: 120, step: 5 }}
                  ariaLabel={L("每小时最多唤醒次数", "Max wakes per hour")}
                  onChange={(next) => setDraft({ ...draft, maxWakesText: String(next) })}
                />
              </div>
              {availableAgents.length > 0 && (
                <>
                  <div className="inset-div" />
                  <div className="inset-row ingress-targets-row">
                    <span className="inset-label">
                      {L("默认唤醒成员", "Default members")}
                      <span className="ingress-hint">{L("（可选）", " (optional)")}</span>
                    </span>
                    <div
                      className="ingress-avatar-row"
                      role="group"
                      aria-label={L("默认唤醒成员", "Default members")}
                    >
                      {availableAgents.map((a) => {
                        const active = draft.defaultTargets.includes(a.id);
                        const hasAny = draft.defaultTargets.length > 0;
                        return (
                          <button
                            key={a.id}
                            type="button"
                            className={`ingress-av-btn${active ? " is-active" : hasAny ? " is-dim" : " is-idle"}`}
                            aria-pressed={active}
                            aria-label={
                              active
                                ? L(`取消默认唤醒 ${a.displayName}`, `Remove ${a.displayName} from default wake`)
                                : L(`默认唤醒 ${a.displayName}`, `Wake ${a.displayName} by default`)
                            }
                            title={
                              active
                                ? L(`${a.displayName}（已选 · 点击取消）`, `${a.displayName} (selected — click to remove)`)
                                : L(`${a.displayName}（点击设为默认唤醒）`, `${a.displayName} (click to wake by default)`)
                            }
                            onClick={() => toggleDraftTarget(a.id)}
                          >
                            <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                            {active && (
                              <span className="ingress-av-check" aria-hidden="true">
                                <Check size={8} strokeWidth={3} />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
              <div className="inset-div" />
              <div className="inset-row">
                <span className="inset-label">{L("可选 HMAC-SHA256 密钥", "Optional HMAC-SHA256 secret")}</span>
                <div className="ingress-hmac-cell">
                  <input
                    type="password"
                    className="ingress-inset-input"
                    value={draft.hmacSecret}
                    onChange={(e) =>
                      setDraft({ ...draft, hmacSecret: e.target.value, clearHmac: false })
                    }
                    placeholder={
                      !isNew && src?.hasHmacSecret && !draft.clearHmac
                        ? L("已配置（留空保持不变）", "Configured (leave blank to keep)")
                        : L("留空则仅用 Bearer Token", "Leave blank for Bearer token only")
                    }
                  />
                  {!isNew && src?.hasHmacSecret && !draft.clearHmac && !draft.hmacSecret && (
                    <button
                      type="button"
                      className="ingress-clear-link"
                      onClick={() => setDraft({ ...draft, clearHmac: true })}
                    >
                      {L("清除", "Clear")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="member-detail-foot">
            {!isNew && src ? (
              confirmDelete ? (
                <div className="ingress-inline-confirm">
                  <span>{L("删除后外部请求将返回 404", "Incoming requests will return 404 after deletion")}</span>
                  <button
                    type="button"
                    className="btn danger btn-sm"
                    onClick={() => void handleDelete(src)}
                  >
                    {L("确认删除", "Confirm delete")}
                  </button>
                  <button
                    type="button"
                    className="btn ghost btn-sm"
                    onClick={() => setConfirmDelete(false)}
                  >
                    {L("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn ghost btn-sm ingress-del-btn"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} />
                  <span>{L("删除收件口", "Delete ingress")}</span>
                </button>
              )
            ) : (
              <button type="button" className="btn ghost" onClick={backToList}>
                {L("取消", "Cancel")}
              </button>
            )}

            <div className="ingress-inline-actions">
              {savedNotice && <span className="ingress-saved-msg">{savedNotice}</span>}
              {isNew ? (
                <button
                  type="button"
                  className="btn primary"
                  disabled={submitting}
                  onClick={() => void handleCreate()}
                >
                  {submitting ? L("创建中...", "Creating…") : L("创建并生成 Token", "Create & generate token")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={!isDetailDirty || submitting}
                  onClick={() => void handleSave()}
                >
                  {submitting ? L("保存中...", "Saving…") : L("保存修改", "Save changes")}
                </button>
              )}
            </div>
          </div>
        </div>
      </>
    );
  }

  // Primary List View (Option B)
  return (
    <>
      <div className="settings-head">
        <span>{L("外部事件收件口", "Event Ingress")}</span>
        <div className="ingress-inline-actions">
          {sources.length > 0 && (
            <button type="button" className="btn primary" onClick={openNew}>
              <Plus size={14} />
              <span>{L("新建收件口", "New ingress")}</span>
            </button>
          )}
          <button type="button" className="icon-btn" title={L("关闭", "Close")} onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="ingress-wrap">
        <div className="ingress-scroll">
          {err && (
            <div className="msg-error" style={{ marginLeft: 0 }}>
              {err}
            </div>
          )}

          {renderTokenBanner()}

          {loading ? (
            <div className="ingress-loading">{L("加载中...", "Loading…")}</div>
          ) : sources.length === 0 ? (
            <div className="ingress-empty-stage">
              <div className="ingress-empty-icon">
                <Webhook size={20} />
              </div>
              <div className="ingress-empty-title">{L("还没有外部 HTTP 收件口", "No HTTP event ingresses yet")}</div>
              <div className="ingress-empty-desc">
                {L(
                  "为 GitHub、监控告警或第三方服务创建独立收件口，支持独立鉴权、幂等去重与唤醒限流。",
                  "Create isolated endpoints for GitHub, alerts, or third-party webhooks with per-source auth, deduplication, and wake rate limits.",
                )}
              </div>
              <button type="button" className="btn primary" onClick={openNew}>
                <Plus size={14} />
                <span>{L("新建收件口", "New ingress")}</span>
              </button>
              <div className="ingress-empty-foot">
                {L("对外暴露反代时只需转发", "When exposing via reverse proxy, only forward")}{" "}
                <code>/api/v1/ingest/*</code>
              </div>
            </div>
          ) : (
            <>
              <div className="inset-group ingress-list-group">
                {sources.map((src, idx) => {
                  const mm = modeMeta[src.defaultMode];
                  const projName = projects.find((p) => p.id === src.defaultProjectId)?.name;
                  const targetAgents = (src.defaultTargets ?? [])
                    .map((id) => agents.find((a) => a.id === id))
                    .filter((a): a is Agent => Boolean(a));
                  return (
                    <div key={src.id}>
                      {idx > 0 && <div className="inset-div" />}
                      <div
                        className={`ingress-list-row${src.enabled ? "" : " is-dim"}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => openDetail(src)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openDetail(src);
                          }
                        }}
                      >
                        <div className="ingress-row-main">
                          <div className="ingress-row-top">
                            <span className={`ingress-dot${src.enabled ? "" : " is-off"}`} />
                            <span className="ingress-row-name">{src.name}</span>
                            <span className={`ingress-mode-pill is-${mm.cls}`}>{mm.short}</span>
                            {targetAgents.length > 0 && (
                              <span
                                className="ingress-row-avatars"
                                title={L(
                                  `默认唤醒：${targetAgents.map((a) => a.displayName).join("、")}`,
                                  `Default wake: ${targetAgents.map((a) => a.displayName).join(", ")}`,
                                )}
                              >
                                {targetAgents.map((a) => (
                                  <span key={a.id} className="ingress-row-av">
                                    <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                                  </span>
                                ))}
                              </span>
                            )}
                            {src.hasHmacSecret && <span className="ingress-micro-tag">HMAC</span>}
                          </div>
                          <div className="ingress-row-meta">
                            <code>/api/v1/ingest/{src.id}</code>
                            {projName && <span>· {projName}</span>}
                            <span>
                              ·{" "}
                              {src.maxWakesPerHour < 0
                                ? L("不限频", "Unlimited")
                                : L(`${src.maxWakesPerHour} 次/时`, `${src.maxWakesPerHour}/hr`)}
                            </span>
                            <span>· {formatLastEvent(src.lastEventAt, resolvedLocale)}</span>
                          </div>
                        </div>

                        <div
                          className="ingress-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="icon-btn"
                            title={L("复制 Webhook URL", "Copy webhook URL")}
                            onClick={() => copyText(`url:${src.id}`, endpointOf(src.id))}
                          >
                            {copiedKey === `url:${src.id}` ? (
                              <Check size={13} />
                            ) : (
                              <Copy size={13} />
                            )}
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title={L("复制 curl 示例", "Copy curl example")}
                            onClick={() => copyText(`curl:${src.id}`, curlOf(src))}
                          >
                            {copiedKey === `curl:${src.id}` ? (
                              <Check size={13} />
                            ) : (
                              <Terminal size={13} />
                            )}
                          </button>
                          <span className="ingress-row-chev">
                            <ChevronRight size={15} />
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="ingress-list-foot">
                <span>
                  {L(
                    `共 ${sources.length} 个收件口 · 点击任意项编辑路由规则与凭证`,
                    `${sources.length} ingress(es) · Click any item to edit routing & credentials`,
                  )}
                </span>
                <span>
                  {L("反代转发", "Reverse proxy")} <code>/api/v1/ingest/*</code>
                </span>
              </div>
            </>
          )}
        </div>

        {/* Quiet bottom-docked Local CLI strip */}
        <div className="ingress-cli-dock">
          <div className="ingress-cli-dock-row">
            <div className="ingress-cli-dock-left">
              <Terminal size={14} className="ingress-cli-ico" />
              <span className="ingress-cli-title">{L("本机 CLI 免配置", "Zero-config local CLI")}</span>
              <code className="ingress-cli-inline">{localCliExample}</code>
            </div>
            <div className="ingress-inline-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => copyText("cli-example", localCliExample)}
              >
                {copiedKey === "cli-example" ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedKey === "cli-example" ? L("已复制", "Copied") : L("复制命令", "Copy command")}</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                title={cliExpanded ? L("收起示例", "Collapse example") : L("展开示例", "Expand example")}
                onClick={() => setCliExpanded((v) => !v)}
              >
                {cliExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            </div>
          </div>

          {cliExpanded && (
            <div className="ingress-cli-expand">
              <pre className="ingress-cli-pre">{localCliExample}</pre>
              <div className="ingress-cli-note">
                {L(
                  "本机脚本或 Cron 直接运行即可投递事件，无需预先创建收件口或填写 Token。",
                  "Local scripts and cron jobs can emit events directly without creating an ingress or token.",
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
