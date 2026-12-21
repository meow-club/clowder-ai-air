import { useMemo, type RefObject } from "react";
import type { Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { formatPinnedOriginInfo } from "../../lib/sidebarView";
import type { SidebarTopUnit } from "../../lib/topicTree";
import { SidebarTopicRow, type SidebarRowContext } from "./SidebarTopicRows";

export function SidebarPinnedSection({
  pinnedItems,
  showOriginSubtitle,
  urgentStyle,
  enableDrag,
  inFilter = false,
  hideHeader = false,
  sectionRef,
  rowCtx,
}: {
  pinnedItems: Topic[];
  showOriginSubtitle: boolean;
  urgentStyle: boolean;
  enableDrag: boolean;
  inFilter?: boolean;
  hideHeader?: boolean;
  sectionRef?: RefObject<HTMLDivElement | null>;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();

  const pinnedZoneUnits = useMemo<SidebarTopUnit[]>(
    () =>
      pinnedItems.map((tp) => ({
        key: `pin::${tp.id}`,
        kind: "topic",
        pinned: true,
        pinSortOrder: tp.sortOrder ?? 0,
        pinTopicIds: [tp.id],
        manualSortOrder: tp.sortOrder ?? 0,
        allTopicIds: [tp.id],
        latestCreatedAt: tp.createdAt || "",
        latestActivity: tp.lastActivityAt || tp.updatedAt || tp.createdAt || "",
        tieBreakId: tp.id,
        topic: tp,
        rows: [],
      })),
    [pinnedItems],
  );

  if (pinnedItems.length === 0) return null;

  const list = (
    <div className="sb-unit-list">
      {pinnedItems.map((topic, idx) => (
        <SidebarTopicRow
          key={topic.id}
          topic={topic}
          urgentStyle={urgentStyle}
          showMultiProjectHint
          pinnedOrigin={{
            ...formatPinnedOriginInfo(topic),
            showSubtitle: showOriginSubtitle,
          }}
          unitDrag={
            enableDrag
              ? {
                  zoneId: "unit:__global__:pin",
                  key: `global::pin::${topic.id}`,
                  index: idx,
                  zoneUnits: pinnedZoneUnits,
                  pinnedZone: true,
                }
              : undefined
          }
          ctx={rowCtx}
        />
      ))}
    </div>
  );

  if (hideHeader) {
    return (
      <div className="sb-pinned-section" ref={sectionRef}>
        {list}
      </div>
    );
  }

  return (
    <div
      className={inFilter ? "sb-pinned-section sb-pinned-in-filter" : "sb-section sb-pinned-section"}
      ref={sectionRef}
    >
      <div className="sb-section-head sb-pinned-head">
        <span className="sb-section-head-left">
          <span className="sb-section-head-primary">
            <span className="sb-section-head-title" title={L("置顶", "Pinned")}>
              {L("置顶", "Pinned")}
            </span>
            <span className="sb-count">{pinnedItems.length}</span>
          </span>
        </span>
      </div>
      {list}
    </div>
  );
}
