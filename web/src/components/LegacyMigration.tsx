import { useEffect, useMemo, useState } from "react";
import { api, ApiError, isAgentReady, type Agent, type LegacyDetectResponse, type Topic } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import { SelectField } from "./SelectField";
import "./LegacyMigration.css";

interface Props {
  variant?: "banner" | "settings";
  agents: Agent[];
  hideWhenNoReadyAgents?: boolean;
  configureLabel?: string;
  onConfigure?: () => void;
  onOpenTopic?: (topicId: string) => void;
  onStarted: (topic: Topic) => void;
}

export function LegacyMigration({
  variant = "banner",
  agents,
  hideWhenNoReadyAgents = false,
  configureLabel,
  onConfigure,
  onOpenTopic,
  onStarted,
}: Props) {
  const { L } = useI18n();
  const isSettings = variant === "settings";
  const readyAgents = useMemo(() => agents.filter(isAgentReady), [agents]);

  const [path, setPath] = useState("");
  const [scan, setScan] = useState<{ path: string; force?: boolean }>({ path: "", force: false });
  const [result, setResult] = useState<LegacyDetectResponse | undefined>(() =>
    getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect),
  );
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [selectedLeadId, setSelectedLeadId] = useState("");
  const [busy, setBusy] = useState<"scan" | "pick" | "start" | "dismiss" | null>(() =>
    getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect) ? null : "scan",
  );
  const [error, setError] = useState("");
  const [needsAgent, setNeedsAgent] = useState(false);

  useEffect(() => {
    let active = true;
    const isDefault = scan.path === "";
    if (isDefault && !scan.force) {
      const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
      if (cached) {
        setResult(cached);
        setSelectedIdx(0);
        setError("");
        setBusy(null);
        return () => {
          active = false;
        };
      }
    }
    setBusy("scan");
    setResult(undefined);
    setSelectedIdx(0);
    setError("");
    const req = isDefault
      ? fetchCached(VIEW_CACHE_KEYS.legacyMigrationDetect, () => api.detectLegacyMigration(""), {
          force: Boolean(scan.force),
        })
      : api.detectLegacyMigration(scan.path);
    req.then(
      (data) => {
        if (active) setResult(data);
      },
      (err: Error) => {
        if (active) setError(err.message);
      },
    ).finally(() => {
      if (active) setBusy(null);
    });
    return () => {
      active = false;
    };
  }, [scan]);

  useEffect(() => {
    setNeedsAgent(false);
    setSelectedLeadId((curr) => {
      if (curr && readyAgents.some((a) => a.id === curr)) return curr;
      return readyAgents[0]?.id ?? "";
    });
  }, [readyAgents]);

  const dirty = path.trim() !== scan.path;
  const candidates = !dirty && result?.candidates ? result.candidates : [];
  const source =
    !dirty && result?.found
      ? (candidates[selectedIdx] ?? result.activeSource ?? null)
      : null;

  const canRun = readyAgents.length > 0 && !needsAgent;
  const lastTopicId = result?.lastTopicId?.trim() || "";

  if (!isSettings) {
    if (hideWhenNoReadyAgents && readyAgents.length === 0) return null;
    if (!source || result?.dismissed || lastTopicId) return null;
  }

  async function act(action: "pick" | "start" | "dismiss") {
    setBusy(action);
    setError("");
    try {
      if (action === "pick") {
        const picked = await api.pickFolder();
        if (picked.unsupported) setError(L("请直接输入目录路径。", "Enter the folder path manually."));
        if (picked.path) {
          setPath(picked.path);
          setScan({ path: picked.path, force: true });
        }
      } else if (action === "dismiss") {
        await api.dismissLegacyMigration();
        const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
        if (cached) {
          setCached(VIEW_CACHE_KEYS.legacyMigrationDetect, { ...cached, dismissed: true });
        }
        setResult((prev) => (prev ? { ...prev, dismissed: true } : undefined));
      } else if (source) {
        const { topic } = await api.startLegacyMigration({
          sourceDir: source.rootDir,
          leadAgentId: selectedLeadId || undefined,
        });
        const cached = getCached<LegacyDetectResponse>(VIEW_CACHE_KEYS.legacyMigrationDetect);
        if (cached) {
          setCached(VIEW_CACHE_KEYS.legacyMigrationDetect, {
            ...cached,
            dismissed: true,
            lastTopicId: topic.id,
          });
        }
        setResult((prev) => (prev ? { ...prev, dismissed: true, lastTopicId: topic.id } : undefined));
        onStarted(topic);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "no_ready_agent") setNeedsAgent(true);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const counts = source?.counts;
  const mcpCount = counts?.mcps ?? 0;
  const summary = counts
    ? [
        counts.cats > 0 ? L(`${counts.cats} 只猫`, `${counts.cats} ${counts.cats === 1 ? "member" : "members"}`) : "",
        counts.providers > 0 ? L(`${counts.providers} 个服务商`, `${counts.providers} ${counts.providers === 1 ? "provider" : "providers"}`) : "",
        counts.skills > 0 ? L(`${counts.skills} 个技能`, `${counts.skills} ${counts.skills === 1 ? "skill" : "skills"}`) : "",
        mcpCount > 0 ? L(`${mcpCount} 个外部 MCP`, `${mcpCount} external MCP`) : "",
        counts.memories > 0 ? L(`${counts.memories} 份记忆`, `${counts.memories} ${counts.memories === 1 ? "memory" : "memories"}`) : "",
        counts.transcripts > 0 ? L(`${counts.transcripts} 份对话记录`, `${counts.transcripts} ${counts.transcripts === 1 ? "transcript" : "transcripts"}`) : "",
      ].filter(Boolean).join(" · ")
    : "";

  const leadPicker = canRun && readyAgents.length > 0 && (
    <div className="legacy-lead-picker" role="group" aria-label={L("选择带队统筹成员", "Choose lead member")}>
      {readyAgents.map((a) => {
        const active = a.id === selectedLeadId;
        const label = a.displayName || a.name;
        return (
          <button
            key={a.id}
            type="button"
            className={`legacy-lead-btn${active ? " is-active" : ""}`}
            aria-label={L(`由 ${label} 统筹搬家`, `Lead move with ${label}`)}
            aria-pressed={active}
            title={L(`由 ${label} 统筹搬家`, `Lead move with ${label}`)}
            disabled={!!busy}
            onClick={() => setSelectedLeadId(a.id)}
          >
            <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
          </button>
        );
      })}
    </div>
  );

  if (isSettings) {
    return (
      <div className="inset-group legacy-migration-group" aria-busy={!!busy}>
        <form
          className="general-inset-row legacy-migration-scan-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) setScan({ path: path.trim(), force: true });
          }}
        >
          <span className="general-row-title">{L("旧版目录", "Legacy folder")}</span>
          <input
            className="legacy-path-input"
            aria-label={L("旧版目录", "Legacy folder")}
            placeholder={L("留空自动查找旧版目录", "Leave blank to search default folders")}
            disabled={!!busy}
            value={path}
            onChange={(e) => {
              setPath(e.target.value);
              setError("");
            }}
          />
          <div className="general-row-ctrl">
            <button className="btn btn-sm" type="button" disabled={!!busy} onClick={() => act("pick")}>
              {L("选择目录", "Choose folder")}
            </button>
            <button className="btn btn-sm" disabled={!!busy} type="submit">
              {busy === "scan" ? L("扫描中…", "Scanning…") : L("重新扫描", "Rescan")}
            </button>
          </div>
        </form>

        {candidates.length > 1 && (
          <>
            <div className="inset-div" />
            <div className="general-inset-row legacy-migration-row">
              <div className="general-row-copy">
                <div className="general-row-inline">
                  <span className="general-row-title">{L("候选目录", "Found folders")}</span>
                  <span className="general-row-hint">
                    {L(`共检测到 ${candidates.length} 个旧版目录`, `${candidates.length} legacy folders detected`)}
                  </span>
                </div>
              </div>
              <div className="general-row-ctrl legacy-candidate-ctrl">
                <SelectField
                  variant="inset"
                  ariaLabel={L("选择旧版目录", "Select legacy folder")}
                  disabled={!!busy}
                  value={String(selectedIdx)}
                  onChange={(next) => setSelectedIdx(Number(next))}
                  maxWidth={320}
                  options={candidates.map((c, idx) => ({
                    value: String(idx),
                    label: `${c.kind} · ${c.activeDir}`,
                  }))}
                />
              </div>
            </div>
          </>
        )}

        <div className="inset-div" />
        <div className="general-inset-row legacy-migration-result-row">
          {source ? (
            <>
              <div className="general-row-copy" role="status">
                <span className="general-row-title">{L("发现旧版 Clowder AI 数据", "Clowder AI data found")}</span>
                {summary && <div className="legacy-summary">{summary}</div>}
                <div className="legacy-path-meta">{source.activeDir}</div>
                {!canRun && (
                  <div className="general-row-feedback">
                    {L("搬家需要至少一位就绪成员。", "Set up a ready member to start the move.")}
                  </div>
                )}
              </div>
              <div className="legacy-result-bar">
                {leadPicker}
                <div className="legacy-actions">
                  {lastTopicId && onOpenTopic && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!!busy}
                      onClick={() => onOpenTopic(lastTopicId)}
                    >
                      {L("查看上次搬家话题", "Open last move")}
                    </button>
                  )}
                  {canRun ? (
                    <button type="button" className="btn btn-sm primary" disabled={!!busy} onClick={() => act("start")}>
                      {busy === "start"
                        ? L("创建话题中…", "Creating topic…")
                        : lastTopicId
                          ? L("重新搬家", "Move again")
                          : L("开始搬家", "Start move")}
                    </button>
                  ) : (
                    onConfigure && (
                      <button type="button" className="btn btn-sm" onClick={onConfigure}>
                        {configureLabel || L("成员设置", "Members")}
                      </button>
                    )
                  )}
                </div>
              </div>
            </>
          ) : !busy && !error ? (
            <>
              <div className="general-row-copy" role="status">
                <div className="general-row-hint">
                  {dirty
                    ? L("请重新扫描所填目录。", "Rescan to check this folder.")
                    : scan.path
                      ? L("该目录下未发现旧版数据。", "No legacy data in this folder.")
                      : L("默认目录下未发现旧版数据。", "No legacy data in the default folders.")}
                </div>
              </div>
              {lastTopicId && onOpenTopic && (
                <div className="general-row-ctrl">
                  <button type="button" className="btn btn-sm" onClick={() => onOpenTopic(lastTopicId)}>
                    {L("查看上次搬家话题", "Open last move")}
                  </button>
                </div>
              )}
            </>
          ) : busy === "scan" ? (
            <div className="general-row-copy" role="status">
              <div className="general-row-hint">{L("正在检查旧版数据…", "Checking legacy data…")}</div>
            </div>
          ) : null}
        </div>

        {error && (
          <>
            <div className="inset-div" />
            <div className="general-inset-row">
              <div className="legacy-error" role="alert">{error}</div>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="legacy-migration-banner" aria-busy={!!busy}>
      <div className="legacy-copy" role="status">
        <strong>{L("发现旧版 Clowder AI 数据", "Clowder AI data found")}</strong>
        {summary && <div className="legacy-summary">{summary}</div>}
        {!canRun && (
          <div className="legacy-summary">
            {L("搬家需要至少一位就绪成员。", "Set up a ready member to start the move.")}
          </div>
        )}
      </div>
      <div className="legacy-actions">
        {leadPicker}
        {canRun ? (
          <button type="button" className="btn btn-sm primary" disabled={!!busy} onClick={() => act("start")}>
            {busy === "start" ? L("创建话题中…", "Creating topic…") : L("开始搬家", "Start move")}
          </button>
        ) : (
          onConfigure && (
            <button type="button" className="btn btn-sm" onClick={onConfigure}>
              {configureLabel || L("成员设置", "Members")}
            </button>
          )
        )}
        <button type="button" className="btn btn-sm ghost" disabled={!!busy} onClick={() => act("dismiss")}>
          {L("暂不", "Not now")}
        </button>
      </div>
      {error && <div className="legacy-error" role="alert">{error}</div>}
    </div>
  );
}
