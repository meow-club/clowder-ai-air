import { Plus, QrCode } from "lucide-react";
import type { Agent, FriendsSnapshot, FriendView } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { friendCatToAgent, ME_SELECTION } from "./friendsUtils";

export interface FriendsListPaneProps {
  snapshot: FriendsSnapshot | null;
  loading: boolean;
  selectedId: string;
  myInitial: string;
  localExposedAgents: Agent[];
  onlineFriendsCount: number;
  creatingInvite: boolean;
  onSelect: (id: string) => void;
  onOpenInvite: () => void;
  onOpenAdd: () => void;
}

export function FriendsListPane({
  snapshot,
  loading,
  selectedId,
  myInitial,
  localExposedAgents,
  onlineFriendsCount,
  creatingInvite,
  onSelect,
  onOpenInvite,
  onOpenAdd,
}: FriendsListPaneProps) {
  const { L } = useI18n();

  const renderStatusSub = (f: FriendView) => {
    if (f.status === "lan") {
      return `${L("内网直连", "LAN")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`;
    }
    if (f.status === "relay") {
      return `${L("中继在线", "Relay")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`;
    }
    return L("离线", "Offline");
  };

  return (
    <aside className="friends-list-pane">
      <div className="friends-list-head">
        <h2 className="friends-list-title">{L("猫猫好友", "Cat Friends")}</h2>
        <div className="friends-head-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={onOpenInvite}
            disabled={creatingInvite}
            title={L("生成一次性好友邀请码", "Create one-time invite code")}
          >
            <QrCode size={14} strokeWidth={1.85} />
          </button>
          <button type="button" className="btn primary btn-sm" onClick={onOpenAdd}>
            <Plus size={14} strokeWidth={2} />
            <span>{L("添加", "Add")}</span>
          </button>
        </div>
      </div>

      <button
        type="button"
        className={`friends-me-card${selectedId === ME_SELECTION ? " is-selected" : ""}`}
        onClick={() => onSelect(ME_SELECTION)}
      >
        <span className="friends-host-badge is-sm">
          {myInitial}
          <span
            className={`friends-status-dot ${
              snapshot?.lanListening
                ? "is-lan"
                : snapshot?.relayConnected
                  ? "is-relay"
                  : "is-offline"
            }`}
          />
        </span>
        <span className="friends-me-meta">
          <span className="friends-me-name" style={{ display: "block" }}>
            {snapshot?.profile.displayName || L("本机名片", "My Card")}
          </span>
          <span className="friends-me-sub" style={{ display: "block" }}>
            {L(
              `开放 ${localExposedAgents.length} 只猫 · 内网 ${
                snapshot?.profile.lanEnabled && snapshot.effectiveLanPort
                  ? snapshot.effectiveLanPort
                  : "关"
              }`,
              `${localExposedAgents.length} exposed · LAN ${
                snapshot?.profile.lanEnabled && snapshot.effectiveLanPort
                  ? snapshot.effectiveLanPort
                  : "off"
              }`,
            )}
          </span>
        </span>
        <span className="friends-cat-stack">
          {localExposedAgents.slice(0, 3).map((a) => (
            <span key={a.id}>
              <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
            </span>
          ))}
        </span>
      </button>

      <div className="friends-list-sec">
        <span>{L("联系人清单", "Contacts")}</span>
        <span>
          {onlineFriendsCount}/{snapshot?.friends.length ?? 0} {L("在线", "online")}
        </span>
      </div>

      <div className="friends-scroll">
        {loading ? (
          <div className="friends-empty-list">{L("加载中…", "Loading…")}</div>
        ) : (snapshot?.friends.length ?? 0) === 0 ? (
          <div className="friends-empty-list">
            {L(
              "还没有好友。点右上角二维码生成一次性邀请码发给朋友，或点「+ 添加」粘贴对方邀请码。",
              "No friends yet. Share a one-time invite code or click Add to connect.",
            )}
          </div>
        ) : (
          snapshot!.friends.map((f) => {
            const selected = selectedId === f.deviceId;
            return (
              <button
                key={f.deviceId}
                type="button"
                className={`friends-row${selected ? " is-selected" : ""}`}
                onClick={() => onSelect(f.deviceId)}
              >
                <span className="friends-host-badge">
                  {(f.name || "?").slice(0, 1)}
                  <span className={`friends-status-dot is-${f.status}`} />
                </span>
                <span className="friends-row-meta">
                  <span className="friends-row-name" style={{ display: "block" }}>
                    {f.name}
                  </span>
                  <span className="friends-row-sub" style={{ display: "block" }}>
                    {renderStatusSub(f)}
                    {f.deviceName ? ` · ${f.deviceName}` : ""}
                  </span>
                </span>
                <span className="friends-cat-stack">
                  {(f.cats || []).slice(0, 3).map((c) => (
                    <span key={c.id || c.name} title={`${f.name} · ${c.name}`}>
                      <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.compact} />
                    </span>
                  ))}
                </span>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
