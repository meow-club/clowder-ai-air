import { Check, Trash2 } from "lucide-react";
import { useEffect } from "react";
import type React from "react";
import type {
  AccountsSnapshot,
  Agent,
  CatCafePreset,
  CompanionSnapshot,
  DetectedHarness,
  Locale,
  UIStyle,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentProfilePane, hasAgentProfileContent } from "./AgentProfilePane";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import type { SettingsTab } from "../../lib/settingsTypes";
import { MemberEmptyState } from "./MemberEmptyState";
import { MemberHeroHeader } from "./MemberHeroHeader";
import { MemberListSidebar } from "./MemberListSidebar";
import { MemberRuntimeCard } from "./MemberRuntimeCard";
import type { useMembersDraft } from "./useMembersDraft";

export interface MembersPaneProps {
  members: ReturnType<typeof useMembersDraft>;
  agents: Agent[];
  companion: CompanionSnapshot | null;
  harnesses: DetectedHarness[];
  accountsSnap: AccountsSnapshot | null;
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  initialMemberId?: string;
  initialOpenRoleTemplates?: boolean;
  scanning: boolean;
  memberAddRef: React.RefObject<HTMLButtonElement | null>;
  emptyMembersLabel: string;
  addMemberLabel: string;
  memberProfileTabLabel: string;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  onAgentsChanged: () => Promise<void> | void;
  onSelectTab: (tab: SettingsTab, focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOrganizeCompanion?: () => Promise<void> | void;
  onEnableCompanionAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
}

function MemberDetailTabs({
  activeTab, memberProfileTabLabel, hasProfile, onSelectConfig, onSelectProfile,
}: {
  activeTab: "config" | "profile";
  memberProfileTabLabel: string;
  hasProfile: boolean;
  onSelectConfig: () => void;
  onSelectProfile: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="member-detail-tabs" role="tablist" aria-label={L("成员详情页签", "Member detail tabs")}>
      <button
        type="button" role="tab" aria-selected={activeTab === "config"}
        className={`member-detail-tab${activeTab === "config" ? " is-active" : ""}`}
        onClick={onSelectConfig}
      >
        <span>{L("运行配置", "Runtime")}</span>
      </button>
      <button
        type="button" role="tab" aria-selected={activeTab === "profile"}
        className={`member-detail-tab${activeTab === "profile" ? " is-active" : ""}`}
        onClick={onSelectProfile}
      >
        <span>{memberProfileTabLabel}</span>
        {hasProfile && <span className="member-detail-tab-dot" aria-hidden="true" />}
      </button>
    </div>
  );
}

function MemberDetailFooter({
  savingMember, memberNotice, onDelete,
}: {
  savingMember: boolean;
  memberNotice: string;
  onDelete: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="member-detail-foot">
      <button type="button" className="icon-btn" title={L("移除此成员", "Remove member")} onClick={onDelete}>
        <Trash2 size={14} />
      </button>
      <div className="member-autosave-meta" aria-live="polite">
        {savingMember ? (
          <span className="member-autosave-saving">{L("保存中...", "Saving...")}</span>
        ) : memberNotice ? (
          <span className="member-autosave-saved">
            <Check size={12} />
            <span>{memberNotice}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}

function MemberDetailPanel({
  draft, members, agents, companion, harnesses, accountsSnap, presets, uiStyle, resolvedLocale,
  initialOpenRoleTemplates, scanning, memberProfileTabLabel, loadHarnesses, onAgentsChanged, onSelectTab,
  onRequestHarnessLogin, onOrganizeCompanion, onEnableCompanionAutoOrganize, onOpenCompanionSettings,
}: Omit<MembersPaneProps, "initialMemberId" | "memberAddRef" | "emptyMembersLabel" | "addMemberLabel"> & {
  draft: Agent;
}) {
  const { L } = useI18n();
  const { selectedAgent } = members;
  const currentHarness = harnesses.find((h) => h.id === draft.adapter);

  return (
    <div className="member-detail">
      <div className="member-detail-scroll">
        {members.memberErr && (
          <div className="msg-error" style={{ marginLeft: 0 }}>{members.memberErr}</div>
        )}

        {selectedAgent?.runtimeUnavailable && (() => {
          const isOutdated =
            selectedAgent.runtimeUnavailableKind === "outdated_cli" ||
            currentHarness?.compatStatus === "outdated" ||
            currentHarness?.compatStatus === "incompatible";
          const isMissing =
            !isOutdated &&
            (selectedAgent.runtimeUnavailableKind === "missing_cli" || currentHarness?.installed === false);
          const targetTab: SettingsTab = isOutdated || isMissing ? "cli" : "accounts";
          const actionLabel = isOutdated
            ? L("去升级", "Upgrade")
            : isMissing
              ? L("去安装", "Install")
              : L("去配置", "Configure");
          return (
            <div className="member-unready-banner" role="status">
              <span className="member-unready-text">
                {L("已从默认成员中隐藏：", "Hidden from default members: ")}
                {selectedAgent.runtimeUnavailableReason || L("未登录或缺少有效凭证", "Not signed in or missing valid credentials")}
              </span>
              <button
                type="button" className="member-unready-action"
                onClick={() => onSelectTab(targetTab, draft.adapter)}
              >
                {actionLabel}
              </button>
            </div>
          );
        })()}

        <MemberHeroHeader
          draft={draft} aliasesText={members.aliasesText} presets={presets} uiStyle={uiStyle}
          resolvedLocale={resolvedLocale} openPop={members.openPop} setOpenPop={members.setOpenPop}
          avatarGroup={members.avatarGroup} setAvatarGroup={members.setAvatarGroup}
          isComposingRef={members.isComposingRef} updateMemberDraft={members.updateMemberDraft}
          flushPendingMemberSave={members.flushPendingMemberSave}
          onUploadAvatar={(file) => void members.handleUploadAvatar(file)}
          onResetDefaultName={() => void members.handleResetDefaultName()}
        />

        <MemberDetailTabs
          activeTab={members.memberDetailTab}
          memberProfileTabLabel={memberProfileTabLabel}
          hasProfile={hasAgentProfileContent(selectedAgent?.profile ?? draft.profile)}
          onSelectConfig={() => { members.setOpenPop("none"); members.setMemberDetailTab("config"); }}
          onSelectProfile={() => { members.flushPendingMemberSave(); members.setOpenPop("none"); members.setMemberDetailTab("profile"); }}
        />

        {members.memberDetailTab === "profile" ? (
          <AgentProfilePane
            agent={selectedAgent ?? draft} agents={agents} companion={companion}
            initialOpenRoleTemplates={initialOpenRoleTemplates}
            onProfileSaved={members.handleProfileSaved} onFeedback={members.handleProfileFeedback}
            onOrganizeNow={onOrganizeCompanion} onEnableAutoOrganize={onEnableCompanionAutoOrganize}
            onOpenCompanionSettings={onOpenCompanionSettings}
          />
        ) : (
          <MemberRuntimeCard
            draft={draft} selectedAgent={selectedAgent} aliasesText={members.aliasesText}
            harnesses={harnesses} installedHarnesses={members.installedHarnesses}
            missingHarnesses={members.missingHarnesses} accountsSnap={accountsSnap}
            openPop={members.openPop} setOpenPop={members.setOpenPop} scanning={scanning}
            isComposingRef={members.isComposingRef} updateMemberDraft={members.updateMemberDraft}
            flushPendingMemberSave={members.flushPendingMemberSave} loadHarnesses={loadHarnesses}
            onAgentsChanged={onAgentsChanged} onRequestHarnessLogin={onRequestHarnessLogin}
            onOpenAccountsTab={(adapter) => onSelectTab("accounts", adapter)}
          />
        )}
      </div>

      <MemberDetailFooter
        savingMember={members.savingMember}
        memberNotice={members.memberNotice}
        onDelete={() => void members.handleDeleteMember()}
      />
    </div>
  );
}

export function MembersPane({
  members, agents, companion, harnesses, accountsSnap, presets, uiStyle, resolvedLocale,
  initialMemberId, initialOpenRoleTemplates, scanning, memberAddRef, emptyMembersLabel, addMemberLabel,
  memberProfileTabLabel, loadHarnesses, onAgentsChanged, onSelectTab,
  onRequestHarnessLogin, onOrganizeCompanion, onEnableCompanionAutoOrganize, onOpenCompanionSettings,
}: MembersPaneProps) {
  const { draft } = members;

  useEffect(() => {
    if (initialOpenRoleTemplates) {
      members.setMemberDetailTab("profile");
    }
  }, [initialOpenRoleTemplates, initialMemberId, members.setMemberDetailTab]);

  return (
    <div className="member-split">
      <MemberListSidebar
        agents={agents} displayedAgents={members.displayedAgents} harnesses={harnesses}
        readyInstalledHarnesses={members.readyInstalledHarnesses}
        unauthInstalledHarnesses={members.unauthInstalledHarnesses}
        missingHarnesses={members.missingHarnesses}
        unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
        selectedId={members.selectedId} initialMemberId={initialMemberId}
        openPop={members.openPop} setOpenPop={members.setOpenPop} scanning={scanning}
        syncingDetected={members.syncingDetected} dragState={members.dragState}
        memberScrollRef={members.memberScrollRef} memberAddRef={memberAddRef}
        suppressClickRef={members.suppressClickRef} emptyMembersLabel={emptyMembersLabel}
        addMemberLabel={addMemberLabel} onPointerDownMember={members.handleMemberPointerDown}
        onSelectMember={members.handleSelectMember}
        onCommitOrder={(ids) => void members.commitAgentOrder(ids)}
        onSyncDetected={(adapters) => void members.handleSyncDetected(adapters)}
        onAddFromHarness={(h) => void members.handleAddFromHarness(h)}
        onRescanHarnesses={() => void loadHarnesses(true)}
      />

      {draft ? (
        <MemberDetailPanel
          draft={draft} members={members} agents={agents} companion={companion} harnesses={harnesses}
          accountsSnap={accountsSnap} presets={presets} uiStyle={uiStyle} resolvedLocale={resolvedLocale}
          initialOpenRoleTemplates={initialOpenRoleTemplates}
          scanning={scanning} memberProfileTabLabel={memberProfileTabLabel}
          loadHarnesses={loadHarnesses} onAgentsChanged={onAgentsChanged} onSelectTab={onSelectTab}
          onRequestHarnessLogin={onRequestHarnessLogin} onOrganizeCompanion={onOrganizeCompanion}
          onEnableCompanionAutoOrganize={onEnableCompanionAutoOrganize}
          onOpenCompanionSettings={onOpenCompanionSettings}
        />
      ) : (
        <MemberEmptyState
          unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
          outdatedInstalledHarnesses={members.outdatedInstalledHarnesses}
          unauthInstalledHarnesses={members.unauthInstalledHarnesses}
          unknownInstalledHarnesses={members.unknownInstalledHarnesses}
          scanning={scanning} syncingDetected={members.syncingDetected}
          scanFeedback={members.scanFeedback} memberErr={members.memberErr}
          onSyncDetected={(adapters) => void members.handleSyncDetected(adapters)}
          onRescanHarnesses={() => void loadHarnesses(true)}
          onOpenCLITools={(adapter) => onSelectTab("cli", adapter)}
          onOpenAccounts={(adapter) => onSelectTab("accounts", adapter)}
          onRequestHarnessLogin={onRequestHarnessLogin}
        />
      )}
    </div>
  );
}
