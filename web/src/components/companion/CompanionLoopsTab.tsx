import { Check, ExternalLink, MessageCircle, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, CompanionOpenLoop, CompanionSnapshot } from "../../lib/api";
import type { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  buildLoopDueOptions,
  formatLoopDueLabel,
  formatRelativeTime,
  type LoopPresetKey,
} from "./companionUtils";

interface CompanionLoopsTabProps {
  snapshot: CompanionSnapshot;
  mainAgent?: Agent;
  missingMembers: boolean;
  organizeError?: string;
  pendingLoops: CompanionOpenLoop[];
  doneLoops: CompanionOpenLoop[];
  addingLoop: boolean;
  onSetAddingLoop: (next: boolean | ((prev: boolean) => boolean)) => void;
  highlightedLoopId: string | null;
  onCreateLoop: (title: string, dueAt: string) => Promise<void>;
  onPatchLoop: (
    loop: CompanionOpenLoop,
    patch: Parameters<typeof api.updateCompanionLoop>[1],
  ) => Promise<void>;
  onDeleteLoop: (id: string) => Promise<void>;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}

export function CompanionLoopsTab({
  snapshot,
  mainAgent,
  missingMembers,
  organizeError,
  pendingLoops,
  doneLoops,
  addingLoop,
  onSetAddingLoop,
  highlightedLoopId,
  onCreateLoop,
  onPatchLoop,
  onDeleteLoop,
  onQuoteLoop,
  onOpenTopic,
}: CompanionLoopsTabProps) {
  const { L, resolvedLocale } = useI18n();
  const [qlTitle, setQlTitle] = useState("");
  const [qlPreset, setQlPreset] = useState<LoopPresetKey>("tomorrow");

  const loopDueOptions = useMemo(
    () => buildLoopDueOptions(new Date(), resolvedLocale),
    [addingLoop, resolvedLocale],
  );

  const handleCreate = async () => {
    const title = qlTitle.trim();
    if (!title) return;
    const freshOptions = buildLoopDueOptions(new Date(), resolvedLocale);
    const picked =
      freshOptions.find((o) => o.key === qlPreset) ??
      freshOptions.find((o) => o.key === "tomorrow") ??
      freshOptions[0];
    await onCreateLoop(title, picked.dueISO);
    setQlTitle("");
    onSetAddingLoop(false);
  };

  return (
    <>
      {!missingMembers && !snapshot.organizing && !organizeError && (
        <div className="comp-reflect-strip">
          <span>
            {snapshot.config.lastOrganizeSummary
              ? `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)} · ${snapshot.config.lastOrganizeSummary}`
              : snapshot.config.lastOrganizedAt
                ? L(
                    `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}整理`,
                    `Organized ${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}`,
                  )
                : L("尚未整理", "Not organized yet")}
          </span>
          <button
            type="button"
            className="comp-tiny-btn is-accent"
            onClick={() => onSetAddingLoop((v) => !v)}
          >
            <Plus size={12} />
            <span>{L("记一条", "Add")}</span>
          </button>
        </div>
      )}

      {addingLoop && (
        <div className="comp-quick-loop">
          <input
            className="comp-input"
            autoFocus
            value={qlTitle}
            placeholder={L(
              `想让${mainAgent?.displayName ?? "主猫"}惦记什么？例如：周五问我体检报告`,
              `What should ${mainAgent?.displayName ?? "Main Cat"} follow up on? e.g. Ask about checkup results Friday`,
            )}
            onChange={(e) => setQlTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleCreate();
              }
            }}
          />
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
              {loopDueOptions.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`comp-tiny-btn${qlPreset === opt.key ? " is-accent" : ""}`}
                  style={qlPreset === opt.key ? { background: "var(--blue-tint)" } : undefined}
                  onClick={() => setQlPreset(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 4 }}>
              <button
                type="button"
                className="comp-tiny-btn"
                onClick={() => onSetAddingLoop(false)}
              >
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="comp-tiny-btn is-primary"
                onClick={() => void handleCreate()}
              >
                {L("记下", "Save")}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="comp-body">
        {pendingLoops.length === 0 ? (
          <div className="comp-empty-note">
            {L(
              `暂无待跟进的挂念。平时聊到身体不适、卡壳的目标或悬着的事，${mainAgent?.displayName ?? "主猫"}会自动记在这里并在合适时机回访。`,
              `No pending follow-ups. When you mention something unresolved or worth checking back on, ${mainAgent?.displayName ?? "Main Cat"} will track it here and follow up at the right time.`,
            )}
          </div>
        ) : (
          pendingLoops.map((lp) => (
            <div
              key={lp.id}
              data-loop-id={lp.id}
              className={`comp-loop-row${highlightedLoopId === lp.id ? " is-highlighted" : ""}`}
            >
              <button
                type="button"
                className="comp-loop-check"
                title={L("标记已闭环", "Mark done")}
                aria-label={L(`标记 ${lp.title} 已闭环`, `Mark ${lp.title} as done`)}
                onClick={() => void onPatchLoop(lp, { status: "done" })}
              >
                <Check size={10} strokeWidth={3} />
              </button>
              <div className="comp-loop-main">
                <div className="comp-loop-top">
                  <span className="comp-loop-title">{lp.title}</span>
                  {formatLoopDueLabel(lp, resolvedLocale) && (
                    <span className="comp-loop-when">
                      {formatLoopDueLabel(lp, resolvedLocale)}
                    </span>
                  )}
                </div>
                {lp.desc && <div className="comp-loop-desc">{lp.desc}</div>}
                {lp.sourceTopicId && onOpenTopic && (
                  <button
                    type="button"
                    className="comp-loop-source"
                    title={L(
                      `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
                      `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
                    )}
                    onClick={() => onOpenTopic(lp.sourceTopicId!)}
                  >
                    <ExternalLink size={11} />
                    <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
                  </button>
                )}
                <div className="comp-loop-foot">
                  <button
                    type="button"
                    className="comp-tiny-btn is-accent"
                    title={L("引用到输入框继续聊", "Insert into composer to chat")}
                    onClick={() => onQuoteLoop(lp)}
                  >
                    <MessageCircle size={11} />
                    <span>{L("现在聊", "Chat now")}</span>
                  </button>
                  <button
                    type="button"
                    className="comp-tiny-btn"
                    onClick={() => {
                      const snoozeDate = new Date();
                      snoozeDate.setDate(snoozeDate.getDate() + 2);
                      snoozeDate.setHours(9, 30, 0, 0);
                      void onPatchLoop(lp, {
                        dueAt: snoozeDate.toISOString(),
                        whenLabel: "",
                      });
                    }}
                  >
                    {L("推迟", "Snooze")}
                  </button>
                  <button
                    type="button"
                    className="comp-tiny-btn is-danger"
                    onClick={() => void onDeleteLoop(lp.id)}
                  >
                    {L("删除", "Delete")}
                  </button>
                </div>
              </div>
            </div>
          ))
        )}

        {doneLoops.length > 0 && (
          <>
            <div className="comp-done-head">
              {L(`已闭环 (${doneLoops.length})`, `Done (${doneLoops.length})`)}
            </div>
            {doneLoops.map((lp) => (
              <div
                key={lp.id}
                data-loop-id={lp.id}
                className={`comp-loop-row is-done${highlightedLoopId === lp.id ? " is-highlighted" : ""}`}
              >
                <button
                  type="button"
                  className="comp-loop-check"
                  title={L("恢复挂念", "Reopen follow-up")}
                  onClick={() => void onPatchLoop(lp, { status: "pending" })}
                >
                  <Check size={10} strokeWidth={3} />
                </button>
                <div className="comp-loop-main">
                  <div className="comp-loop-top">
                    <span className="comp-loop-title">{lp.title}</span>
                  </div>
                  {lp.sourceTopicId && onOpenTopic && (
                    <button
                      type="button"
                      className="comp-loop-source"
                      title={L(
                        `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
                        `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
                      )}
                      onClick={() => onOpenTopic(lp.sourceTopicId!)}
                    >
                      <ExternalLink size={11} />
                      <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </>
        )}
      </div>
    </>
  );
}
