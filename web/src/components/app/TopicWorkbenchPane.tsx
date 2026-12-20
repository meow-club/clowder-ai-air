import { InboxFeedback } from "../ApprovalWorks";
import { makeFileCenterTab } from "../CenterTabViewer";
import { ChatPane } from "../ChatPane";
import { CompanionPanel } from "../CompanionPanel";
import { FileActionProvider } from "../FileContextMenu";
import { PaneResizer } from "../PaneResizer";
import { SaveWorkProvider } from "../SaveWork";
import { ScenePanel } from "../ScenePanel";
import { OpenVisualContext } from "../markdown/HtmlVisualFrame";
import { WorkbenchTabContent } from "./WorkbenchTabContent";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useDesktopWindowAndBadges } from "../../hooks/useDesktopWindowAndBadges";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicStream } from "../../hooks/useTopicStream";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useTopicWorktrees } from "../../hooks/useTopicWorktrees";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import { api, type Approval, type DeliveryMode, type Topic, type Work } from "../../lib/api";
import { supportsEmbeddedBrowser } from "../../lib/desktopBridge";
import { buildLoopMarkdownLink } from "../../lib/loopLink";
import { writeLastNewTopicLeadAgentId } from "../../lib/newTopicPrefs";
import { SCENE_OVERLAY_BREAKPOINT_PX, SCENE_WIDTH_SPEC } from "../../lib/paneWidth";
import {
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
} from "../../lib/workbenchTabs";

export interface TopicWorkbenchPaneProps {
  activeTopic: Topic;
  activeTopicWorks: Work[];
  approvalsById: Map<string, Approval>;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  stream: ReturnType<typeof useTopicStream>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  actions: ReturnType<typeof useTopicActions>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
  openTopicById: (id: string) => void;
  openWorkLibrary: (workId?: string | null, version?: number | null) => void;
  onMigrationStarted: (topic: Topic) => void;
  onOpenTopic: (topicId: string) => void;
}

export function TopicWorkbenchPane({
  activeTopic,
  activeTopicWorks,
  approvalsById,
  workspace,
  prefs,
  modals,
  extras,
  workbench,
  stream,
  worktrees,
  actions,
  windowState,
  openTopicById,
  openWorkLibrary,
  onMigrationStarted,
  onOpenTopic,
}: TopicWorkbenchPaneProps) {
  const { L } = prefs.i18nCtxValue;

  return (
    <SaveWorkProvider topicId={activeTopic.id} open={openWorkLibrary}>
      <FileActionProvider
        topicId={activeTopic.id}
        projects={activeTopic.projects}
        hostOS={prefs.hostOS}
        onOpenFileTab={(fileRef) =>
          workbench.openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
        }
        onQuoteFile={workbench.quoteInlineInChat}
        onRevealInFileTree={(absPath) => {
          workbench.setSceneExpanded(false);
          workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
            setWorkbenchSceneOpen(selectTab(curr), true),
          );
          workbench.setRevealTreeTarget((prev) => ({
            path: absPath,
            seq: (prev?.seq ?? 0) + 1,
          }));
        }}
      >
        <OpenVisualContext.Provider value={workbench.openVisualTab}>
          <InboxFeedback.Provider value={workbench.feedback}>
            <ChatPane
              readingWidth={prefs.readingWidth}
              onReadingWidth={prefs.setReadingWidth}
              replyFoldMode={prefs.replyFoldMode}
              focusComposerTick={workbench.focusComposerTick}
              topic={activeTopic}
              projects={workspace.projects}
              messages={stream.resolvedTopicMessages}
              messagesLoaded={stream.resolvedTopicMessagesLoaded}
              agents={workspace.agents}
              harnesses={extras.harnesses}
              activeAgents={stream.resolvedActiveAgents}
              activeAgentStates={stream.resolvedActiveAgentStates}
              queue={stream.topicQueue}
              onQueueChange={stream.setTopicQueue}
              sceneOpen={workbench.showCompanion ? extras.companionPanelOpen : workbench.sceneOpen}
              openWorkbenchTabCount={workbench.showCompanion ? 0 : workbench.workbenchTabs.length}
              onOpenFileTab={(fileRef) =>
                workbench.openWorkbenchTab(
                  activeTopic.id,
                  makeFileCenterTab(fileRef, activeTopic.projects),
                )
              }
              onToggleScene={() => {
                if (workbench.showCompanion) {
                  extras.setCompanionPanelOpen((v) => !v);
                  return;
                }
                workbench.setSceneExpanded(false);
                workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(curr, !curr.sceneOpen),
                );
              }}
              onOpenFilesPanel={(openAttachPicker = false) => {
                workbench.setSceneExpanded(false);
                workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(selectTab(curr), true),
                );
                if (openAttachPicker) workbench.setRefPickerOpen(true);
              }}
              onAttachRefProject={actions.handleAttachRefProject}
              onAttachRefPath={actions.handleAttachRefPath}
              onRemoveProject={actions.handleRemoveProject}
              onSetPrimaryProject={actions.handleSetPrimaryProject}
              onRenameTopic={async (title) => {
                const updated = await api.updateTopic(activeTopic.id, { title });
                workspace.updateKnownTopic(updated);
                await workspace.refreshTopics();
              }}
              onTogglePin={async () => {
                const updated = await api.updateTopic(activeTopic.id, {
                  pinned: !activeTopic.pinned,
                });
                workspace.updateKnownTopic(updated);
                await workspace.refreshTopics();
              }}
              onSetLeadAgent={async (leadAgentId) => {
                writeLastNewTopicLeadAgentId(leadAgentId);
                const updated = await api.updateTopic(activeTopic.id, { leadAgentId });
                workspace.updateKnownTopic(updated);
              }}
              onToggleEndless={async (endlessMode) => {
                const updated = await api.updateTopic(activeTopic.id, { endlessMode });
                workspace.updateKnownTopic(updated);
              }}
              onSaveEndlessGoal={async (endlessGoal) => {
                const updated = await api.updateTopic(activeTopic.id, { endlessGoal });
                workspace.updateKnownTopic(updated);
              }}
              onSetAgentEfforts={async (agentEfforts) => {
                const updated = await api.updateTopic(activeTopic.id, { agentEfforts });
                workspace.updateKnownTopic(updated);
              }}
              onSend={async (content, attachmentIds, delivery?: DeliveryMode) => {
                const res = await api.postMessage(activeTopic.id, content, {
                  attachmentIds,
                  delivery,
                });
                if (res.queue) {
                  stream.setTopicQueue(res.queue);
                }
              }}
              onResolveDecision={async (msgId, option) => {
                await api.resolveDecision(activeTopic.id, msgId, option);
              }}
              approvalsById={approvalsById}
              onResolveApproval={async (approvalId, body) => {
                const settled = await api.resolveApproval(approvalId, body);
                workspace.upsertApproval(settled);
              }}
              onCancel={async (keepQueue = false, agentId?: string) => {
                const targetAgentId = (agentId ?? "").trim();
                const remaining = targetAgentId
                  ? stream.resolvedActiveAgents.filter((id) => id !== targetAgentId)
                  : [];
                if (!targetAgentId || remaining.length === 0) {
                  workspace.suppressedStopUntilRef.current.set(activeTopic.id, Date.now() + 8000);
                }
                const res = await api.cancelTopic(activeTopic.id, {
                  keepQueue,
                  agentId: targetAgentId || undefined,
                });
                if (res.queue) {
                  stream.setTopicQueue(res.queue);
                }
              }}
              onDismissStatus={async () => {
                const updated = await api.dismissNeedsReply(activeTopic.id);
                workspace.updateKnownTopic(updated);
              }}
              onMigrationStarted={onMigrationStarted}
              onOpenMemberSettings={(tab = "members") => {
                modals.setSettingsInitialTab(tab);
                modals.setSettingsOpen(true);
              }}
              onUnarchiveTopic={async () => {
                await actions.handleUnarchiveTopic(activeTopic.id);
              }}
              onDeleteTopicPermanently={async () => {
                await actions.handleDeleteTopicPermanently(activeTopic.id);
              }}
              focusMessageId={workbench.focusMessageId}
              searchTarget={modals.searchTarget}
              onFocusMessageHandled={() => {
                modals.setSearchTarget(null);
                workbench.setFocusMessageId(null);
              }}
              onSelectTopic={openTopicById}
              works={workspace.works}
              onOpenWork={workbench.openWorkView}
              worktreeRepos={worktrees.worktreeRepos}
              worktreesLoading={worktrees.worktreesLoading}
              onRefreshWorktrees={() => worktrees.loadWorktrees(activeTopic.id, false)}
              onBrowseWorktree={(wt) => {
                const isMain = worktrees.worktreeRepos.some((r) =>
                  r.worktrees.some((w) => w.isMain && w.path === wt.path),
                );
                worktrees.setBrowseWorktree(isMain ? null : wt);
                workbench.setSceneExpanded(false);
                workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(selectTab(curr), true),
                );
              }}
              onRemoveWorktrees={worktrees.handleRemoveWorktrees}
              onRequestHarnessLogin={(req) => modals.setLoginRequest(req)}
              allTopics={workspace.topics}
              onSetTopicTags={async (tags) => {
                const updated = await api.setTopicTags(activeTopic.id, tags);
                workspace.updateKnownTopic(updated);
                await workspace.refreshTopics();
              }}
              onSpawnSubtopic={async (opts) => {
                await actions.handleSpawnSubtopic(activeTopic, opts);
              }}
              companionSnapshot={
                extras.companion && extras.companion.config.topicId === activeTopic.id
                  ? extras.companion
                  : null
              }
              onSwitchCompanionMainCat={async (agentId) => {
                const updated = await api.updateCompanionConfig({ mainAgentId: agentId });
                extras.setCompanion(updated);
                await workspace.refreshTopics();
              }}
            />
          </InboxFeedback.Provider>
        </OpenVisualContext.Provider>
        {workbench.showCompanion && extras.companion ? (
          extras.companionPanelOpen && (
            <CompanionPanel
              snapshot={extras.companion}
              agents={workspace.agents}
              width={workbench.effectiveSceneWidth}
              resizer={
                <PaneResizer
                  side="right"
                  variant="edge"
                  width={workbench.effectiveSceneWidth}
                  defaultWidth={SCENE_WIDTH_SPEC.defaultWidth}
                  minWidth={SCENE_WIDTH_SPEC.minWidth}
                  maxWidth={prefs.sceneMaxWidth}
                  label={L("调整右侧记忆与挂念面板宽度", "Resize memory & follow-ups panel")}
                  onChange={(next) => {
                    const ratio = sceneWidthRatioFromWidth(next, prefs.viewportWidth);
                    workbench.applyTopicWorkbench(
                      activeTopic.id,
                      (curr) => setBrowseWidthRatio(curr, ratio),
                      false,
                    );
                  }}
                  onCommit={(finalWidth) => {
                    const ratio = sceneWidthRatioFromWidth(finalWidth, prefs.viewportWidth);
                    workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                      setBrowseWidthRatio(curr, ratio),
                    );
                  }}
                  onReset={() => {
                    const ratio = sceneWidthRatioFromWidth(
                      SCENE_WIDTH_SPEC.defaultWidth,
                      prefs.viewportWidth,
                    );
                    workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                      setBrowseWidthRatio(curr, ratio),
                    );
                  }}
                />
              }
              focusLoopId={extras.focusCompanionLoopId}
              onFocusLoopHandled={() => extras.setFocusCompanionLoopId(null)}
              focusRhythm={extras.focusCompanionRhythm}
              onFocusRhythmHandled={() => extras.setFocusCompanionRhythm(false)}
              onOpenMemberSettings={modals.openMemberSettings}
              onOrganizeNow={extras.handleOrganizeCompanion}
              onSnapshotChange={(next) => extras.setCompanion(next)}
              onQuoteLoop={(lp) => {
                workbench.quoteInlineInChat(buildLoopMarkdownLink(lp.id, lp.title));
                if (prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
                  extras.setCompanionPanelOpen(false);
                }
              }}
              onOpenTopic={onOpenTopic}
            />
          )
        ) : (
          workbench.sceneOpen && (
            <ScenePanel
              onNewBrowser={
                supportsEmbeddedBrowser() ? () => workbench.openBrowserTab("") : undefined
              }
              workbenchTabs={workbench.workbenchTabs}
              activeWorkbenchTabId={workbench.activeWorkbenchTab?.id}
              onSelectWorkbenchTab={(id) => {
                if (!id) workbench.setSceneExpanded(false);
                workbench.selectWorkbenchTab(activeTopic.id, id);
              }}
              onPinWorkbenchTab={(id) => workbench.toggleWorkbenchTabPin(activeTopic.id, id)}
              onCloseWorkbenchTab={(id) => workbench.closeWorkbenchTab(activeTopic.id, id)}
              expanded={workbench.sceneExpanded}
              onToggleExpanded={() => workbench.setSceneExpanded((v) => !v)}
              activeTabContent={
                <WorkbenchTabContent
                  activeTopic={activeTopic}
                  activeWorkbenchTab={workbench.activeWorkbenchTab}
                  agents={workspace.agents}
                  works={workspace.works}
                  windowFixed={windowState.windowFixed}
                  approvalPin={workbench.approvalPin}
                  sourceApproval={workbench.sourceApproval}
                  workbenchByTopicRef={workbench.workbenchByTopicRef}
                  applyTopicWorkbench={workbench.applyTopicWorkbench}
                  openWorkbenchTab={workbench.openWorkbenchTab}
                  openWorkView={workbench.openWorkView}
                  openWorkLibrary={openWorkLibrary}
                  openPreviewPlugins={modals.openPreviewPlugins}
                  focusApproval={workbench.focusApproval}
                  quoteInlineInChat={workbench.quoteInlineInChat}
                  quoteInlineInChatRef={workbench.quoteInlineInChatRef}
                  quoteInChat={workbench.quoteInChat}
                />
              }
              width={workbench.effectiveSceneWidth}
              resizer={
                <PaneResizer
                  side="right"
                  variant="edge"
                  width={workbench.effectiveSceneWidth}
                  defaultWidth={
                    workbench.isViewingWorkbenchTab
                      ? prefs.comfortableReaderWidth
                      : SCENE_WIDTH_SPEC.defaultWidth
                  }
                  minWidth={SCENE_WIDTH_SPEC.minWidth}
                  maxWidth={prefs.sceneMaxWidth}
                  label={L("调整右侧工作台宽度", "Resize workbench panel")}
                  onChange={(next) => {
                    const ratio = sceneWidthRatioFromWidth(next, prefs.viewportWidth);
                    workbench.applyTopicWorkbench(
                      activeTopic.id,
                      (curr) =>
                        workbench.isViewingWorkbenchTab
                          ? setSceneWidthRatio(curr, ratio)
                          : setBrowseWidthRatio(curr, ratio),
                      false,
                    );
                  }}
                  onCommit={(finalWidth) => {
                    const ratio = sceneWidthRatioFromWidth(finalWidth, prefs.viewportWidth);
                    workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                      workbench.isViewingWorkbenchTab
                        ? setSceneWidthRatio(curr, ratio)
                        : setBrowseWidthRatio(curr, ratio),
                    );
                  }}
                  onReset={() => {
                    const resetWidth = workbench.isViewingWorkbenchTab
                      ? prefs.comfortableReaderWidth
                      : SCENE_WIDTH_SPEC.defaultWidth;
                    const ratio = sceneWidthRatioFromWidth(resetWidth, prefs.viewportWidth);
                    workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                      workbench.isViewingWorkbenchTab
                        ? setSceneWidthRatio(curr, ratio)
                        : setBrowseWidthRatio(curr, ratio),
                    );
                  }}
                />
              }
              topic={activeTopic}
              projects={workspace.projects}
              topicWorks={activeTopicWorks}
              watchClientId={stream.watchClientId}
              fsReconnectTick={stream.fsReconnectTick}
              subscribeFSTree={stream.subscribeFSTree}
              refPickerOpen={workbench.refPickerOpen}
              onRefPickerOpenChange={workbench.setRefPickerOpen}
              onAttachRefProject={actions.handleAttachRefProject}
              onAttachRefPath={actions.handleAttachRefPath}
              onRemoveProject={actions.handleRemoveProject}
              onSetPrimaryProject={actions.handleSetPrimaryProject}
              onClose={() => {
                workbench.setSceneExpanded(false);
                if (extras.companion && extras.companion.config.topicId === activeTopic.id) {
                  extras.setCompanionPanelOpen(false);
                }
                workbench.applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(curr, false),
                );
                workbench.setRefPickerOpen(false);
              }}
              revealTarget={workbench.revealTreeTarget}
              browseWorktree={worktrees.browseWorktree}
              onResetBrowseWorktree={() => worktrees.setBrowseWorktree(null)}
              onOpenFile={(fileRef) =>
                workbench.openWorkbenchTab(
                  activeTopic.id,
                  makeFileCenterTab(fileRef, activeTopic.projects),
                )
              }
              onOpenDiff={(tab) => workbench.openWorkbenchTab(activeTopic.id, tab)}
              onQuoteFile={workbench.quoteInlineInChat}
              onOpenWork={workbench.openWorkView}
            />
          )
        )}
      </FileActionProvider>
    </SaveWorkProvider>
  );
}
