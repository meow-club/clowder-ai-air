import { Check, Trash2 } from "lucide-react";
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
import { AgentProfilePane, hasAgentProfileContent } from "../AgentProfilePane";
import type { HarnessLoginRequest } from "../HarnessLoginModal";
import type { SettingsTab } from "../SettingsModal";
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

export function MembersPane({
  members,
  agents,
  companion,
  harnesses,
  accountsSnap,
  presets,
  uiStyle,
  resolvedLocale,
  initialMemberId,
  scanning,
  memberAddRef,
  emptyMembersLabel,
  addMemberLabel,
  memberProfileTabLabel,
  loadHarnesses,
  onAgentsChanged,
  onSelectTab,
  onRequestHarnessLogin,
  onOrganizeCompanion,
  onEnableCompanionAutoOrganize,
  onOpenCompanionSettings,
}: MembersPaneProps) {
  const { L } = useI18n();
  const { draft, selectedAgent } = members;
  const currentHarness = draft ? harnesses.find((h) => h.id === draft.adapter) : undefined;

  return (
    <div className="member-split">
      <MemberListSidebar
        agents={agents}
        displayedAgents={members.displayedAgents}
        harnesses={harnesses}
        readyInstalledHarnesses={members.readyInstalledHarnesses}
        unauthInstalledHarnesses={members.unauthInstalledHarnesses}
        missingHarnesses={members.missingHarnesses}
        unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
        selectedId={members.selectedId}
        initialMemberId={initialMemberId}
        openPop={members.openPop}
        setOpenPop={members.setOpenPop}
        scanning={scanning}
        syncingDetected={members.syncingDetected}
        dragState={members.dragState}
        memberScrollRef={members.memberScrollRef}
        memberAddRef={memberAddRef}
        suppressClickRef={members.suppressClickRef}
        emptyMembersLabel={emptyMembersLabel}
        addMemberLabel={addMemberLabel}
        onPointerDownMember={members.handleMemberPointerDown}
        onSelectMember={members.handleSelectMember}
        onCommitOrder={(ids) => void members.commitAgentOrder(ids)}
        onSyncDetected={(adapters) => void members.handleSyncDetected(adapters)}
        onAddFromHarness={(h) => void members.handleAddFromHarness(h)}
        onRescanHarnesses={() => void loadHarnesses(true)}
      />

      {draft ? (
        <div className="member-detail">
          <div className="member-detail-scroll">
            {members.memberErr && (
              <div className="msg-error" style={{ marginLeft: 0 }}>
                {members.memberErr}
              </div>
            )}

            {selectedAgent?.runtimeUnavailable && (
              <div className="member-unready-banner" role="status">
                <span className="member-unready-text">
                  {L("已从默认成员中隐藏：", "Hidden from default members: ")}
                  {selectedAgent.runtimeUnavailableReason ||
                    L("未登录或缺少有效凭证", "Not signed in or missing valid credentials")}
                </span>
                <button
                  type="button"
                  className="member-unready-action"
                  onClick={() =>
                    onSelectTab(currentHarness?.installed === false ? "cli" : "accounts", draft.adapter)
                  }
                >
                  {currentHarness?.installed === false ? L("去安装", "Install") : L("去配置", "Configure")}
                </button>
              </div>
            )}

            <MemberHeroHeader
              draft={draft}
              aliasesText={members.aliasesText}
              presets={presets}
              uiStyle={uiStyle}
              resolvedLocale={resolvedLocale}
              openPop={members.openPop}
              setOpenPop={members.setOpenPop}
              avatarGroup={members.avatarGroup}
              setAvatarGroup={members.setAvatarGroup}
              isComposingRef={members.isComposingRef}
              updateMemberDraft={members.updateMemberDraft}
              flushPendingMemberSave={members.flushPendingMemberSave}
              onUploadAvatar={(file) => void members.handleUploadAvatar(file)}
              onResetDefaultName={() => void members.handleResetDefaultName()}
            />

            <div
              className="member-detail-tabs"
              role="tablist"
              aria-label={L("成员详情页签", "Member detail tabs")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={members.memberDetailTab === "config"}
                className={`member-detail-tab${members.memberDetailTab === "config" ? " is-active" : ""}`}
                onClick={() => {
                  members.setOpenPop("none");
                  members.setMemberDetailTab("config");
                }}
              >
                <span>{L("运行配置", "Runtime")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={members.memberDetailTab === "profile"}
                className={`member-detail-tab${members.memberDetailTab === "profile" ? " is-active" : ""}`}
                onClick={() => {
                  members.flushPendingMemberSave();
                  members.setOpenPop("none");
                  members.setMemberDetailTab("profile");
                }}
              >
                <span>{memberProfileTabLabel}</span>
                {hasAgentProfileContent(selectedAgent?.profile ?? draft.profile) && (
                  <span className="member-detail-tab-dot" aria-hidden="true" />
                )}
              </button>
            </div>

            {members.memberDetailTab === "profile" ? (
              <AgentProfilePane
                agent={selectedAgent ?? draft}
                agents={agents}
                companion={companion}
                onProfileSaved={members.handleProfileSaved}
                onFeedback={members.handleProfileFeedback}
                onOrganizeNow={onOrganizeCompanion}
                onEnableAutoOrganize={onEnableCompanionAutoOrganize}
                onOpenCompanionSettings={onOpenCompanionSettings}
              />
            ) : (
              <MemberRuntimeCard
                draft={draft}
                selectedAgent={selectedAgent}
                aliasesText={members.aliasesText}
                harnesses={harnesses}
                installedHarnesses={members.installedHarnesses}
                missingHarnesses={members.missingHarnesses}
                accountsSnap={accountsSnap}
                openPop={members.openPop}
                setOpenPop={members.setOpenPop}
                scanning={scanning}
                isComposingRef={members.isComposingRef}
                updateMemberDraft={members.updateMemberDraft}
                flushPendingMemberSave={members.flushPendingMemberSave}
                loadHarnesses={loadHarnesses}
                onAgentsChanged={onAgentsChanged}
                onRequestHarnessLogin={onRequestHarnessLogin}
                onOpenAccountsTab={(adapter) => onSelectTab("accounts", adapter)}
              />
            )}
          </div>

          <div className="member-detail-foot">
            <button
              type="button"
              className="icon-btn"
              title={L("移除此成员", "Remove member")}
              onClick={() => void members.handleDeleteMember()}
            >
              <Trash2 size={14} />
            </button>
            <div className="member-autosave-meta" aria-live="polite">
              {members.savingMember ? (
                <span className="member-autosave-saving">{L("保存中...", "Saving...")}</span>
              ) : members.memberNotice ? (
                <span className="member-autosave-saved">
                  <Check size={12} />
                  <span>{members.memberNotice}</span>
                </span>
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <MemberEmptyState
          unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
          scanning={scanning}
          syncingDetected={members.syncingDetected}
          scanFeedback={members.scanFeedback}
          memberErr={members.memberErr}
          onSyncDetected={() => void members.handleSyncDetected()}
          onRescanHarnesses={() => void loadHarnesses(true)}
        />
      )}
    </div>
  );
}
