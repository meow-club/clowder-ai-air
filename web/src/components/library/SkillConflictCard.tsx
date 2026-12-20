import { AlertTriangle, ChevronDown, ChevronUp, X } from "lucide-react";
import type { LibraryProblem, LibraryTargetInfo } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon } from "../LibraryAgentIcons";
import { libraryProblemKey, libraryProblemTargetAgents } from "./helpers";

export interface SkillConflictGroup {
  skillName: string;
  items: LibraryProblem[];
}

interface SkillConflictCardProps {
  group: SkillConflictGroup;
  targetById: Map<string, LibraryTargetInfo>;
  selectedKeys: string[];
  failedKeys: string[];
  takeoverMsg?: string;
  pathsOpen: boolean;
  isAllAgents: boolean;
  backupPath: string;
  busy: boolean;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onToggleItem: (key: string) => void;
  onToggleAll: () => void;
  onTogglePaths: () => void;
  onTakeover: (selectedItems: LibraryProblem[]) => void;
  onStopDistribute: (selectedItems: LibraryProblem[]) => void;
}

function ConflictTargetChips({
  items,
  targetById,
  selectedKeys,
  busy,
  onToggleItem,
  formatAgentsLabel,
}: {
  items: LibraryProblem[];
  targetById: Map<string, LibraryTargetInfo>;
  selectedKeys: string[];
  busy: boolean;
  onToggleItem: (key: string) => void;
  formatAgentsLabel: (ids: string[]) => string;
}) {
  return (
    <div className="lib-banner-choices">
      {items.map((p) => {
        const key = libraryProblemKey(p);
        const ids = libraryProblemTargetAgents(p);
        return (
          <label key={key} className="lib-conflict-chip">
            <input
              type="checkbox"
              checked={selectedKeys.includes(key)}
              disabled={busy}
              onChange={() => onToggleItem(key)}
            />
            {ids.map((id) => {
              const target = targetById.get(id);
              return (
                <AgentBrandIcon
                  key={id}
                  id={id}
                  name={target?.name ?? id}
                  iconUrl={target?.iconUrl}
                  size={14}
                />
              );
            })}
            <span>{formatAgentsLabel(ids)}</span>
          </label>
        );
      })}
    </div>
  );
}

function ConflictCardHints({
  backupPath,
  isAllAgents,
}: {
  backupPath: string;
  isAllAgents: boolean;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="lib-conflict-hint">
        {L("覆盖前备份到 ", "Back up to ")}
        <code>{backupPath}</code>
        {L(
          "，再用库内版本替换。以后由猫咖同步更新或移除。",
          " before replacing with the library version. Managed by Clowder afterwards.",
        )}
      </div>
      <div className="lib-conflict-hint">
        {L("停止分发会保留本地目录。", "Stopping distribution keeps local directories.")}
        {isAllAgents
          ? L(
              "「全部」将转为固定选择，后续新增 CLI 不再自动加入。",
              ' "All" will switch to a fixed selection; future CLIs won\'t be added automatically.',
            )
          : ""}
      </div>
    </>
  );
}

function ConflictPathsAndErrors({
  items,
  failedItems,
  pathsOpen,
  formatAgentsLabel,
}: {
  items: LibraryProblem[];
  failedItems: LibraryProblem[];
  pathsOpen: boolean;
  formatAgentsLabel: (ids: string[]) => string;
}) {
  const { L } = useI18n();
  return (
    <>
      {pathsOpen && (
        <div className="lib-conflict-paths">
          {items.map((p) => (
            <div key={libraryProblemKey(p)} className="lib-conflict-path">
              <span className="lib-conflict-path-agent">
                {formatAgentsLabel(libraryProblemTargetAgents(p))}
              </span>
              <code>{p.path || p.error}</code>
            </div>
          ))}
        </div>
      )}
      {failedItems.length > 0 && (
        <details className="lib-conflict-details">
          <summary>{L("错误详情", "Error details")}</summary>
          {failedItems.map((p) => (
            <code key={libraryProblemKey(p)}>
              {formatAgentsLabel(libraryProblemTargetAgents(p))}: {p.error}
            </code>
          ))}
        </details>
      )}
    </>
  );
}

export function SkillConflictCard({
  group,
  targetById,
  selectedKeys,
  failedKeys,
  takeoverMsg,
  pathsOpen,
  isAllAgents,
  backupPath,
  busy,
  bannerRef,
  onDismiss,
  onToggleItem,
  onToggleAll,
  onTogglePaths,
  onTakeover,
  onStopDistribute,
}: SkillConflictCardProps) {
  const { L } = useI18n();
  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");
  const selectedItems = group.items.filter((p) =>
    selectedKeys.includes(libraryProblemKey(p)),
  );
  const failedKeySet = new Set(failedKeys);
  const failedItems = group.items.filter((p) => failedKeySet.has(libraryProblemKey(p)));
  const hasFailureHint = failedItems.length > 0;

  return (
    <section
      ref={bannerRef}
      className="lib-banner is-warn is-stack lib-conflict-card"
      tabIndex={-1}
    >
      <div className="lib-banner-line lib-banner-head">
        <AlertTriangle size={14} className="lib-warn-icon" />
        <b>
          {hasFailureHint
            ? L(
                `${group.skillName} 有 ${failedItems.length} 项接管未完成`,
                `${group.skillName} has ${failedItems.length} failed takeover(s)`,
              )
            : L(
                `${group.skillName} 在 ${group.items.length} 个 CLI 中已有同名技能`,
                `${group.skillName} already exists in ${group.items.length} CLI(s)`,
              )}
        </b>
        <button
          type="button"
          className="lib-icon-btn"
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={13} />
        </button>
      </div>

      <div className="lib-conflict-desc">
        {takeoverMsg
          ? takeoverMsg
          : hasFailureHint
            ? L(
                "部分目标备份或替换未完成，原文件已保留，可排除问题后重试。",
                "Some targets failed to back up or replace. Original files are kept.",
              )
            : L(
                "这些目录由你自行管理，猫咖已跳过同步。原文件已保留。",
                "These directories are self-managed, so Clowder skipped syncing. Original files are kept.",
              )}
      </div>

      <ConflictTargetChips
        items={group.items}
        targetById={targetById}
        selectedKeys={selectedKeys}
        busy={busy}
        onToggleItem={onToggleItem}
        formatAgentsLabel={formatAgentsLabel}
      />

      <div className="lib-banner-line lib-conflict-links">
        {group.items.length > 1 && (
          <button
            type="button"
            className="lib-conflict-link"
            disabled={busy}
            onClick={onToggleAll}
          >
            {selectedKeys.length === group.items.length
              ? L("取消全选", "Clear all")
              : L("全选", "Select all")}
          </button>
        )}
        <button
          type="button"
          className="lib-conflict-link is-muted"
          onClick={onTogglePaths}
        >
          {pathsOpen ? L("收起路径", "Hide paths") : L("查看路径", "Show paths")}
          {pathsOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      </div>

      <ConflictPathsAndErrors
        items={group.items}
        failedItems={failedItems}
        pathsOpen={pathsOpen}
        formatAgentsLabel={formatAgentsLabel}
      />

      <ConflictCardHints backupPath={backupPath} isAllAgents={isAllAgents} />

      <div className="lib-banner-line lib-conflict-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || selectedItems.length === 0}
          onClick={() => onTakeover(selectedItems)}
        >
          {L("备份并覆盖", "Back up & overwrite")}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy || selectedItems.length === 0}
          onClick={() => onStopDistribute(selectedItems)}
        >
          {L("停止分发", "Stop distributing")}
        </button>
        <span className="lib-conflict-count">
          {L(
            `已选 ${selectedItems.length} / ${group.items.length}`,
            `Selected ${selectedItems.length} / ${group.items.length}`,
          )}
        </span>
      </div>
    </section>
  );
}
