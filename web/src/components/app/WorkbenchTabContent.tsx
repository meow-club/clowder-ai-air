import type React from "react";
import { BrowserTabView } from "../BrowserTabView";
import { CenterTabViewer, makeFileCenterTab, makeWorkCenterTab } from "../CenterTabViewer";
import type { OpenWork } from "../MessageWorkCard";
import { WorkPreviewSurface } from "../WorkPreviewSurface";
import { HtmlVisualFrame } from "../markdown/HtmlVisualFrame";
import type { Agent, Approval, Topic, Work } from "../../lib/api";
import { formatQuickBrowserQuote } from "../../lib/externalLink";
import {
  closeTab,
  toggleTabPinned,
  upsertTab,
  type TopicWorkbench,
  type WorkbenchTab,
} from "../../lib/workbenchTabs";
import { workQuote } from "../../lib/works";

export type WorkApprovalPin = Extract<WorkbenchTab, { kind: "work" }>["approvalPin"];

export interface WorkbenchTabContentProps {
  activeTopic: Topic;
  activeWorkbenchTab: WorkbenchTab | null;
  agents: Agent[];
  works: Work[];
  windowFixed: boolean;
  approvalPin: WorkApprovalPin;
  sourceApproval: Approval | undefined;
  workbenchByTopicRef: React.RefObject<Record<string, TopicWorkbench>>;
  applyTopicWorkbench: (
    topicId: string,
    updater: (curr: TopicWorkbench) => TopicWorkbench,
    persist?: boolean,
  ) => void;
  openWorkbenchTab: (topicId: string, tab: WorkbenchTab) => void;
  openWorkView: OpenWork;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  openPreviewPlugins: (fileName: string) => void;
  focusApproval: (withNote: boolean) => void;
  quoteInlineInChat: (token: string) => void;
  quoteInlineInChatRef: React.RefObject<(token: string) => void>;
  quoteInChat: (text: string) => void;
}

export function WorkbenchTabContent({
  activeTopic,
  activeWorkbenchTab,
  agents,
  works,
  windowFixed,
  approvalPin,
  sourceApproval,
  workbenchByTopicRef,
  applyTopicWorkbench,
  openWorkbenchTab,
  openWorkView,
  openWorkLibrary,
  openPreviewPlugins,
  focusApproval,
  quoteInlineInChat,
  quoteInlineInChatRef,
  quoteInChat,
}: WorkbenchTabContentProps) {
  if (!activeWorkbenchTab) return null;

  if (activeWorkbenchTab.kind === "browser") {
    return (
      <BrowserTabView
        key={activeWorkbenchTab.id}
        tab={activeWorkbenchTab}
        windowFixed={windowFixed}
        onReleased={(id) => {
          for (const [topic, state] of Object.entries(workbenchByTopicRef.current)) {
            const tab = state.tabs.find((t) => t.id === id);
            if (tab?.kind === "browser") {
              applyTopicWorkbench(topic, (curr) =>
                closeTab(tab.pinned ? toggleTabPinned(curr, id) : curr, id),
              );
              break;
            }
          }
        }}
        onQuote={(url, title) =>
          quoteInlineInChatRef.current(formatQuickBrowserQuote(url, title))
        }
      />
    );
  }

  if (activeWorkbenchTab.kind === "work") {
    return (
      <WorkPreviewSurface
        embedded
        key={activeWorkbenchTab.id}
        workId={activeWorkbenchTab.workId}
        initialVersion={activeWorkbenchTab.version}
        initialWork={
          approvalPin ? undefined : works.find((w) => w.id === activeWorkbenchTab.workId)
        }
        fallbackRef={approvalPin?.ref}
        onReturn={sourceApproval ? () => focusApproval(false) : undefined}
        onFeedback={
          sourceApproval?.status === "pending" && sourceApproval.allowNote
            ? () => focusApproval(true)
            : undefined
        }
        agents={agents}
        onVersionChange={(version) =>
          applyTopicWorkbench(activeTopic.id, (curr) =>
            upsertTab(curr, { ...activeWorkbenchTab, version }),
          )
        }
        onOpenPreviewPlugins={openPreviewPlugins}
        onWorkResolved={
          activeWorkbenchTab.slug !== undefined
            ? undefined
            : (work, version) =>
                applyTopicWorkbench(activeTopic.id, (curr) =>
                  curr.activeTabId === activeWorkbenchTab.id
                    ? upsertTab(
                        curr,
                        makeWorkCenterTab(work, version, activeWorkbenchTab.approvalPin),
                      )
                    : curr,
                )
        }
        onOpenLibrary={openWorkLibrary}
        onOpenWork={openWorkView}
        onQuoteWork={(work, ver) => quoteInlineInChat(workQuote(work, ver.version))}
      />
    );
  }

  if (activeWorkbenchTab.kind === "visual") {
    return (
      <HtmlVisualFrame
        embedded
        key={activeWorkbenchTab.id}
        topicId={activeTopic.id}
        title={activeWorkbenchTab.title}
        html={activeWorkbenchTab.html}
        file={activeWorkbenchTab.file}
        onFillComposer={quoteInChat}
      />
    );
  }

  return (
    <CenterTabViewer
      key={activeWorkbenchTab.id}
      topicId={activeTopic.id}
      tab={activeWorkbenchTab}
      agents={agents}
      onOpenFile={(fileRef) =>
        openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
      }
      onQuoteFile={quoteInlineInChat}
      onOpenWork={openWorkView}
    />
  );
}
