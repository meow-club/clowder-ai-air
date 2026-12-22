import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useRef } from "react";
import type { AccountsSnapshot, Agent, DetectedHarness } from "../../lib/api";
import { refreshHarnessesThenNotify } from "../../lib/harnessRefresh";
import { useI18n } from "../../lib/i18n";
import { supportsFast } from "../../lib/memberDraft";
import { formatEffortDefaultTag, formatEffortShort, formatEffortTooltip, resolveEffortTier, shortenModelLabel } from "../../lib/topicEffort";
import { HarnessGlyph, getHarnessInfo } from "../../ui/AgentAvatar";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import {
  ModelPickerPopover,
  getDisplayModelTitle,
  resolveHarnessModelOptions,
} from "./ModelPickerPopover";
import { MemberAccountRow } from "./MemberAccountRow";
import type { MemberPopover } from "./useMembersDraft";

export interface MemberRuntimeCardProps {
  draft: Agent;
  selectedAgent: Agent | null;
  aliasesText: string;
  harnesses: DetectedHarness[];
  installedHarnesses: DetectedHarness[];
  missingHarnesses: DetectedHarness[];
  accountsSnap: AccountsSnapshot | null;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  scanning: boolean;
  isComposingRef: React.RefObject<boolean>;
  updateMemberDraft: (nextDraft: Agent, nextAliasesText: string, immediate?: boolean) => void;
  flushPendingMemberSave: () => void;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  onAgentsChanged: () => Promise<void> | void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenAccountsTab: (adapter: string) => void;
}

function MemberHarnessRow({
  draft, aliasesText, installedHarnesses, missingHarnesses, openPop, setOpenPop, updateMemberDraft,
}: {
  draft: Agent;
  aliasesText: string;
  installedHarnesses: DetectedHarness[];
  missingHarnesses: DetectedHarness[];
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  updateMemberDraft: MemberRuntimeCardProps["updateMemberDraft"];
}) {
  const { L } = useI18n();
  return (
    <div className="inset-row" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
      <span className="inset-label">Harness</span>
      <button
        type="button"
        className={`inset-ghost-btn${openPop === "harness" ? " is-open" : ""}`}
        onClick={() => setOpenPop(openPop === "harness" ? "none" : "harness")}
      >
        <HarnessGlyph adapter={draft.adapter} size={14} />
        <span>{getHarnessInfo(draft.adapter).label}</span>
        <ChevronDown size={13} className="custom-select-caret" />
      </button>

      {openPop === "harness" && (
        <div className="custom-pop member-harness-pop">
          {installedHarnesses.length > 0 && (
            <>
              <div className="custom-pop-sec">{L("本机已安装", "Installed locally")}</div>
              {installedHarnesses.map((h) => (
                <button
                  key={h.id} type="button" className="custom-pop-item"
                  onClick={() => {
                    updateMemberDraft(
                      { ...draft, adapter: h.id, codexServiceTier: "", accountId: "", model: "", reasoningEffort: "" },
                      aliasesText, true,
                    );
                    setOpenPop("none");
                  }}
                >
                  <HarnessGlyph adapter={h.id} size={14} />
                  <span className="custom-pop-label">{h.label}</span>
                  {draft.adapter === h.id ? (
                    <Check size={13} color="var(--blue)" />
                  ) : (
                    h.version && <span className="custom-pop-meta">{h.version}</span>
                  )}
                </button>
              ))}
            </>
          )}
          {missingHarnesses.length > 0 && (
            <>
              <div className="custom-pop-div" />
              <div className="custom-pop-sec">{L("未检测到", "Not detected")}</div>
              {missingHarnesses.map((h) => (
                <div key={h.id} className="custom-pop-item is-disabled">
                  <HarnessGlyph adapter={h.id} size={14} />
                  <span className="custom-pop-label">{h.label}</span>
                  <span className="custom-pop-meta">{L("未安装", "Not installed")}</span>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function MemberModelRow({
  draft, selectedAgent, aliasesText, currentHarness, currentModelOptions,
  availableEffortLevels, defaultEffortHint, defaultModelHint, fastSupported,
  openPop, setOpenPop, scanning, updateMemberDraft, loadHarnesses, onAgentsChanged,
}: {
  draft: Agent;
  selectedAgent: Agent | null;
  aliasesText: string;
  currentHarness: DetectedHarness | undefined;
  currentModelOptions: ReturnType<typeof resolveHarnessModelOptions>;
  availableEffortLevels: string[];
  defaultEffortHint: string;
  defaultModelHint: string;
  fastSupported: boolean | undefined;
  openPop: MemberPopover;
  setOpenPop: (pop: MemberPopover) => void;
  scanning: boolean;
  updateMemberDraft: MemberRuntimeCardProps["updateMemberDraft"];
  loadHarnesses: MemberRuntimeCardProps["loadHarnesses"];
  onAgentsChanged: MemberRuntimeCardProps["onAgentsChanged"];
}) {
  const { L } = useI18n();
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const isOutdated =
    currentHarness?.compatStatus === "outdated" || currentHarness?.compatStatus === "incompatible";
  if (isOutdated) {
    return (
      <div className="inset-row">
        <span className="inset-label">{L("模型", "Model")}</span>
        <span className="inset-value-txt" style={{ color: "var(--ink-3)" }}>
          {L("升级 CLI 后加载可用模型", "Upgrade CLI to load models")}
        </span>
      </div>
    );
  }
  const missingLiveModel =
    Boolean(draft.model) &&
    currentHarness?.modelsSource === "live" &&
    currentModelOptions.length > 0 &&
    !currentModelOptions.some((o) => o.id === draft.model);
  const effortTooltip = formatEffortTooltip(draft.reasoningEffort || defaultEffortHint, !draft.reasoningEffort);
  return (
    <div className="inset-row" style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
      <span className="inset-label">
        {availableEffortLevels.length > 0 ? L("模型与强度", "Model & effort") : L("模型", "Model")}
      </span>
      <button
        ref={modelTriggerRef} type="button"
        className={`inset-ghost-btn inset-value-btn${openPop === "model" ? " is-open" : ""}`}
        title={
          draft.model
            ? missingLiveModel
              ? L(`当前 CLI 未返回模型 ${draft.model}，建议重新选模`, `Current CLI does not list model ${draft.model}; consider re-selecting`)
              : `${getDisplayModelTitle(draft.adapter, draft.model, currentModelOptions)} (${draft.model})`
            : defaultModelHint
              ? L(`CLI 默认 (${defaultModelHint})`, `CLI default (${defaultModelHint})`)
              : L("CLI 默认", "CLI default")
        }
        onClick={() => setOpenPop(openPop === "model" ? "none" : "model")}
      >
        <span className="inset-value-txt">
          {draft.model
            ? shortenModelLabel(getDisplayModelTitle(draft.adapter, draft.model, currentModelOptions))
            : defaultModelHint
              ? L(`CLI 默认 · ${shortenModelLabel(defaultModelHint)}`, `CLI default · ${shortenModelLabel(defaultModelHint)}`)
              : L("CLI 默认", "CLI default")}
        </span>
        {missingLiveModel && (
          <span className="inset-effort-tag" style={{ color: "var(--amber)" }}>
            {L("重新选模", "Re-select")}
          </span>
        )}
        {availableEffortLevels.length > 0 && (
          <span
            className="inset-effort-tag"
            title={effortTooltip}
            aria-label={effortTooltip}
            data-effort-tier={resolveEffortTier(draft.reasoningEffort || defaultEffortHint, availableEffortLevels) ?? undefined}
          >
            {draft.reasoningEffort
              ? formatEffortShort(draft.reasoningEffort)
              : formatEffortDefaultTag(defaultEffortHint)}
          </span>
        )}
        {draft.adapter === "codex" && draft.codexServiceTier && (
          <span className="inset-effort-tag">
            {draft.codexServiceTier === "default"
              ? L("标准", "Standard")
              : fastSupported === false ? L("Fast 不可用", "Fast unavailable") : "Fast"}
          </span>
        )}
        <ChevronDown size={13} className="custom-select-caret" />
      </button>

      {openPop === "model" && (
        <ModelPickerPopover
          adapter={draft.adapter} harness={currentHarness} options={currentModelOptions}
          model={draft.model} reasoningEffort={draft.reasoningEffort} serviceTier={draft.codexServiceTier}
          fastSupported={fastSupported}
          onSelectTier={(codexServiceTier) => updateMemberDraft({ ...draft, codexServiceTier }, aliasesText, true)}
          scanning={scanning} hasReadinessBanner={Boolean(selectedAgent?.runtimeUnavailable)}
          anchorRef={modelTriggerRef}
          onSelectModel={(nextModel, nextEffort, shouldClose) => {
            updateMemberDraft({ ...draft, model: nextModel, reasoningEffort: nextEffort }, aliasesText, true);
            if (shouldClose) setOpenPop("none");
          }}
          onSelectEffort={(lv) => updateMemberDraft({ ...draft, reasoningEffort: lv }, aliasesText, true)}
          onRefresh={() => void refreshHarnessesThenNotify(() => loadHarnesses(true), () => onAgentsChanged())}
          onClose={() => setOpenPop("none")}
        />
      )}
    </div>
  );
}

function MemberAdvancedDetails({
  draft, aliasesText, isComposingRef, updateMemberDraft, flushPendingMemberSave,
}: {
  draft: Agent;
  aliasesText: string;
  isComposingRef: React.RefObject<boolean>;
  updateMemberDraft: MemberRuntimeCardProps["updateMemberDraft"];
  flushPendingMemberSave: () => void;
}) {
  const { L } = useI18n();
  return (
    <details className="member-adv">
      <summary>
        <ChevronRight size={12} />
        <span>{L("高级选项（@标识 · 别名）", "Advanced (@handle · aliases)")}</span>
      </summary>
      <div className="member-adv-body">
        <div className="settings-grid-2">
          <div className="field">
            <label>{L("主 @ 标识", "Primary @ handle")}</label>
            <input
              value={draft.name}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={(e) => { isComposingRef.current = false; updateMemberDraft({ ...draft, name: e.currentTarget.value }, aliasesText); }}
              onChange={(e) => updateMemberDraft({ ...draft, name: e.target.value }, aliasesText)}
              onBlur={() => flushPendingMemberSave()}
            />
          </div>
          <div className="field">
            <label>{L("@ 别名（逗号分隔）", "@ aliases (comma-separated)")}</label>
            <input
              value={aliasesText}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={(e) => { isComposingRef.current = false; updateMemberDraft(draft, e.currentTarget.value); }}
              onChange={(e) => updateMemberDraft(draft, e.target.value)}
              onBlur={() => flushPendingMemberSave()}
              placeholder={L("留空即可；可填额外外号", "Optional extra nicknames")}
            />
          </div>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.89286rem", cursor: "pointer" }}>
          <input
            type="checkbox" checked={draft.available}
            onChange={(e) => updateMemberDraft({ ...draft, available: e.target.checked }, aliasesText, true)}
          />
          <span>{L("启用此成员", "Enable this member")}</span>
        </label>
      </div>
    </details>
  );
}

export function MemberRuntimeCard({
  draft, selectedAgent, aliasesText, harnesses, installedHarnesses, missingHarnesses,
  accountsSnap, openPop, setOpenPop, scanning, isComposingRef, updateMemberDraft,
  flushPendingMemberSave, loadHarnesses, onAgentsChanged, onRequestHarnessLogin, onOpenAccountsTab,
}: MemberRuntimeCardProps) {
  const currentHarness = useMemo(() => harnesses.find((h) => h.id === draft.adapter), [harnesses, draft.adapter]);
  const currentModelOptions = useMemo(() => resolveHarnessModelOptions(currentHarness, draft.adapter), [currentHarness, draft.adapter]);
  const selectedModelOption = useMemo(
    () => (draft.model ? currentModelOptions.find((m) => m.id === draft.model) ?? null : null),
    [currentModelOptions, draft.model],
  );
  const fastSupported =
    currentHarness?.modelsSource === "live" && !draft.accountId ? supportsFast(selectedModelOption) : undefined;
  const availableEffortLevels = useMemo(
    () => (selectedModelOption ? selectedModelOption.effortLevels ?? [] : currentHarness?.defaultEffortLevels ?? []),
    [selectedModelOption, currentHarness],
  );
  const defaultEffortHint = useMemo(
    () => (selectedModelOption?.defaultEffort ? selectedModelOption.defaultEffort : currentHarness?.defaultEffort ?? ""),
    [selectedModelOption, currentHarness],
  );
  const defaultModelHint = currentHarness?.defaultModelLabel || currentHarness?.defaultModel || "";

  return (
    <>
      <div className="inset-group">
        <MemberHarnessRow
          draft={draft} aliasesText={aliasesText} installedHarnesses={installedHarnesses}
          missingHarnesses={missingHarnesses} openPop={openPop} setOpenPop={setOpenPop}
          updateMemberDraft={updateMemberDraft}
        />
        <div className="inset-div" />
        {currentHarness?.installed && (
          <MemberAccountRow
            draft={draft} aliasesText={aliasesText} currentHarness={currentHarness}
            accountsSnap={accountsSnap} openPop={openPop} setOpenPop={setOpenPop}
            updateMemberDraft={updateMemberDraft} onRequestHarnessLogin={onRequestHarnessLogin}
            onOpenAccountsTab={onOpenAccountsTab}
          />
        )}
        <MemberModelRow
          draft={draft} selectedAgent={selectedAgent} aliasesText={aliasesText}
          currentHarness={currentHarness} currentModelOptions={currentModelOptions}
          availableEffortLevels={availableEffortLevels} defaultEffortHint={defaultEffortHint}
          defaultModelHint={defaultModelHint} fastSupported={fastSupported}
          openPop={openPop} setOpenPop={setOpenPop} scanning={scanning}
          updateMemberDraft={updateMemberDraft} loadHarnesses={loadHarnesses} onAgentsChanged={onAgentsChanged}
        />
      </div>

      <MemberAdvancedDetails
        draft={draft} aliasesText={aliasesText} isComposingRef={isComposingRef}
        updateMemberDraft={updateMemberDraft} flushPendingMemberSave={flushPendingMemberSave}
      />
    </>
  );
}
