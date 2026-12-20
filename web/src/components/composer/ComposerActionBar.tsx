import { ArrowUp, ListPlus, Paperclip, Puzzle, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Agent, DeliveryMode, DetectedHarness, RoutingDecision } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { MemberMentionPicker } from "../MemberMentionPicker";
import { PluginViewFrame, usePluginSlots } from "../PluginViewFrame";
import { TopicEffortPicker } from "../TopicEffortPicker";
import { WorkingIndicator } from "../WorkingIndicator";
import { queueShortcutLabel } from "./composerUtils";

interface ComposerActionBarProps {
  variant: "chat" | "draft";
  draftKey: string;
  topicId?: string;
  leftSlot?: ReactNode;
  availAgents: Agent[];
  harnesses: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  onChangeAgentEfforts?: (next: Record<string, string>) => void | Promise<void>;
  draftText: string;
  onDraftTextChange: (next: string) => void;
  effectiveRoutingPreview: RoutingDecision | null;
  activeAgentItems: Agent[];
  endlessMode: boolean;
  queueAwareBusy: boolean;
  canSend: boolean;
  sending: boolean;
  hasUploading: boolean;
  sendLabel: string;
  onFocusInput: () => void;
  onInsertText: (text: string) => void;
  onPickFilesClick: () => void;
  onCancel?: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onSubmit: (explicitDelivery?: DeliveryMode) => void;
}

export function ComposerActionBar({
  variant,
  draftKey,
  topicId,
  leftSlot,
  availAgents,
  harnesses,
  agentEfforts,
  onChangeAgentEfforts,
  draftText,
  onDraftTextChange,
  effectiveRoutingPreview,
  activeAgentItems,
  endlessMode,
  queueAwareBusy,
  canSend,
  sending,
  hasUploading,
  sendLabel,
  onFocusInput,
  onInsertText,
  onPickFilesClick,
  onCancel,
  onSubmit,
}: ComposerActionBarProps) {
  const { L } = useI18n();
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const stopMenuRef = useRef<HTMLDivElement>(null);
  const pluginSlots = usePluginSlots("composer_toolbar");
  const [pluginOpen, setPluginOpen] = useState<{ key: string; scope: string } | null>(null);
  const openPluginKey = pluginOpen?.scope === `${draftKey}\0${topicId ?? ""}` ? pluginOpen.key : null;
  const pluginWrapRef = useRef<HTMLDivElement>(null);
  const pluginBtnRef = useRef<HTMLButtonElement | null>(null);

  const closePlugin = useCallback((focus: boolean) => {
    setPluginOpen(null);
    if (focus) requestAnimationFrame(() => pluginBtnRef.current?.focus());
  }, []);

  useEffect(() => setPluginOpen(null), [draftKey, topicId]);
  useEffect(() => {
    if (openPluginKey && !pluginSlots.some((slot) => slot.key === openPluginKey)) {
      setPluginOpen(null);
    }
  }, [openPluginKey, pluginSlots]);

  useEffect(() => {
    if (!openPluginKey) return;
    pluginWrapRef.current?.querySelector<HTMLButtonElement>(".plugin-popover-close")?.focus();
    const onDown = (event: MouseEvent) => {
      if (!pluginWrapRef.current?.contains(event.target as Node)) closePlugin(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePlugin(true);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [closePlugin, openPluginKey]);

  useEffect(() => {
    if (activeAgentItems.length <= 1 && stopMenuOpen) {
      setStopMenuOpen(false);
    }
  }, [activeAgentItems.length, stopMenuOpen]);

  useEffect(() => {
    if (!stopMenuOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (stopMenuRef.current && !stopMenuRef.current.contains(e.target as Node)) {
        setStopMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setStopMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [stopMenuOpen]);

  const hasRunning =
    variant === "chat" && (activeAgentItems.length > 0 || endlessMode) && Boolean(onCancel);
  const showPluginSep = pluginSlots.length > 0 && (hasRunning || (queueAwareBusy && canSend));
  const isMultiRunning = activeAgentItems.length > 1;
  const showOnlyStop = hasRunning && !canSend && !sending && !hasUploading;

  const stopSingleTitle = endlessMode
    ? L("停止并关闭无穷模式（保留待发队列）", "Stop and disable Endless mode (keep queue)")
    : activeAgentItems.length === 1
      ? L(
          `停止 ${activeAgentItems[0].displayName} 当前回合（保留待发队列）`,
          `Stop ${activeAgentItems[0].displayName}'s current turn (keep queue)`,
        )
      : L(
          `停止当前运行回合 (${activeAgentItems.length})，保留待发队列`,
          `Stop active turns (${activeAgentItems.length}), keep queue`,
        );

  const stopSingleAria = endlessMode
    ? L("停止并关闭无穷模式", "Stop and disable Endless mode")
    : activeAgentItems.length === 1
      ? L(`停止 ${activeAgentItems[0].displayName}`, `Stop ${activeAgentItems[0].displayName}`)
      : L(`停止 (${activeAgentItems.length})`, `Stop (${activeAgentItems.length})`);

  const renderStopMenu = () =>
    stopMenuOpen ? (
      <div className="composer-stop-menu" role="menu">
        <div className="composer-stop-menu-title">
          {L("正在干活 · 点选单停", "Working · pick one to stop")}
        </div>
        {activeAgentItems.map((ag) => (
          <button
            key={ag.id}
            type="button"
            className="composer-stop-item"
            role="menuitem"
            onClick={() => {
              setStopMenuOpen(false);
              void onCancel?.(true, ag.id);
            }}
          >
            <span className="composer-stop-item-who">
              <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
              <span className="composer-stop-item-name">{ag.displayName}</span>
            </span>
            <span className="composer-stop-item-act">
              <Square size={8.5} fill="currentColor" strokeWidth={0} />
              <span>{L("停止", "Stop")}</span>
            </span>
          </button>
        ))}
        <div className="composer-stop-divider" />
        <button
          type="button"
          className="composer-stop-item is-all"
          role="menuitem"
          onClick={() => {
            setStopMenuOpen(false);
            void onCancel?.(true);
          }}
        >
          <span className="composer-stop-item-who">
            <Square size={10} fill="currentColor" strokeWidth={0} />
            <span className="composer-stop-item-name">
              {endlessMode
                ? L("停止全部并关闭无穷模式", "Stop all & disable Endless mode")
                : L(`全部停止（${activeAgentItems.length} 位）`, `Stop all (${activeAgentItems.length})`)}
            </span>
          </span>
        </button>
      </div>
    ) : null;

  return (
    <div className="composer-bar">
      <div className="composer-left-tools">
        {leftSlot}
        <MemberMentionPicker
          agents={availAgents}
          harnesses={harnesses}
          agentEfforts={agentEfforts}
          draft={draftText}
          onDraftChange={onDraftTextChange}
          onFocusInput={onFocusInput}
          placement="up"
          routingPreview={effectiveRoutingPreview}
        />
        {onChangeAgentEfforts && (
          <TopicEffortPicker
            agents={availAgents}
            harnesses={harnesses}
            agentEfforts={agentEfforts ?? {}}
            onChangeAgentEfforts={onChangeAgentEfforts}
            routingPreview={effectiveRoutingPreview}
            onFocusInput={onFocusInput}
          />
        )}
        <button
          type="button"
          className="composer-tool-btn"
          title={L(
            "引用本地文件或添加图片（支持直接粘贴文件路径、截图或拖拽）",
            "Reference local files or attach images (paste paths, screenshots, or drag & drop)",
          )}
          aria-label={L("引用本地文件或添加图片", "Reference local files or attach images")}
          onClick={onPickFilesClick}
        >
          <Paperclip size={14} />
        </button>
      </div>

      <div className="composer-right-tools">
        {pluginSlots.length > 0 && (
          <div ref={pluginWrapRef} className="plugin-tool-wrap" style={{ display: "contents" }}>
            {pluginSlots.map((slot) => (
              <button
                key={slot.key}
                type="button"
                className="composer-tool-btn plugin-tool-btn"
                title={slot.title}
                aria-label={slot.title}
                aria-haspopup="dialog"
                aria-expanded={openPluginKey === slot.key}
                onClick={(event) => {
                  pluginBtnRef.current = event.currentTarget;
                  setPluginOpen(
                    openPluginKey === slot.key
                      ? null
                      : { key: slot.key, scope: `${draftKey}\0${topicId ?? ""}` },
                  );
                }}
              >
                <Puzzle size={14} />
              </button>
            ))}
            {pluginSlots.map((slot) =>
              openPluginKey === slot.key ? (
                <div key={slot.key} className="plugin-popover" role="dialog" aria-label={slot.title}>
                  <div className="plugin-popover-head">
                    <span>{slot.title}</span>
                    <button
                      type="button"
                      className="plugin-popover-close"
                      aria-label={L("关闭", "Close")}
                      title={L("关闭", "Close")}
                      onClick={() => closePlugin(true)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <PluginViewFrame
                    mode="composer_toolbar"
                    pluginId={slot.pluginId}
                    entry={slot.entry}
                    title={slot.title}
                    className="plugin-popover-frame"
                    onInsertText={onInsertText}
                    onClose={() => closePlugin(false)}
                  />
                </div>
              ) : null,
            )}
          </div>
        )}

        {showOnlyStop ? (
          isMultiRunning ? (
            <>
              {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
              <div ref={stopMenuRef} className="composer-stop-anchor">
                <button
                  type="button"
                  className="composer-stop-count-btn"
                  aria-label={L(
                    `选择要停止的成员 (${activeAgentItems.length})`,
                    `Choose member to stop (${activeAgentItems.length})`,
                  )}
                  aria-expanded={stopMenuOpen}
                  title={L("点选单停或全部停止（保留待发队列）", "Stop one or stop all (keep queue)")}
                  onClick={() => setStopMenuOpen((v) => !v)}
                >
                  <Square size={10} fill="currentColor" strokeWidth={0} />
                  <span>{activeAgentItems.length}</span>
                </button>
                {renderStopMenu()}
              </div>
            </>
          ) : (
            <>
              {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
              <button
                type="button"
                className="composer-stop-icon-btn"
                onClick={() => void onCancel?.(true)}
                title={stopSingleTitle}
                aria-label={stopSingleAria}
              >
                <Square size={10.5} fill="currentColor" strokeWidth={0} />
              </button>
            </>
          )
        ) : (
          <>
            {showPluginSep && <span className="composer-right-sep" aria-hidden="true" />}
            {hasRunning &&
              (isMultiRunning ? (
                <div ref={stopMenuRef} className="composer-stop-anchor">
                  <button
                    type="button"
                    className="composer-stop-ghost-btn"
                    aria-label={L(
                      `选择要停止的成员 (${activeAgentItems.length})`,
                      `Choose member to stop (${activeAgentItems.length})`,
                    )}
                    aria-expanded={stopMenuOpen}
                    title={L("点选单停或全部停止（保留待发队列）", "Stop one or stop all (keep queue)")}
                    onClick={() => setStopMenuOpen((v) => !v)}
                  >
                    <Square size={10} fill="currentColor" strokeWidth={0} />
                    <span className="composer-stop-badge">{activeAgentItems.length}</span>
                  </button>
                  {renderStopMenu()}
                </div>
              ) : (
                <button
                  type="button"
                  className="composer-stop-ghost-btn"
                  onClick={() => void onCancel?.(true)}
                  title={stopSingleTitle}
                  aria-label={stopSingleAria}
                >
                  <Square size={10} fill="currentColor" strokeWidth={0} />
                </button>
              ))}
            {queueAwareBusy && canSend && (
              <button
                type="button"
                className="composer-queue-icon-btn"
                onClick={() => onSubmit("queue")}
                title={L(
                  `排入队列 (${queueShortcutLabel} · 不打断当前回合)`,
                  `Add to queue (${queueShortcutLabel} · don't interrupt)`,
                )}
                aria-label={L("排入队列", "Add to queue")}
              >
                <ListPlus size={15} />
              </button>
            )}
            <button
              type="button"
              className="btn primary btn-icon"
              disabled={!canSend}
              onClick={() => onSubmit()}
              title={
                hasUploading
                  ? L("附件上传中…", "Uploading attachments…")
                  : queueAwareBusy
                    ? L("立刻插入 (↵)", "Steer now (↵)")
                    : sendLabel
              }
              aria-label={hasUploading ? L("附件上传中…", "Uploading attachments…") : sendLabel}
            >
              {sending || hasUploading ? (
                <WorkingIndicator tone="inherit" size={14} />
              ) : (
                <ArrowUp size={15} strokeWidth={2.2} />
              )}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
