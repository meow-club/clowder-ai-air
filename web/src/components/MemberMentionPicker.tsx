import { AtSign, Check, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, CatCafePreset, DetectedHarness, RoutingDecision } from "../lib/api";
import { summarizeRoutingPreview } from "../lib/routingPreview";
import { findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "./AgentAvatar";
import "./MemberMentionPicker.css";

interface MemberMentionPickerProps {
  agents: Agent[];
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  draft: string;
  onDraftChange: (next: string) => void;
  onFocusInput?: () => void;
  placement?: "up" | "down";
  routingPreview?: RoutingDecision | null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripNonMentionSegments(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, " ");
}

function mentionRegex(token: string, global = false): RegExp {
  const escaped = escapeRegExp(token.trim().replace(/^@+/, ""));
  // Matches the exact token boundary semantics of internal/engine/mention.go
  return new RegExp(
    `(?<![\\p{L}\\p{N}_.])@${escaped}(?![\\p{L}\\p{N}_-])`,
    global ? "giu" : "iu",
  );
}

function agentTokens(agent: Agent, presets: CatCafePreset[]): string[] {
  const raw = [agent.name, agent.displayName, ...(agent.aliases ?? [])];
  if (!agent.customName) {
    const preset = findCatCafePreset(presets, agent.adapter);
    if (preset) {
      raw.push(
        preset.nickname,
        preset.nicknameZh ?? "",
        preset.nicknameEn ?? "",
        preset.minimalName,
        preset.adapter,
      );
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.trim().replace(/^@+/, "");
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function hasTokenMention(draft: string, token: string): boolean {
  if (!token.trim()) return false;
  return mentionRegex(token).test(stripNonMentionSegments(draft));
}

function isAgentMentioned(draft: string, agent: Agent, presets: CatCafePreset[]): boolean {
  const cleaned = stripNonMentionSegments(draft);
  return agentTokens(agent, presets).some((tok) => mentionRegex(tok).test(cleaned));
}

function removeTokensFromDraft(draft: string, tokens: string[]): string {
  let next = draft;
  for (const tok of tokens) {
    if (!tok.trim()) continue;
    next = next.replace(mentionRegex(tok, true), "");
  }
  return next.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+/, "");
}

function insertHandleIntoDraft(draft: string, handle: string): string {
  const cleanHandle = handle.trim().replace(/^@+/, "");
  if (!cleanHandle) return draft;
  if (!draft.trim()) {
    return `@${cleanHandle} `;
  }
  const leading = draft.match(/^((?:@[^\s]+\s*)+)([\s\S]*)$/);
  if (leading) {
    const prefix = leading[1].trimEnd();
    const rest = leading[2].replace(/^[ \t]+/, "");
    return rest ? `${prefix} @${cleanHandle} ${rest}` : `${prefix} @${cleanHandle} `;
  }
  return `@${cleanHandle} ${draft.replace(/^[ \t]+/, "")}`;
}

export function MemberMentionPicker({
  agents,
  harnesses = [],
  agentEfforts,
  draft,
  onDraftChange,
  onFocusInput,
  placement = "up",
  routingPreview = null,
}: MemberMentionPickerProps) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const mentionedAll = useMemo(
    () => hasTokenMention(draft, "all") || hasTokenMention(draft, "全体"),
    [draft],
  );
  const selectedAgents = useMemo(
    () => agents.filter((a) => isAgentMentioned(draft, a, presets)),
    [agents, draft, presets],
  );
  const summary = useMemo(
    () => summarizeRoutingPreview(routingPreview, agents),
    [routingPreview, agents],
  );

  if (agents.length === 0) return null;

  const hasExplicitDraft = mentionedAll || selectedAgents.length > 0;
  const isExplicit = summary.kind === "explicit" || (summary.kind === "empty" && hasExplicitDraft);
  const maxVisibleStack = 4;

  const toggleAgent = (agent: Agent) => {
    if (isAgentMentioned(draft, agent, presets)) {
      onDraftChange(removeTokensFromDraft(draft, agentTokens(agent, presets)));
    } else {
      const base = mentionedAll ? removeTokensFromDraft(draft, ["all", "全体"]) : draft;
      onDraftChange(insertHandleIntoDraft(base, agent.name));
    }
    onFocusInput?.();
  };

  const toggleAll = () => {
    if (mentionedAll) {
      onDraftChange(removeTokensFromDraft(draft, ["all", "全体"]));
    } else {
      const allTokens = agents.flatMap((a) => agentTokens(a, presets));
      const base = removeTokensFromDraft(draft, allTokens);
      onDraftChange(insertHandleIntoDraft(base, "all"));
    }
    onFocusInput?.();
  };

  const clearAll = () => {
    const allTokens = [
      "all",
      "全体",
      "topic",
      "thread",
      "本帖",
      "本话题",
      ...agents.flatMap((a) => agentTokens(a, presets)),
    ];
    onDraftChange(removeTokensFromDraft(draft, allTokens));
    onFocusInput?.();
  };

  const explicitTargets =
    summary.kind === "explicit"
      ? summary.targets
      : mentionedAll
        ? agents
        : selectedAgents;
  const displayTargets =
    summary.kind === "fallback" || summary.kind === "steer" ? summary.targets : explicitTargets;
  const stackAgents = displayTargets.slice(0, maxVisibleStack);
  const overflowCount = Math.max(0, displayTargets.length - maxVisibleStack);
  const isAllExplicit =
    isExplicit && (summary.kind === "explicit" ? summary.allSelected : mentionedAll);

  const implicitTargetIds = new Set(
    summary.kind === "fallback" || summary.kind === "steer"
      ? summary.targets.map((a) => a.id)
      : [],
  );

  const triggerTitle =
    summary.kind !== "empty"
      ? summary.tooltip
      : mentionedAll
        ? L("已呼叫：全体成员（点击调整）", "Mentioning: All members (click to change)")
        : selectedAgents.length > 0
          ? L(
              `已呼叫：${selectedAgents.map((a) => a.displayName).join("、")}（点击调整）`,
              `Mentioning: ${selectedAgents.map((a) => a.displayName).join(", ")} (click to change)`,
            )
          : L("选择要呼叫的成员", "Mention members");

  const triggerClass = [
    "mention-picker-trigger",
    open ? "is-open" : "",
    isExplicit ? "is-active" : "",
    !isExplicit && summary.kind === "steer" ? "is-steer" : "",
    !isExplicit && summary.kind === "fallback" ? "is-preview" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const targetNameLabel = (targets: Agent[], isAll: boolean) => {
    if (isAll) return L("全员", "All");
    if (targets.length === 1) return targets[0].displayName;
    return L(`${targets.length} 位`, `${targets.length}`);
  };

  return (
    <div className="mention-picker-wrap" ref={wrapRef}>
      <button
        type="button"
        className={triggerClass}
        aria-expanded={open}
        aria-haspopup="menu"
        title={triggerTitle}
        onClick={() => setOpen((v) => !v)}
      >
        {isExplicit ? (
          <>
            {isAllExplicit ? (
              <Users size={13} className="mention-picker-ico is-accent" />
            ) : (
              <AtSign size={13} className="mention-picker-ico is-accent" />
            )}
            <span className="mention-avatar-stack is-selected-stack">
              {stackAgents.map((a) => (
                <span key={a.id} className="mention-stack-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="mention-stack-more">+{overflowCount}</span>
              )}
            </span>
            <span className="mention-picker-name">
              {targetNameLabel(explicitTargets, isAllExplicit)}
            </span>
            {summary.kind === "explicit" && summary.shortTag && (
              <span className="mention-picker-meta">· {summary.shortTag}</span>
            )}
          </>
        ) : summary.kind === "steer" ? (
          <>
            <span className="mention-steer-dot" aria-hidden="true" />
            <span className="mention-picker-prefix is-steer">{L("插话", "Steer")}</span>
            <span className="mention-avatar-stack">
              {stackAgents.map((a) => (
                <span key={a.id} className="mention-stack-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="mention-stack-more">+{overflowCount}</span>
              )}
            </span>
            <span className="mention-picker-name">
              {targetNameLabel(summary.targets, false)}
            </span>
          </>
        ) : summary.kind === "fallback" ? (
          <>
            <span className="mention-picker-prefix">{L("发给", "To")}</span>
            <span className="mention-avatar-stack">
              {stackAgents.map((a) => (
                <span key={a.id} className="mention-stack-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="mention-stack-more">+{overflowCount}</span>
              )}
            </span>
            <span className="mention-picker-name">
              {targetNameLabel(summary.targets, false)}
            </span>
            {summary.shortTag && (
              <span className="mention-picker-meta">· {summary.shortTag}</span>
            )}
          </>
        ) : (
          <>
            <AtSign size={13.5} className="mention-picker-ico" />
            <span>{L("呼叫成员", "Mention")}</span>
            <span className="mention-avatar-stack" aria-hidden="true">
              {agents.slice(0, 3).map((a) => (
                <span key={a.id} className="mention-stack-item">
                  <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                </span>
              ))}
            </span>
          </>
        )}
      </button>

      {open && (
        <div
          className={`member-pop${placement === "down" ? " is-down" : " is-up"}`}
          role="menu"
          aria-label={L("选择要呼叫的成员", "Select members to mention")}
        >
          <div className="member-pop-head">
            <span>{L("选择要呼叫的成员", "Mention members")}</span>
            {hasExplicitDraft || summary.kind === "explicit" ? (
              <button
                type="button"
                className="member-pop-clear"
                onClick={clearAll}
              >
                {L("清空", "Clear")}
              </button>
            ) : (
              <span>{L("可多选", "Multi-select")}</span>
            )}
          </div>

          <div className="member-pop-list">
            {agents.map((a) => {
              const sel = isAgentMentioned(draft, a, presets);
              const isImplicitHit = !isExplicit && implicitTargetIds.has(a.id);
              const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
              return (
                <button
                  key={a.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={sel}
                  title={spec.fullText}
                  className={`member-pop-row is-member${sel ? " is-selected" : ""}`}
                  onClick={() => toggleAgent(a)}
                >
                  <span className="member-pop-left">
                    <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                    <span className="member-pop-stack">
                      <span className="member-pop-top">
                        <span className="member-pop-name">{a.displayName}</span>
                        {!sel && isImplicitHit && (
                          <span className="member-pop-default">
                            {summary.kind === "steer" ? L("实时插话", "Steer") : L("当前默认", "Default")}
                          </span>
                        )}
                      </span>
                      <span className="member-pop-sub">
                        <span className="member-pop-harness">{spec.harnessLabel}</span>
                        <span className="member-pop-x" aria-hidden="true">
                          {spec.modelShortLabel ? "×" : "·"}
                        </span>
                        <span className="member-pop-model">
                          {spec.modelShortLabel || L("默认模型", "Default model")}
                        </span>
                      </span>
                    </span>
                  </span>
                  <span className="member-pop-right">
                    {spec.effortPart && (
                      <span
                        className={`runtime-effort-kbd${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                        data-effort-tier={spec.effortTier ?? undefined}
                      >
                        {spec.effortPart}
                      </span>
                    )}
                    {sel && <Check size={13} className="member-pop-check" />}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="member-pop-sep" />

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={mentionedAll}
            className={`member-pop-row${mentionedAll ? " is-selected" : ""}`}
            onClick={toggleAll}
          >
            <span className="member-pop-left">
              <span className="member-pop-all-ico">
                <Users size={13.5} />
              </span>
              <span className="member-pop-name">{L("全体成员", "All members")}</span>
              <span className="member-pop-sub">{L("@all 并行", "@all parallel")}</span>
            </span>
            {mentionedAll && <Check size={13} className="member-pop-check" />}
          </button>
        </div>
      )}
    </div>
  );
}
