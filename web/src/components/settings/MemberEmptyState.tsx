import { Plus } from "lucide-react";
import type { DetectedHarness } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { HarnessGlyph } from "../AgentAvatar";
import { RefreshSpinner } from "../WorkingIndicator";

export interface MemberEmptyStateProps {
  unaddedInstalledHarnesses: DetectedHarness[];
  scanning: boolean;
  syncingDetected: boolean;
  scanFeedback: string;
  memberErr: string;
  onSyncDetected: () => void;
  onRescanHarnesses: () => void;
}

export function MemberEmptyState({
  unaddedInstalledHarnesses,
  scanning,
  syncingDetected,
  scanFeedback,
  memberErr,
  onSyncDetected,
  onRescanHarnesses,
}: MemberEmptyStateProps) {
  const { L } = useI18n();

  return (
    <div className="member-detail-empty">
      <div className="member-empty-onboarding">
        {unaddedInstalledHarnesses.length > 0 ? (
          <>
            <div className="member-empty-glyphs">
              {unaddedInstalledHarnesses.map((h) => (
                <span key={h.id} className="member-empty-glyph-chip" title={h.label}>
                  <HarnessGlyph adapter={h.id} size={22} />
                </span>
              ))}
            </div>
            <div className="member-empty-title">
              {L(
                `检测到 ${unaddedInstalledHarnesses.length} 个本机 CLI`,
                `Detected ${unaddedInstalledHarnesses.length} local CLI(s)`,
              )}
            </div>
            <div className="member-empty-desc">
              {L(
                "可直接预置为团队成员，模型与配置默认跟随各 CLI 自身设置。",
                "Add them as team members right away. Models and defaults follow each CLI's own settings.",
              )}
            </div>
            <div className="member-empty-actions">
              <button
                type="button"
                className="btn primary"
                disabled={syncingDetected}
                onClick={onSyncDetected}
              >
                <Plus size={14} />
                <span>
                  {syncingDetected ? L("预置中...", "Adding...") : L("一键预置全部成员", "Add all members")}
                </span>
              </button>
              <button
                type="button"
                className="btn"
                disabled={scanning || syncingDetected}
                onClick={onRescanHarnesses}
              >
                <RefreshSpinner active={scanning} size={13} />
                <span>{L("重新扫描", "Rescan")}</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="member-empty-title">
              {L("尚未检测到本机 AI CLI", "No local AI CLIs detected")}
            </div>
            <div className="member-empty-desc">
              {L(
                "安装 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI 后，点下方按钮即可自动扫描并预置团队成员。",
                "Install Claude Code, Codex, DeepSeek (dsh), or another supported CLI, then click below to scan and add members.",
              )}
            </div>
            <div className="member-empty-actions">
              <button
                type="button"
                className="btn primary"
                disabled={scanning || syncingDetected}
                onClick={onSyncDetected}
              >
                <RefreshSpinner active={scanning || syncingDetected} size={13} />
                <span>
                  {scanning || syncingDetected
                    ? L("正在扫描...", "Scanning...")
                    : L("扫描本机 CLI", "Scan local CLIs")}
                </span>
              </button>
            </div>
          </>
        )}
        {scanFeedback && <div className="member-empty-feedback">{scanFeedback}</div>}
        {memberErr && <div className="member-empty-err">{memberErr}</div>}
      </div>
    </div>
  );
}
