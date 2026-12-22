import { ArrowUpRight, Copy, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type FriendsSnapshot, type FriendView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { friendCatToAgent, shellQuote } from "./friendsUtils";

export interface FriendDetailPaneProps {
  friend: FriendView;
  fallbackRelayUrl?: string;
  publicRelayDisabled?: boolean;
  probing: boolean;
  openingTopic: boolean;
  onProbe: (deviceId: string) => void;
  onOpenTopic: (deviceId: string) => void;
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
          <span className="friends-row-sub-text">{L("暂未同步对方猫列表，点右上角「测通」刷新", "No cat info yet — click Probe to sync")}</span>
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
        <button type="button" className="btn btn-sm" disabled={probing} onClick={() => onProbe(friend.deviceId)}>
          <RefreshCw size={13} strokeWidth={1.85} /><span>{probing ? L("测通中…", "Probing…") : L("测通", "Probe")}</span>
        </button>
        <button type="button" className="btn primary btn-sm" disabled={openingTopic} onClick={() => onOpenTopic(friend.deviceId)}>
          <span>{L("打开独立话题", "Open Topic")}</span><ArrowUpRight size={13} strokeWidth={1.9} />
        </button>
      </div>
    </div>
  );
}

export function FriendDetailPane({
  friend, fallbackRelayUrl, publicRelayDisabled, probing, openingTopic, onProbe, onOpenTopic,
  onCopyText, onSnapshotChange, onAfterRemove, onFlashNotice,
}: FriendDetailPaneProps) {
  const { L } = useI18n();
  const [aliasDraft, setAliasDraft] = useState(friend.name || "");
  const [manualLanDraft, setManualLanDraft] = useState((friend.manualLanAddrs || []).join(", "));
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const syncedDeviceRef = useRef(friend.deviceId);
  const syncedNameRef = useRef(friend.name || "");
  const syncedManualLanRef = useRef((friend.manualLanAddrs || []).join(", "));
  const manualLanKey = (friend.manualLanAddrs || []).join(", ");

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
  }, [friend.deviceId, friend.name, manualLanKey]);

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
      <FriendDetailHero
        friend={friend}
        probing={probing}
        openingTopic={openingTopic}
        onProbe={onProbe}
        onOpenTopic={onOpenTopic}
      />

      <div className="friends-sec-label">
        <span>{L("对方开放点名的猫", "Exposed Cats")}</span>
        <span>{friend.cats.length} {L("只", "cats")}</span>
      </div>
      <FriendExposedCatsCard friend={friend} onCopyText={onCopyText} />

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
    </>
  );
}
