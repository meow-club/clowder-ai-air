import { useState } from "react";
import { AlertTriangle, RotateCcw, SlidersHorizontal, Sparkles } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { WorkingIndicator } from "../WorkingIndicator";
import type { Agent, MemoryDreamRun } from "../../lib/api";
import { errorText, formatMemoryDateTime } from "../memoryViewUtils";
import { MemoryStateBox } from "./MemoryItemForm";

export interface MemoryDreamsPanelProps {
  dreams: MemoryDreamRun[];
  dreamsLoading: boolean;
  dreamsErr: string | null;
  readyAgent: Agent | undefined;
  readyAgents: Agent[];
  onRetryDreams: () => void;
  onOpenSettings: () => void;
  onOpenMemberSettings?: () => void;
  onRollback: (run: MemoryDreamRun) => Promise<void>;
  onNotice: (notice: { kind: "ok" | "err"; text: string }) => void;
}

export function MemoryDreamsPanel({
  dreams,
  dreamsLoading,
  dreamsErr,
  readyAgent,
  readyAgents,
  onRetryDreams,
  onOpenSettings,
  onOpenMemberSettings,
  onRollback,
  onNotice,
}: MemoryDreamsPanelProps) {
  const { L } = useI18n();
  const [busyId, setBusyId] = useState("");

  const handleRollback = async (run: MemoryDreamRun) => {
    setBusyId(run.id);
    try {
      await onRollback(run);
      onNotice({ kind: "ok", text: L("已回滚该次整理", "Run rolled back") });
    } catch (e) {
      onNotice({ kind: "err", text: L("回滚失败：", "Rollback failed: ") + errorText(e) });
    } finally {
      setBusyId("");
    }
  };

  return (
    <div id="mem-panel-dreams" role="tabpanel" aria-labelledby="mem-tab-dreams" className="mem-panel">
      {dreamsLoading && dreams.length === 0 ? (
        <MemoryStateBox>
          <WorkingIndicator tone="inherit" size={17} />
          <span>{L("正在读取做梦日志…", "Loading dream log…")}</span>
        </MemoryStateBox>
      ) : dreamsErr && dreams.length === 0 ? (
        <MemoryStateBox error>
          <AlertTriangle size={18} />
          <span>{dreamsErr}</span>
          <button type="button" className="btn btn-sm" onClick={onRetryDreams}>
            {L("重试", "Retry")}
          </button>
        </MemoryStateBox>
      ) : dreams.length === 0 && !readyAgent ? (
        readyAgents.length === 0 && onOpenMemberSettings ? (
          <MemoryStateBox>
            <Sparkles size={20} />
            <strong>{L("还没有可用团队成员", "No team member is ready")}</strong>
            <span>
              {L(
                "先在 设置 → 团队成员 添加并准备好一只猫猫，就能整理长尾记忆。",
                "Add a cat in Settings → Team members and make sure it is ready to organize memories.",
              )}
            </span>
            <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
              <SlidersHorizontal size={13} />
              <span>{L("前往 设置 → 团队成员", "Open Settings → Team members")}</span>
            </button>
          </MemoryStateBox>
        ) : (
          <MemoryStateBox>
            <Sparkles size={20} />
            <strong>{L("还没有做梦日志", "No dream runs yet")}</strong>
            <span>{L("先选择一只可用的猫猫负责整理记忆", "Choose a ready cat to organize memories")}</span>
            <button type="button" className="btn btn-sm" onClick={onOpenSettings}>
              <SlidersHorizontal size={13} />
              <span>{L("打开设置选择猫猫", "Choose a cat in settings")}</span>
            </button>
          </MemoryStateBox>
        )
      ) : dreams.length === 0 ? (
        <MemoryStateBox>
          <Sparkles size={20} />
          <strong>{L("还没有做梦日志", "No dream runs yet")}</strong>
          <span>
            {L(
              "点击「立即整理」手动归并记忆，或在设置中开启按周期自动整理。",
              "Select Organize now to merge memories manually, or enable automatic runs in settings.",
            )}
          </span>
        </MemoryStateBox>
      ) : (
        <div className="mem-list">
          {dreams.map((run) => (
            <article key={run.id} className="mem-item">
              <div className="mem-item-head">
                <div className="mem-tags">
                  <span className="mem-tag">
                    <Sparkles size={11} />
                    {L("整理运行", "Dream run")}
                  </span>
                  {run.rolledBack && <span className="mem-tag is-muted">{L("已回滚", "Rolled back")}</span>}
                </div>
                <time className="mem-time" dateTime={run.createdAt} title={run.createdAt}>
                  {formatMemoryDateTime(run.createdAt)}
                </time>
              </div>
              <p className="mem-item-text" aria-label={L("变更摘要", "Change summary")}>
                {run.summary || L("本次整理未记录变更摘要", "No change summary recorded")}
              </p>
              {!run.rolledBack && (
                <div className="mem-item-actions">
                  <button
                    type="button"
                    className="btn btn-sm ghost danger-ghost"
                    disabled={busyId === run.id}
                    onClick={() => void handleRollback(run)}
                  >
                    <RotateCcw size={12} />
                    <span>{busyId === run.id ? L("回滚中…", "Rolling back…") : L("回滚", "Roll back")}</span>
                  </button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
