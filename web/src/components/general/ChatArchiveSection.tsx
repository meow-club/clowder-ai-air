import { Archive } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, type TopicAutoArchiveStatus } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { ReplyFoldMode } from "../../lib/messageFold";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { NumberField } from "../NumberField";

export interface ChatArchiveSectionProps {
  replyFoldMode: ReplyFoldMode;
  onChangeReplyFoldMode: (mode: ReplyFoldMode) => void;
}

export function ChatArchiveSection({ replyFoldMode, onChangeReplyFoldMode }: ChatArchiveSectionProps) {
  const { t, L } = useI18n();
  const autoArchiveDayPresets = useMemo(
    () => [
      { value: 30, label: L("30 天", "30 days"), sub: L("1 个月", "1 month") },
      { value: 90, label: L("90 天", "90 days"), sub: L("3 个月", "3 months") },
      { value: 120, label: L("120 天", "120 days"), sub: L("默认", "Default") },
      { value: 180, label: L("180 天", "180 days"), sub: L("半年", "6 months") },
    ],
    [L],
  );

  const cachedAutoArchive = getCached<TopicAutoArchiveStatus>(VIEW_CACHE_KEYS.autoArchive);
  const [autoArchive, setAutoArchive] = useState<TopicAutoArchiveStatus>(
    () =>
      cachedAutoArchive ?? {
        enabled: true,
        days: 120,
        eligibleCount: 0,
      },
  );
  const [autoArchiveLoaded, setAutoArchiveLoaded] = useState(Boolean(cachedAutoArchive));
  const [autoArchiveSaving, setAutoArchiveSaving] = useState(false);
  const [autoArchiveRunning, setAutoArchiveRunning] = useState(false);
  const [autoArchiveFeedback, setAutoArchiveFeedback] = useState("");

  useEffect(() => {
    let cancelled = false;
    void fetchCached(VIEW_CACHE_KEYS.autoArchive, () => api.getTopicAutoArchive())
      .then((res) => {
        if (cancelled) return;
        setAutoArchive(res);
        setAutoArchiveLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setAutoArchiveLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveAutoArchiveConfig = async (next: { enabled: boolean; days: number }) => {
    const prev = autoArchive;
    const clampedDays = Math.max(1, Math.min(3650, Math.round(next.days)));
    setAutoArchiveSaving(true);
    setAutoArchiveFeedback("");
    try {
      const saved = await api.saveTopicAutoArchive({
        enabled: next.enabled,
        days: clampedDays,
      });
      setCached(VIEW_CACHE_KEYS.autoArchive, saved);
      setAutoArchive(saved);
    } catch (err) {
      setAutoArchive(prev);
      setAutoArchiveFeedback(
        err instanceof Error
          ? err.message
          : L("保存自动归档配置失败", "Failed to save auto-archive settings"),
      );
    } finally {
      setAutoArchiveSaving(false);
    }
  };

  const handleRunAutoArchiveNow = async () => {
    setAutoArchiveRunning(true);
    setAutoArchiveFeedback("");
    try {
      const res = await api.runTopicAutoArchive();
      setAutoArchive((prev) => {
        const next = { ...prev, eligibleCount: res.eligibleCount };
        setCached(VIEW_CACHE_KEYS.autoArchive, next);
        return next;
      });
      setAutoArchiveFeedback(
        res.archivedCount > 0
          ? L(
              `已归档 ${res.archivedCount} 个闲置话题（可在搜索「已归档」查看）`,
              `Archived ${res.archivedCount} idle topic(s) (view under Archived in Search)`,
            )
          : L("当前没有符合条件的闲置话题", "No idle topics qualify right now"),
      );
    } catch (err) {
      setAutoArchiveFeedback(
        err instanceof Error ? err.message : L("执行自动归档失败", "Failed to run auto-archive"),
      );
    } finally {
      setAutoArchiveRunning(false);
    }
  };

  return (
    <>
      <div className="general-sec-head general-sec-gap">
        <span>{L("对话与归档", "Chat & Archiving")}</span>
      </div>

      <div className="inset-group">
        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "控制超长成员回复的默认显示方式（仅当前设备生效）。手动展开或收起的状态在本次打开期间跨话题保留，刷新后重置。",
              "Choose how long agent replies display by default (this device only). Manual expand/collapse states stay across topic switches until reload.",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("长回复显示", "Long replies")}</span>
              <span className="general-row-hint">
                {replyFoldMode === "expanded"
                  ? L("本机 · 默认完整展开，可在底部收起", "This device · Always expand; collapse from footer")
                  : L("本机 · 新回复首次展开，历史折叠", "This device · Expand new replies once; fold older ones")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="seg" role="group" aria-label={L("长回复显示", "Long replies")}>
              <button
                type="button"
                className={`seg-btn${replyFoldMode === "expanded" ? " is-active" : ""}`}
                aria-pressed={replyFoldMode === "expanded"}
                onClick={() => onChangeReplyFoldMode("expanded")}
              >
                <span>{L("默认展开", "Always expand")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${replyFoldMode === "first-only" ? " is-active" : ""}`}
                aria-pressed={replyFoldMode === "first-only"}
                onClick={() => onChangeReplyFoldMode("first-only")}
              >
                <span>{L("仅首次展开", "First view only")}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "全局生效：超过设定天数无新消息的话题自动移入已归档（保留消息、附件与检索，发消息可自动恢复）；自动跳过置顶、运行中、待回复与定时复用话题",
              "Applies globally: topics with no new messages beyond this window fold into Archived (history, attachments, and search stay intact; new messages wake them). Skips pinned, working, needs-reply, and scheduled topics.",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("闲置自动归档", "Auto-Archive")}</span>
              <span className="general-row-hint">
                {!autoArchiveLoaded
                  ? L("读取配置中…", "Loading settings…")
                  : autoArchive.enabled
                    ? autoArchive.eligibleCount > 0
                      ? L(
                          `全局 · 超过 ${autoArchive.days} 天收纳（当前 ${autoArchive.eligibleCount} 个已超期）`,
                          `Global · After ${autoArchive.days} idle days (${autoArchive.eligibleCount} ready)`,
                        )
                      : L(
                          `全局 · 超过 ${autoArchive.days} 天无新消息自动收纳`,
                          `Global · Archive after ${autoArchive.days} idle days`,
                        )
                    : L("全局 · 已关闭，仅手动归档", "Global · Off, manual archive only")}
              </span>
            </div>
            {autoArchiveFeedback && <div className="general-row-feedback">{autoArchiveFeedback}</div>}
          </div>
          <div className="general-row-ctrl">
            {autoArchiveLoaded && autoArchive.enabled && autoArchive.eligibleCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={autoArchiveRunning || autoArchiveSaving}
                title={L(
                  `立即归档 ${autoArchive.eligibleCount} 个已超过 ${autoArchive.days} 天未活跃的话题`,
                  `Archive ${autoArchive.eligibleCount} topic(s) idle for over ${autoArchive.days} days now`,
                )}
                onClick={() => void handleRunAutoArchiveNow()}
              >
                <Archive size={12} />
                <span>
                  {autoArchiveRunning
                    ? L("归档中…", "Archiving…")
                    : L(`立即归档 (${autoArchive.eligibleCount})`, `Archive now (${autoArchive.eligibleCount})`)}
                </span>
              </button>
            )}
            {autoArchive.enabled && (
              <NumberField
                value={autoArchive.days}
                min={1}
                max={3650}
                step={15}
                unit={t("general.archive.daysUnit")}
                variant="inset"
                size="sm"
                popTitle={L("静置天数", "Idle window")}
                rangeHint={L("1 – 3650 天", "1 – 3650 days")}
                presets={autoArchiveDayPresets}
                slider={{ min: 7, max: 365, step: 1 }}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                ariaLabel={L("静置天数", "Idle days")}
                title={L("调整自动归档静置天数（1 - 3650 天）", "Adjust auto-archive idle days (1–3650)")}
                onChange={(days) => setAutoArchive((prev) => ({ ...prev, days }))}
                onCommit={(days) => {
                  void saveAutoArchiveConfig({ enabled: autoArchive.enabled, days });
                }}
              />
            )}
            <div className="seg">
              <button
                type="button"
                className={`seg-btn${autoArchive.enabled ? " is-active" : ""}`}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                onClick={() => {
                  if (!autoArchive.enabled) {
                    void saveAutoArchiveConfig({
                      enabled: true,
                      days: autoArchive.days,
                    });
                  }
                }}
              >
                <span>{L("开启", "On")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${!autoArchive.enabled ? " is-active" : ""}`}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                onClick={() => {
                  if (autoArchive.enabled) {
                    void saveAutoArchiveConfig({
                      enabled: false,
                      days: autoArchive.days,
                    });
                  }
                }}
              >
                <span>{L("关闭", "Off")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
