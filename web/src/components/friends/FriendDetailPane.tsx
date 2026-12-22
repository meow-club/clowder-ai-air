import { ArrowUpRight, Check, Copy, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type FriendsSnapshot, type FriendView } from "../../lib/api";
import {
  MAX_SHARE_NOTE_RUNES,
  REPLY_POLICY_ASK_BEFORE_SEND,
  REPLY_POLICY_AUTO,
  countUnicodeRunes,
  effectiveReplyPolicy,
  normalizeShareNoteForSave,
  sanitizeShareNoteInput,
  type FriendOwnerTrustState,
  type FriendReplyPolicy,
} from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FriendTrustBanner } from "./FriendTrustBanner";
import { friendCatToAgent, shellQuote } from "./friendsUtils";

export interface FriendDetailPaneProps {
  friend: FriendView;
  agents: Agent[];
  globalExposedCatIds: string[];
  ownerTrust: FriendOwnerTrustState;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  openingTopic: boolean;
  onProbe?: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
  onGoToMyProfile: (returnFriendId: string) => void;
  onCopyText: (text: string, okText: string) => void;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onAfterRemove: (next: FriendsSnapshot) => void;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function FriendStatusPill({ status, latencyMs }: { status: FriendView["status"]; latencyMs?: number }) {
  const { L } = useI18n();
  if (status === "lan") {
    return <span className="friends-link-pill is-lan"><span className="friends-link-pill-dot" />{L("内网直连", "LAN Direct")}{latencyMs ? ` · ${latencyMs}ms` : ""}</span>;
  }
  if (status === "relay") {
    return <span className="friends-link-pill is-relay"><span className="friends-link-pill-dot" />{L("中继在线", "Relay Online")}{latencyMs ? ` · ${latencyMs}ms` : ""}</span>;
  }
  return <span className="friends-link-pill is-offline"><span className="friends-link-pill-dot" />{L("当前离线", "Offline")}</span>;
}

function FriendExposedCatsCard({ friend, onCopyText }: { friend: FriendView; onCopyText: (text: string, okText: string) => void }) {
  const { L } = useI18n();
  const safePeerId = /^[A-Za-z0-9_-]{1,64}$/.test(friend.deviceId) ? friend.deviceId : shellQuote(friend.deviceId);
  return (
    <div className="friends-card">
      {friend.cats.length === 0 ? (
        <div className="friends-row-item">
          <span className="friends-row-sub-text">{L("暂未同步对方猫列表", "No cat info yet")}</span>
        </div>
      ) : (
        friend.cats.map((c) => {
          const catFlag = c.isDefault ? "" : ` --cat ${shellQuote(c.id || c.name)}`;
          const cmd = `clowder friend send ${safePeerId}${catFlag} '...'`;
          return (
            <div key={c.id || c.name} className="friends-cat-row">
              <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.control} />
              <div className="friends-cat-info">
                <div className="friends-cat-name-row">
                  <span>{c.name}</span>
                  {c.isDefault && <span className="friends-tag">{L("默认接待", "Default")}</span>}
                </div>
                {c.role && <div className="friends-cat-role">{c.role}</div>}
              </div>
              <button type="button" className="btn ghost btn-sm" onClick={() => onCopyText(cmd, L("点名命令已复制", "Command copied"))}>
                <Copy size={13} strokeWidth={1.85} /><span>{L("复制命令", "Copy CLI")}</span>
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

function FriendReachabilityCard({
  friend, fallbackRelayUrl, publicRelayDisabled, aliasDraft, onAliasDraftChange, onSaveAlias,
  manualLanDraft, onManualLanDraftChange, onSaveManualLan, confirmRemoveId, onRemove,
}: {
  friend: FriendView;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  aliasDraft: string;
  onAliasDraftChange: (v: string) => void;
  onSaveAlias: () => void;
  manualLanDraft: string;
  onManualLanDraftChange: (v: string) => void;
  onSaveManualLan: () => void;
  confirmRemoveId: string | null;
  onRemove: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("好友备注名", "Alias")}</div>
          <div className="friends-row-sub-text">{L("同步更新对应独立话题标题", "Also updates the friend's dedicated topic title")}</div>
        </div>
        <input className="friends-inline-input" value={aliasDraft} onChange={(e) => onAliasDraftChange(e.target.value)} onBlur={onSaveAlias} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </div>
      <div className="friends-row-item">
        <div style={{ minWidth: 0 }}>
          <div className="friends-row-label">{L("自动探测内网地址", "Auto LAN Addresses")}</div>
          <div className="friends-row-sub-text friends-mono">
            {friend.lanAddrs.length > 0
              ? friend.lanAddrs.join(" · ")
              : publicRelayDisabled
                ? L("未通告内网地址，请手动补充", "None announced — add manually")
                : L("未通告内网地址，自动走中继", "None announced — uses relay")}
          </div>
        </div>
        <span className="friends-tag">{friend.status === "lan" ? L("当前使用", "Active") : friend.lanAddrs.length > 0 ? L("备用", "Standby") : L("未配置", "None")}</span>
      </div>
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("手动补充内网地址", "Manual LAN Address")}</div>
          <div className="friends-row-sub-text">{L("支持多个，逗号分隔，如 10.0.1.8:18991", "Comma-separated, e.g. 10.0.1.8:18991")}</div>
        </div>
        <input className="friends-inline-input is-mono" value={manualLanDraft} onChange={(e) => onManualLanDraftChange(e.target.value)} onBlur={onSaveManualLan} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder="192.168.x.x:18991" />
      </div>
      {(!publicRelayDisabled || Boolean(fallbackRelayUrl)) && (
        <div className="friends-row-item">
          <div style={{ minWidth: 0 }}>
            <div className="friends-row-label">{L("公网中继", "Blind Relay")}</div>
            <div className="friends-row-sub-text friends-mono">{friend.relayUrl || fallbackRelayUrl || "—"}</div>
          </div>
          <span className="friends-tag">{friend.status === "relay" ? L("当前使用", "Active") : L("兜底通道", "Fallback")}</span>
        </div>
      )}
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("信任关系", "Trust")}</div>
          <div className="friends-row-sub-text">{L("移除后对方公钥立即作废，无法再发消息", "Removing revokes their key immediately")}</div>
        </div>
        <button type="button" className="btn danger-ghost btn-sm" onClick={onRemove}>
          <Trash2 size={13} strokeWidth={1.85} />
          <span>{confirmRemoveId === friend.deviceId ? L("再点确认移除", "Confirm Remove") : L("移除好友", "Remove")}</span>
        </button>
      </div>
    </div>
  );
}

function FriendDetailHero({
  friend,
  probing,
  openingTopic,
  onProbe,
  onOpenTopic,
}: Pick<FriendDetailPaneProps, "friend" | "probing" | "openingTopic" | "onProbe" | "onOpenTopic">) {
  const { L } = useI18n();
  return (
    <div className="friends-hero">
      <div className="friends-hero-left">
        <span className="friends-host-badge is-lg">
          {(friend.name || "?").slice(0, 1)}
          <span className={`friends-status-dot is-${friend.status}`} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div className="friends-hero-title-row">
            <span className="friends-hero-name">{friend.name}</span>
            <FriendStatusPill status={friend.status} latencyMs={friend.latencyMs} />
          </div>
          <div className="friends-hero-id">{friend.deviceName ? `${friend.deviceName} · ` : ""}{friend.fingerprint}</div>
        </div>
      </div>
      <div className="friends-hero-actions">
        {onProbe && <button type="button" className="btn btn-sm" disabled={probing} onClick={() => onProbe(friend.deviceId)}>
          <RefreshCw size={13} strokeWidth={1.85} /><span>{probing ? L("测通中…", "Probing…") : L("测通", "Probe")}</span>
        </button>}
        <button type="button" className="btn primary btn-sm" disabled={openingTopic} onClick={() => onOpenTopic(friend.deviceId)}>
          <span>{L("打开独立话题", "Open Topic")}</span><ArrowUpRight size={13} strokeWidth={1.9} />
        </button>
      </div>
    </div>
  );
}

function FriendShareNote({ locked, shareNoteDraft, onShareNoteDraftChange, onSaveShareNote }: {
  locked: boolean;
  shareNoteDraft: string;
  onShareNoteDraftChange: (value: string) => void;
  onSaveShareNote: () => void;
}) {
  const { L } = useI18n();
  const shareNoteCount = countUnicodeRunes(shareNoteDraft);
  const shareNoteOver = shareNoteCount > MAX_SHARE_NOTE_RUNES;
  return (
    <div className={`friends-row-item${locked ? " is-readonly" : ""}`}>
      <div>
        <div className="friends-row-label">{L("分享范围备注", "Sharing Note")}</div>
        <div className="friends-row-sub-text">
          {L("给自家猫看的边界提示，不发给对方；换行会自动理成空格", "Private reminder injected for local cats only")}
        </div>
      </div>
      <div className="friends-share-note-wrap">
        <div className="friends-share-note-row">
          <input
            type="text"
            className={`friends-inline-input friends-share-note-input${shareNoteOver ? " is-over" : ""}`}
            value={shareNoteDraft}
            disabled={locked}
            aria-invalid={shareNoteOver}
            placeholder={L("例如：仅聊联调接口，不提本地密钥与报价", "e.g. Share API notes only, no secrets or pricing")}
            onChange={(e) => onShareNoteDraftChange(sanitizeShareNoteInput(e.target.value))}
            onBlur={onSaveShareNote}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.currentTarget.blur();
              }
            }}
          />
          <span className={`friends-share-note-count${shareNoteOver ? " is-over" : ""}`}>
            {shareNoteCount}/{MAX_SHARE_NOTE_RUNES}
          </span>
        </div>
        {shareNoteOver && (
          <div className="friends-share-note-err">
            {L(
              `已超出 ${shareNoteCount - MAX_SHARE_NOTE_RUNES} 个字符，保存已拦截`,
              `${shareNoteCount - MAX_SHARE_NOTE_RUNES} characters over limit — save blocked`,
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function FriendPrivacyPolicyCard({
  friend,
  globalExposedAgents,
  ownerTrust,
  savingPolicy,
  shareNoteDraft,
  onShareNoteDraftChange,
  onSaveShareNote,
  onChangeReplyPolicy,
  onChangeExposedCatIds,
  onGoToMyProfile,
}: {
  friend: FriendView;
  globalExposedAgents: Agent[];
  ownerTrust: FriendOwnerTrustState;
  savingPolicy: boolean;
  shareNoteDraft: string;
  onShareNoteDraftChange: (v: string) => void;
  onSaveShareNote: () => void;
  onChangeReplyPolicy: (policy: FriendReplyPolicy) => void;
  onChangeExposedCatIds: (ids: string[]) => void;
  onGoToMyProfile: (returnFriendId: string) => void;
}) {
  const { L } = useI18n();
  const locked = !ownerTrust.trusted || savingPolicy;
  const policy = effectiveReplyPolicy(friend.replyPolicy);
  const customIds = friend.exposedCatIds ?? [];
  const inheritGlobal = customIds.length === 0;
  const globalIdsSet = useMemo(() => new Set(globalExposedAgents.map((a) => a.id)), [globalExposedAgents]);
  const validCustomIds = customIds.filter((id) => globalIdsSet.has(id));
  const hasNoGlobalExposedCats = globalExposedAgents.length === 0;

  return (
    <div className="friends-card">
      <div className={`friends-row-item${locked ? " is-readonly" : ""}`}>
        <div>
          <div className="friends-row-label">{L("外发消息方式", "Outbound Policy")}</div>
          <div className="friends-row-sub-text">
            {policy === REPLY_POLICY_ASK_BEFORE_SEND
              ? L("猫猫给这位好友发消息前，会先弹原稿审批卡等你确认", "Cats ask for approval with the full draft before sending")
              : L("猫猫可直接发送消息给这位好友（适合熟人协作）", "Cats can send messages directly without waiting for approval")}
          </div>
        </div>
        <div className="seg seg-sm" role="radiogroup" aria-label={L("外发消息方式", "Outbound Policy")}>
          <button
            type="button"
            role="radio"
            aria-checked={policy === REPLY_POLICY_ASK_BEFORE_SEND}
            className={`seg-btn${policy === REPLY_POLICY_ASK_BEFORE_SEND ? " is-active" : ""}`}
            disabled={locked}
            onClick={() => {
              if (policy !== REPLY_POLICY_ASK_BEFORE_SEND) {
                onChangeReplyPolicy(REPLY_POLICY_ASK_BEFORE_SEND);
              }
            }}
          >
            {L("发送前问我", "Ask first")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={policy === REPLY_POLICY_AUTO}
            className={`seg-btn${policy === REPLY_POLICY_AUTO ? " is-active" : ""}`}
            disabled={locked}
            onClick={() => {
              if (policy !== REPLY_POLICY_AUTO) {
                onChangeReplyPolicy(REPLY_POLICY_AUTO);
              }
            }}
          >
            {L("自动发送", "Auto send")}
          </button>
        </div>
      </div>

      <FriendShareNote locked={locked} shareNoteDraft={shareNoteDraft}
        onShareNoteDraftChange={onShareNoteDraftChange} onSaveShareNote={onSaveShareNote} />

      <div className={`friends-row-item${locked ? " is-readonly" : ""}`}>
        {hasNoGlobalExposedCats ? (
          <div className="friends-empty-cats-callout">
            <div>
              <div className="friends-row-label">{L("暂未开放任何接待猫", "No exposed cats yet")}</div>
              <div className="friends-empty-cats-text">
                {L(
                  "需要先在「我的名片」开放至少一只接待猫，才能为这位好友收窄范围或接收对方点名。",
                  "Expose at least one cat in My Card before configuring per-friend access.",
                )}
              </div>
            </div>
            <button
              type="button"
              className="btn primary btn-sm"
              onClick={() => onGoToMyProfile(friend.deviceId)}
            >
              <span>{L("去「我的名片」开放", "Open My Card")}</span>
              <ArrowUpRight size={13} strokeWidth={1.9} />
            </button>
          </div>
        ) : (
          <>
            <div>
              <div className="friends-row-label">{L("允许找我的猫", "Allowed Cats")}</div>
              <div className="friends-row-sub-text">
                {inheritGlobal
                  ? L(
                      `当前沿用全局开放（${globalExposedAgents.length} 只）`,
                      `Inheriting global exposed cats (${globalExposedAgents.length})`,
                    )
                  : L(
                      `仅向该好友开放 ${validCustomIds.length} 只（全局子集）`,
                      `${validCustomIds.length} exposed to this friend (subset of global)`,
                    )}
              </div>
            </div>
            <div className="friends-exposed-controls">
              <button
                type="button"
                className={`btn btn-sm${inheritGlobal ? " primary" : " ghost"}`}
                disabled={locked}
                onClick={() => {
                  if (!inheritGlobal) onChangeExposedCatIds([]);
                }}
              >
                {L("沿用全局", "Global")}
              </button>
              <div className="friends-avatar-picker">
                {globalExposedAgents.map((a) => {
                  const picked = inheritGlobal ? true : customIds.includes(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      disabled={locked}
                      className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                      title={
                        locked
                          ? L("当前通道只读", "Read-only in current channel")
                          : picked
                            ? L(`${a.displayName}（已开放，点击移出）`, `${a.displayName} (click to hide)`)
                            : L(`${a.displayName}（未开放，点击加入）`, `${a.displayName} (click to expose)`)
                      }
                      onClick={() => {
                        if (inheritGlobal) {
                          const next = globalExposedAgents.map((x) => x.id).filter((id) => id !== a.id);
                          onChangeExposedCatIds(next.length > 0 ? next : [a.id]);
                          return;
                        }
                        const exists = customIds.includes(a.id);
                        const next = exists
                          ? customIds.filter((id) => id !== a.id)
                          : [...customIds, a.id];
                        onChangeExposedCatIds(next);
                      }}
                    >
                      <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                      {picked && (
                        <span className="friends-avatar-check">
                          <Check size={9} strokeWidth={3} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function FriendDetailPane({
  friend, agents, globalExposedCatIds, ownerTrust, fallbackRelayUrl, publicRelayDisabled,
  probing, openingTopic, onProbe, onOpenTopic, onGoToMyProfile,
  onCopyText, onSnapshotChange, onAfterRemove, onFlashNotice,
}: FriendDetailPaneProps) {
  const { L } = useI18n();
  const [aliasDraft, setAliasDraft] = useState(friend.name || "");
  const [manualLanDraft, setManualLanDraft] = useState((friend.manualLanAddrs || []).join(", "));
  const [shareNoteDraft, setShareNoteDraft] = useState(friend.shareNote || "");
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const syncedDeviceRef = useRef(friend.deviceId);
  const syncedNameRef = useRef(friend.name || "");
  const syncedManualLanRef = useRef((friend.manualLanAddrs || []).join(", "));
  const syncedShareNoteRef = useRef(friend.shareNote || "");
  const manualLanKey = (friend.manualLanAddrs || []).join(", ");

  const globalExposedAgents = useMemo(() => {
    const idSet = new Set(globalExposedCatIds);
    return agents.filter((a) => idSet.has(a.id));
  }, [agents, globalExposedCatIds]);

  useEffect(() => {
    const switchedDevice = syncedDeviceRef.current !== friend.deviceId;
    if (switchedDevice) {
      syncedDeviceRef.current = friend.deviceId;
      setConfirmRemoveId(null);
    }
    if (switchedDevice || syncedNameRef.current !== (friend.name || "")) {
      syncedNameRef.current = friend.name || "";
      setAliasDraft(friend.name || "");
    }
    if (switchedDevice || syncedManualLanRef.current !== manualLanKey) {
      syncedManualLanRef.current = manualLanKey;
      setManualLanDraft(manualLanKey);
    }
    if (switchedDevice || syncedShareNoteRef.current !== (friend.shareNote || "")) {
      syncedShareNoteRef.current = friend.shareNote || "";
      setShareNoteDraft(friend.shareNote || "");
    }
  }, [friend.deviceId, friend.name, friend.shareNote, manualLanKey]);

  const updatePolicyPatch = useCallback(
    async (
      patch: { replyPolicy?: FriendReplyPolicy; shareNote?: string; exposedCatIds?: string[] },
      successText: string,
    ): Promise<boolean> => {
      if (!ownerTrust.trusted) return false;
      setSavingPolicy(true);
      try {
        onSnapshotChange(await api.updateFriend(friend.deviceId, patch));
        onFlashNotice(successText);
        return true;
      } catch (err) {
        onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
        return false;
      } finally {
        setSavingPolicy(false);
      }
    },
    [friend.deviceId, ownerTrust.trusted, onSnapshotChange, onFlashNotice, L],
  );

  const handleSaveShareNote = useCallback(async () => {
    if (!ownerTrust.trusted) return;
    const normalized = normalizeShareNoteForSave(shareNoteDraft);
    const count = countUnicodeRunes(normalized);
    if (count > MAX_SHARE_NOTE_RUNES) {
      onFlashNotice(
        L(`分享范围备注超出 ${MAX_SHARE_NOTE_RUNES} 字符上限`, `Sharing note exceeds ${MAX_SHARE_NOTE_RUNES} characters`),
        true,
      );
      return;
    }
    if (normalized === (friend.shareNote || "")) return;
    setShareNoteDraft(normalized);
    await updatePolicyPatch({ shareNote: normalized }, L("已更新分享范围备注", "Sharing note updated"));
  }, [ownerTrust.trusted, shareNoteDraft, friend.shareNote, updatePolicyPatch, onFlashNotice, L]);

  const handleChangeReplyPolicy = useCallback(
    (nextPolicy: FriendReplyPolicy) => {
      void updatePolicyPatch(
        { replyPolicy: nextPolicy },
        nextPolicy === REPLY_POLICY_ASK_BEFORE_SEND
          ? L("已改为「发送前问我」", "Switched to Ask before sending")
          : L("已改为「自动发送」", "Switched to Auto send"),
      );
    },
    [updatePolicyPatch, L],
  );

  const handleChangeExposedCatIds = useCallback(
    (nextIds: string[]) => {
      void updatePolicyPatch(
        { exposedCatIds: nextIds },
        nextIds.length === 0
          ? L("已改为沿用全局开放猫", "Now inheriting global exposed cats")
          : L("已更新对该好友开放的接待猫", "Updated exposed cats for this friend"),
      );
    },
    [updatePolicyPatch, L],
  );

  const handleSaveAlias = useCallback(async () => {
    const trimmed = aliasDraft.trim();
    if (!trimmed || trimmed === friend.name) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { name: trimmed }));
      onFlashNotice(L("已更新好友备注名", "Friend alias updated"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("更新失败", "Update failed"), true);
    }
  }, [friend.deviceId, friend.name, aliasDraft, onSnapshotChange, onFlashNotice, L]);

  const handleSaveManualLan = useCallback(async () => {
    const list = manualLanDraft.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (list.join(",") === (friend.manualLanAddrs || []).join(",")) return;
    try {
      onSnapshotChange(await api.updateFriend(friend.deviceId, { manualLanAddrs: list }));
      onFlashNotice(L("已更新手动内网地址", "Manual LAN addresses saved"));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    }
  }, [friend.deviceId, friend.manualLanAddrs, manualLanDraft, onSnapshotChange, onFlashNotice, L]);

  const handleRemove = useCallback(async () => {
    if (confirmRemoveId !== friend.deviceId) {
      setConfirmRemoveId(friend.deviceId);
      return;
    }
    try {
      const next = await api.removeFriend(friend.deviceId);
      setConfirmRemoveId(null);
      onAfterRemove(next);
      onFlashNotice(L(`已移除好友「${friend.name}」，其公钥已失效`, `Removed ${friend.name}; public key revoked`));
    } catch (err) {
      onFlashNotice(err instanceof Error ? err.message : L("移除失败", "Remove failed"), true);
    }
  }, [confirmRemoveId, friend.deviceId, friend.name, onAfterRemove, onFlashNotice, L]);

  return (
    <>
      <FriendTrustBanner trust={ownerTrust} />
      <FriendDetailHero
        friend={friend}
        probing={probing}
        openingTopic={openingTopic}
        onProbe={ownerTrust.kind === "mobile" ? undefined : onProbe}
        onOpenTopic={onOpenTopic}
      />

      <div className="friends-sec-label">
        <span>{L("隐私与外发策略", "Privacy & Outbound Policy")}</span>
        <span>
          {effectiveReplyPolicy(friend.replyPolicy) === REPLY_POLICY_ASK_BEFORE_SEND
            ? L("发送前需审批", "Approval required")
            : L("直接发送", "Auto send")}
        </span>
      </div>
      <FriendPrivacyPolicyCard
        friend={friend}
        globalExposedAgents={globalExposedAgents}
        ownerTrust={ownerTrust}
        savingPolicy={savingPolicy}
        shareNoteDraft={shareNoteDraft}
        onShareNoteDraftChange={setShareNoteDraft}
        onSaveShareNote={() => void handleSaveShareNote()}
        onChangeReplyPolicy={handleChangeReplyPolicy}
        onChangeExposedCatIds={handleChangeExposedCatIds}
        onGoToMyProfile={onGoToMyProfile}
      />

      <div className="friends-sec-label">
        <span>{L("对方开放点名的猫", "Exposed Cats")}</span>
        <span>{friend.cats.length} {L("只", "cats")}</span>
      </div>
      <FriendExposedCatsCard friend={friend} onCopyText={onCopyText} />

      {ownerTrust.kind !== "mobile" && <>
        <div className="friends-sec-label">
          <span>{L("最近可达路径与备注", "Reachability & Alias")}</span>
          <span>
            {publicRelayDisabled && !fallbackRelayUrl
              ? L("仅内网直连", "LAN Direct Only")
              : L("内网优先 · 中继兜底", "LAN First · Relay Fallback")}
          </span>
        </div>
        <FriendReachabilityCard
          friend={friend} fallbackRelayUrl={fallbackRelayUrl} publicRelayDisabled={publicRelayDisabled}
          aliasDraft={aliasDraft} onAliasDraftChange={setAliasDraft} onSaveAlias={() => void handleSaveAlias()}
          manualLanDraft={manualLanDraft} onManualLanDraftChange={setManualLanDraft} onSaveManualLan={() => void handleSaveManualLan()}
          confirmRemoveId={confirmRemoveId} onRemove={() => void handleRemove()}
        />
      </>}
    </>
  );
}
