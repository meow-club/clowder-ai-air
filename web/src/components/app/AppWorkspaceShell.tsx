import type React from "react";
import { DataView } from "../DataView";
import { FriendsView } from "../FriendsView";
import { LibraryView } from "../LibraryView";
import { NavRail } from "../NavRail";
import { NewTopicDraft } from "../NewTopicDraft";
import { PaneResizer } from "../PaneResizer";
import { PluginViewFrame } from "../PluginViewFrame";
import { SchedulesView } from "../SchedulesView";
import { Sidebar } from "../Sidebar";
import { UsagePage } from "../UsagePage";
import { WorksLibrary } from "../WorksLibrary";
import { AppModals } from "./AppModals";
import { TopicWorkbenchPane } from "./TopicWorkbenchPane";
import type { useAppModals } from "../../hooks/useAppModals";
import type { useAppPreferences } from "../../hooks/useAppPreferences";
import type { useCompanionAndExtras } from "../../hooks/useCompanionAndExtras";
import type { useDesktopWindowAndBadges } from "../../hooks/useDesktopWindowAndBadges";
import type { useTopicActions } from "../../hooks/useTopicActions";
import type { useTopicStream } from "../../hooks/useTopicStream";
import type { useTopicWorkbench } from "../../hooks/useTopicWorkbench";
import type { useTopicWorktrees } from "../../hooks/useTopicWorktrees";
import type { useWorkspaceData } from "../../hooks/useWorkspaceData";
import { api, type Approval, type Topic, type Work } from "../../lib/api";
import { NEW_TOPIC_DRAFT_KEY, insertDraftInlineTokens } from "../../lib/draftStore";
import { SIDEBAR_WIDTH_SPEC, writeSavedPaneWidth } from "../../lib/paneWidth";
import { buildTopicDeepLink } from "../../lib/topicLink";

export interface AppWorkspaceShellProps {
  nav: {
    chatViewActive: boolean;
    worksOpen: boolean;
    libraryOpen: boolean;
    libraryCount: number;
    setLibraryCount: (n: number) => void;
    usageOpen: boolean;
    dataOpen: boolean;
    schedulesOpen: boolean;
    friendsOpen: boolean;
    activeSidebarSlot: { key: string; pluginId: string; entry: string; title: string } | null;
    clearPluginNav: () => void;
    inboxOpen: boolean;
    setInboxOpen: React.Dispatch<React.SetStateAction<boolean>>;
    inboxButtonRef: React.RefObject<HTMLButtonElement | null>;
    activeInboxKey: string | null;
    setActiveInboxKey: (key: string) => void;
    activeWorkId: string | null;
    activeWorkVersion: number | null;
    setActiveWork: (id: string | null, version?: number | null) => void;
    activeTopicId: string | null;
    setActiveTopicId: (id: string | null) => void;
    setCreatingNewTopic: (v: boolean) => void;
    newTopicFocusTick: number;
    newTopicPresetProject: { projectId: string | null; tick: number } | null;
    resolvingTopic: boolean;
    showDraftCanvas: boolean;
    cliUpdatableCount: number;
    customDesktopTitlebar: boolean;
    openTopicById: (id: string) => void;
    openWorkLibrary: (workId?: string | null, version?: number | null) => void;
    openLibraryView: () => void;
    openUsageView: () => void;
    openDataView: () => void;
    openLibraryMemory: () => void;
    openSchedulesView: () => void;
    openFriendsView: () => void;
    openPluginSlot: (slotKey: string) => void;
    returnToChatView: () => void;
    toggleInboxDrawer: () => void;
    startNewTopic: (projectId?: string | null) => void;
  };
  activeTopic: Topic | null;
  activeTopicWorks: Work[];
  approvalsById: Map<string, Approval>;
  onMigrationStarted: (topic: Topic) => void;
  onOpenTopic: (topicId: string) => void;
  workspace: ReturnType<typeof useWorkspaceData>;
  prefs: ReturnType<typeof useAppPreferences>;
  modals: ReturnType<typeof useAppModals>;
  extras: ReturnType<typeof useCompanionAndExtras>;
  workbench: ReturnType<typeof useTopicWorkbench>;
  stream: ReturnType<typeof useTopicStream>;
  worktrees: ReturnType<typeof useTopicWorktrees>;
  actions: ReturnType<typeof useTopicActions>;
  windowState: ReturnType<typeof useDesktopWindowAndBadges>;
}

export function AppWorkspaceShell({
  nav,
  activeTopic,
  activeTopicWorks,
  approvalsById,
  onMigrationStarted,
  onOpenTopic,
  workspace,
  prefs,
  modals,
  extras,
  workbench,
  stream,
  worktrees,
  actions,
  windowState,
}: AppWorkspaceShellProps) {
  return (
    <div className="app-shell">
      <NavRail
        chatActive={nav.chatViewActive}
        chatUnreadCount={windowState.unreadBadgeCount}
        worksActive={nav.worksOpen}
        worksCount={workspace.works.length}
        libraryActive={nav.libraryOpen}
        libraryCount={nav.libraryCount}
        usageActive={nav.usageOpen}
        dataActive={nav.dataOpen}
        dataCount={extras.commonsTableCount}
        dataLivePulse={extras.commonsJustUpdated}
        schedulesActive={nav.schedulesOpen}
        schedulesCount={workspace.schedulesActiveCount}
        schedulesRunning={workspace.schedulesRunning}
        friendsActive={nav.friendsOpen}
        friendsCount={extras.friendsSnapshot?.friends.length ?? 0}
        friendsOnlineCount={extras.friendsOnlineCount}
        activePluginKey={nav.activeSidebarSlot?.key ?? null}
        settingsOpen={modals.settingsOpen}
        cliUpdatableCount={nav.cliUpdatableCount}
        onOpenChat={nav.returnToChatView}
        onOpenWorks={() => nav.openWorkLibrary(null, null)}
        onOpenLibrary={nav.openLibraryView}
        onOpenUsage={nav.openUsageView}
        onOpenData={nav.openDataView}
        onOpenSchedules={nav.openSchedulesView}
        onOpenFriends={nav.openFriendsView}
        onOpenPluginSlot={(slot) => nav.openPluginSlot(slot.key)}
        onOpenSettings={() => {
          modals.setSettingsFocusMemberAdd(false);
          modals.setSettingsInitialTab("general");
          modals.setSettingsOpen(true);
        }}
      />

      <Sidebar
        onOpenMemberSettings={modals.openMemberSettings}
        onGroupsChanged={workspace.applyGroups}
        projects={workspace.projects}
        width={prefs.effectiveSidebarWidth}
        topics={workspace.topics}
        archivedTopics={workspace.archivedTopics}
        agents={workspace.agents}
        activeTopicId={nav.activeTopicId}
        chatViewActive={nav.chatViewActive}
        newTopicActive={nav.showDraftCanvas}
        inboxActive={nav.inboxOpen}
        inboxPendingCount={windowState.inboxPendingCount}
        inboxButtonRef={nav.inboxButtonRef}
        companion={extras.companion}
        companionTopic={
          extras.companion?.config.topicId
            ? workspace.topics.find((t) => t.id === extras.companion?.config.topicId) ?? null
            : null
        }
        onOpenCompanion={() => {
          void (async () => {
            let snap = extras.companion;
            if (!snap || !snap.config.topicId) {
              try {
                snap = await api.getCompanion();
                extras.setCompanion(snap);
              } catch {
                return;
              }
            }
            const tid = snap.config.topicId;
            if (!tid) return;
            if (!workspace.topics.some((t) => t.id === tid)) {
              await workspace.refreshTopics();
            }
            nav.openTopicById(tid);
          })();
        }}
        topicPendingCounts={windowState.topicPendingCounts}
        activeScheduleTopicIds={workspace.activeScheduleTopicIds}
        notificationsMuted={prefs.notificationPrefs.muted}
        onToggleMute={() =>
          prefs.setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))
        }
        hideTopSearchBar={nav.customDesktopTitlebar}
        newTopicButtonPosition={prefs.newTopicButtonPosition}
        onSelectTopic={nav.openTopicById}
        onToggleInbox={nav.toggleInboxDrawer}
        onNewTopic={() => nav.startNewTopic()}
        onTogglePin={async (t) => {
          const updated = await api.updateTopic(t.id, { pinned: !t.pinned });
          workspace.updateKnownTopic(updated);
          await workspace.refreshTopics();
        }}
        onRenameTopic={async (t, nextTitle) => {
          const updated = await api.updateTopic(t.id, { title: nextTitle });
          if (updated.archived) {
            workspace.setArchivedTopics((prev) =>
              prev.map((item) => (item.id === updated.id ? updated : item)),
            );
            workspace.setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
          } else {
            workspace.setTopics((prev) =>
              prev.map((item) => (item.id === updated.id ? updated : item)),
            );
          }
        }}
        onInsertTopicRef={(t) => {
          const targetDraftKey = nav.showDraftCanvas ? NEW_TOPIC_DRAFT_KEY : nav.activeTopicId;
          if (!targetDraftKey) return;
          insertDraftInlineTokens(targetDraftKey, [buildTopicDeepLink(t.id)]);
        }}
        onMarkTopicUnread={(t) => void workspace.handleMarkTopicUnread(t)}
        onMarkTopicRead={(t) => void workspace.handleMarkTopicRead(t)}
        manuallyUnreadTopicId={workspace.manuallyUnreadTopicId}
        onReorderTopics={(ids) => void actions.handleReorderTopics(ids)}
        onArchiveTopic={(t) => void actions.handleArchiveTopic(t)}
        onArchiveTagBranch={(tagPath) => void actions.handleArchiveTagBranch(tagPath)}
        onUnarchiveTopic={(t) => void actions.handleUnarchiveTopic(t.id)}
        onDeleteTopic={(t) => void actions.handleDeleteTopicPermanently(t.id)}
        onSpawnSubtopic={(src, tagPath) =>
          void actions.handleSpawnSubtopic(src, tagPath ? { tagPath } : undefined)
        }
        onNewTopicWithTag={(tagPath) => void actions.handleNewTopicWithTag(tagPath)}
        onNewTopicWithProject={(projectId) => nav.startNewTopic(projectId)}
        onOpenSearch={(q = "") => modals.openSearch(q)}
        archiveToast={actions.archiveToast}
        onUndoArchive={(topicIds) => void actions.handleUnarchiveTopicsBatch(topicIds, true)}
      />

      <PaneResizer
        side="left"
        variant="gutter"
        width={prefs.effectiveSidebarWidth}
        defaultWidth={SIDEBAR_WIDTH_SPEC.defaultWidth}
        minWidth={SIDEBAR_WIDTH_SPEC.minWidth}
        maxWidth={prefs.sidebarMaxWidth}
        label={prefs.i18nCtxValue.L("调整侧边栏宽度", "Resize sidebar")}
        onChange={(next) => {
          nav.setInboxOpen(false);
          prefs.setSidebarWidthPref(next);
        }}
        onCommit={(finalWidth) => {
          prefs.setSidebarWidthPref(writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, finalWidth));
        }}
        onReset={() => {
          prefs.setSidebarWidthPref(
            writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, SIDEBAR_WIDTH_SPEC.defaultWidth),
          );
        }}
      />

      <main
        className="main-island"
        style={{ "--reading-pref": prefs.readingWidth + "px" } as React.CSSProperties}
      >
        {nav.activeSidebarSlot ? (
          <PluginViewFrame
            mode="sidebar_nav"
            pluginId={nav.activeSidebarSlot.pluginId}
            entry={nav.activeSidebarSlot.entry}
            title={nav.activeSidebarSlot.title}
            onClose={nav.clearPluginNav}
          />
        ) : nav.friendsOpen ? (
          <FriendsView
            agents={workspace.agents}
            snapshot={extras.friendsSnapshot}
            onSnapshotChange={extras.setFriendsSnapshot}
            onOpenFriendTopic={async (deviceId) => {
              const tp = await api.ensureFriendTopic(deviceId);
              await workspace.refreshTopics();
              nav.openTopicById(tp.id);
            }}
          />
        ) : nav.schedulesOpen ? (
          <SchedulesView
            agents={workspace.agents}
            projects={workspace.projects}
            topics={workspace.topics}
            schedules={workspace.schedules}
            paseoAvailable={workspace.paseoAvailable}
            refreshRevision={workspace.schedulesRevision}
            onRefresh={workspace.refreshSchedules}
            onJumpToTopic={(topicId, msgId) => {
              nav.openTopicById(topicId);
              workbench.setSceneExpanded(false);
              if (msgId) workbench.setFocusMessageId(msgId);
            }}
          />
        ) : nav.dataOpen ? (
          <DataView
            onOpenStorage={() => {
              modals.setSettingsInitialTab("storage");
              modals.setSettingsOpen(true);
            }}
            refreshRevision={extras.commonsRevision}
            justUpdated={extras.commonsJustUpdated}
            onTableCountChange={extras.setCommonsTableCount}
            agents={workspace.agents}
            projects={workspace.projects}
            memorySettingsTick={extras.memorySettingsTick}
            onMemorySettingsConsumed={() => extras.setMemorySettingsTick(0)}
            memoryFocusTick={extras.memoryFocusTick}
            onMemoryFocusConsumed={extras.consumeMemoryFocus}
            onOpenMemberSettings={() => modals.openMemberSettings()}
          />
        ) : nav.usageOpen ? (
          <UsagePage
            quotaTarget={modals.quotaTarget}
            onQuotaLocated={() => modals.setQuotaTarget(undefined)}
            onOpenAccountSettings={(target) => {
              modals.setSettingsProvider(target);
              modals.setSettingsInitialTab("accounts");
              modals.setSettingsOpen(true);
            }}
            agents={workspace.agents}
            onJumpToTopic={(topicId, msgId) => {
              nav.openTopicById(topicId);
              workbench.setSceneExpanded(false);
              if (msgId) workbench.setFocusMessageId(msgId);
            }}
          />
        ) : nav.libraryOpen ? (
          <LibraryView
            workspaceProjects={workspace.projects}
            onSummaryChange={nav.setLibraryCount}
            agents={workspace.agents}
            onOpenMemorySettings={() => {
              extras.setMemorySettingsTick((n) => n + 1);
              nav.openLibraryMemory();
            }}
            onOpenMemory={nav.openLibraryMemory}
            onOpenWorks={() => nav.openWorkLibrary()}
            onOpenCLITools={() => {
              modals.setSettingsFocusMemberAdd(false);
              modals.setSettingsInitialTab("cli");
              modals.setSettingsOpen(true);
            }}
          />
        ) : nav.worksOpen ? (
          <WorksLibrary
            works={workspace.works}
            agents={workspace.agents}
            activeWorkId={nav.activeWorkId}
            activeWorkVersion={nav.activeWorkVersion}
            onSelectWork={(workId, version) => nav.setActiveWork(workId, version ?? null)}
            onJumpToTopic={(topicId, msgId) => {
              nav.openTopicById(topicId);
              workbench.setSceneExpanded(false);
              if (msgId) workbench.setFocusMessageId(msgId);
            }}
            onOpenPreviewPlugins={modals.openPreviewPlugins}
            onQuoteWork={actions.handleQuoteWork}
            onWorkUpdated={workspace.upsertWork}
            onWorkDeleted={workspace.removeWork}
          />
        ) : nav.resolvingTopic ? null : !nav.showDraftCanvas && activeTopic ? (
          <TopicWorkbenchPane
            activeTopic={activeTopic}
            activeTopicWorks={activeTopicWorks}
            approvalsById={approvalsById}
            workspace={workspace}
            prefs={prefs}
            modals={modals}
            extras={extras}
            workbench={workbench}
            stream={stream}
            worktrees={worktrees}
            actions={actions}
            windowState={windowState}
            openTopicById={nav.openTopicById}
            openWorkLibrary={nav.openWorkLibrary}
            onMigrationStarted={onMigrationStarted}
            onOpenTopic={onOpenTopic}
          />
        ) : (
          <NewTopicDraft
            onMigrationStarted={onMigrationStarted}
            projects={workspace.projects}
            agents={workspace.agents}
            harnesses={extras.harnesses}
            topics={workspace.topics}
            works={workspace.works}
            focusTick={nav.newTopicFocusTick}
            presetProject={nav.newTopicPresetProject}
            onRegisterProjectPath={actions.handleRegisterProjectPath}
            onAgentsChanged={workspace.refreshAgents}
            onOpenMemberSettings={() => {
              modals.setSettingsFocusMemberAdd(false);
              modals.setSettingsInitialTab("members");
              modals.setSettingsOpen(true);
            }}
            onOpenWork={(workId, version) => nav.openWorkLibrary(workId, version)}
            onOpenWorks={() => nav.openWorkLibrary(null, null)}
            onCreateAndSend={async ({
              title,
              projectId,
              leadAgentId,
              endlessMode,
              agentEfforts,
              firstMessage,
              attachmentIds,
            }) => {
              const created = await api.createTopic({
                title: title || "",
                leadAgentId,
                endlessMode,
                projectIds: projectId ? [projectId] : [],
                agentEfforts,
              });
              await api.postMessage(created.id, firstMessage, { attachmentIds });
              workspace.updateKnownTopic(created);
              nav.setCreatingNewTopic(false);
              nav.setActiveTopicId(created.id);
              await workspace.refreshTopics();
            }}
          />
        )}
      </main>

      <AppModals
        inboxOpen={nav.inboxOpen}
        onCloseInbox={() => nav.setInboxOpen(false)}
        activeTopicId={nav.activeTopicId}
        activeInboxKey={nav.activeInboxKey}
        onSetActiveInboxKey={nav.setActiveInboxKey}
        inboxButtonRef={nav.inboxButtonRef}
        customDesktopTitlebar={nav.customDesktopTitlebar}
        openTopicById={nav.openTopicById}
        openUsageView={nav.openUsageView}
        openWorkLibrary={nav.openWorkLibrary}
        onMigrationStarted={onMigrationStarted}
        workspace={workspace}
        prefs={prefs}
        modals={modals}
        extras={extras}
        workbench={workbench}
        actions={actions}
        windowState={windowState}
      />
    </div>
  );
}
