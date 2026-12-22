import { ArrowLeft, Check, QrCode, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent, api, FriendsSnapshot } from "../../lib/api";
import type { FriendOwnerTrustState } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { FriendTrustBanner } from "./FriendTrustBanner";
import { parseLanPortDraft, resolveLanPortRollback } from "./friendsUtils";

export interface MyProfilePaneProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  ownerTrust: FriendOwnerTrustState;
  myInitial: string;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  creatingInvite: boolean;
  highlightExposedCats?: boolean;
  returnFriendName?: string | null;
  onReturnToFriend?: () => void;
  onOpenInvite: () => void;
  onRefresh: () => void;
  onSaveProfile: (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string) => Promise<boolean>;
  onFlashNotice: (text: string, isError?: boolean) => void;
}

function MyProfileCardSection({
  agents, snapshot, ownerTrust, localExposedAgents, defaultLocalAgent, highlightExposedCats,
  displayNameDraft, onDisplayNameDraftChange, onCommitDisplayName, onSetDefaultCat, onToggleExposeCat,
}: {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  ownerTrust: FriendOwnerTrustState;
  localExposedAgents: Agent[];
  defaultLocalAgent: Agent | null;
  highlightExposedCats?: boolean;
  displayNameDraft: string;
  onDisplayNameDraftChange: (v: string) => void;
  onCommitDisplayName: () => void;
  onSetDefaultCat: (id: string) => void;
  onToggleExposeCat: (id: string) => void;
}) {
  const { L } = useI18n();
  const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
  const locked = !ownerTrust.trusted;
  const exposedRowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (highlightExposedCats) {
      exposedRowRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [highlightExposedCats]);

  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("对外显示名", "Display Name")}</div>
          <div className="friends-row-sub-text">{L("好友清单和跨机来信中显示的称呼", "Shown in friends' contact list and messages")}</div>
        </div>
        <input className="friends-inline-input" value={displayNameDraft} onChange={(e) => onDisplayNameDraftChange(e.target.value)} onBlur={onCommitDisplayName} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder={L("例如：政东 · Mac Mini", "e.g. Alex · Mac Mini")} />
      </div>

      <div className={`friends-row-item${locked ? " is-readonly" : ""}${highlightExposedCats ? " is-highlight" : ""}`}>
        <div>
          <div className="friends-row-label">{L("默认接待猫", "Default Reception Cat")}</div>
          <div className="friends-row-sub-text">{L(`好友未指名时由 ${defaultLocalAgent?.displayName || "—"} 接待`, `Handles unsolicited messages: ${defaultLocalAgent?.displayName || "—"}`)}</div>
        </div>
        <div className="friends-avatar-picker">
          {agents.map((a) => {
            const picked = a.id === defId;
            return (
              <button
                key={a.id}
                type="button"
                disabled={locked}
                className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                title={locked ? L("当前通道只读", "Read-only in current channel") : L(`设为默认接待猫：${a.displayName}`, `Set default: ${a.displayName}`)}
                onClick={() => onSetDefaultCat(a.id)}
              >
                <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                {picked && <span className="friends-avatar-check is-primary"><Check size={9} strokeWidth={3} /></span>}
              </button>
            );
          })}
        </div>
      </div>

      <div ref={exposedRowRef} className={`friends-row-item${locked ? " is-readonly" : ""}${highlightExposedCats ? " is-highlight" : ""}`}>
        <div>
          <div className="friends-row-label">{L("允许好友点名找的猫", "Cats Exposed to Friends")}</div>
          <div className="friends-row-sub-text">{L(`已开放 ${localExposedAgents.length} 只（默认接待猫始终开放）`, `${localExposedAgents.length} exposed (default cat is always exposed)`)}</div>
        </div>
        <div className="friends-avatar-picker">
          {agents.map((a) => {
            const exposed = (snapshot?.profile.exposedCatIds ?? []).includes(a.id);
            const isDef = a.id === defId;
            return (
              <button
                key={a.id}
                type="button"
                disabled={locked}
                className={`friends-avatar-pick ${exposed ? "is-picked" : "is-dim"}`}
                title={
                  locked
                    ? L("当前通道只读", "Read-only in current channel")
                    : isDef
                      ? L(`${a.displayName}（默认接待猫）`, `${a.displayName} (Default)`)
                      : exposed
                        ? L(`${a.displayName}（已开放，点击隐藏）`, `${a.displayName} (Exposed, click to hide)`)
                        : L(`${a.displayName}（未开放，点击勾开）`, `${a.displayName} (Hidden, click to expose)`)
                }
                onClick={() => onToggleExposeCat(a.id)}
              >
                <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                {exposed && <span className="friends-avatar-check"><Check size={9} strokeWidth={3} /></span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function MyTransportCardSection({
  snapshot, lanPortDraft, onLanPortDraftChange, onCommitLanPort, onSaveProfile, onRefresh,
}: {
  snapshot: FriendsSnapshot | null;
  lanPortDraft: string;
  onLanPortDraftChange: (v: string) => void;
  onCommitLanPort: () => void;
  onSaveProfile: MyProfilePaneProps["onSaveProfile"];
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="friends-card">
      <div className="friends-row-item">
        <div>
          <div className="friends-row-label">{L("内网直连独立端口", "Isolated LAN Direct Listener")}</div>
          <div className="friends-row-sub-text">{L("仅收发验签加密好友包，主服务继续仅监听 127.0.0.1", "Accepts signed E2EE friend packets only; main API stays loopback-only")}</div>
        </div>
        <button
          type="button" className={`friends-toggle${snapshot?.profile.lanEnabled ? " is-on" : ""}`}
          aria-label={L("开关内网直连", "Toggle LAN direct")}
          onClick={() => void onSaveProfile(
            { lanEnabled: !(snapshot?.profile.lanEnabled ?? true) },
            snapshot?.profile.lanEnabled ? L("已关闭内网直连，统一走中继", "LAN direct disabled; using relay") : L("已开启内网直连", "LAN direct enabled"),
          )}
        />
      </div>

      {snapshot?.profile.lanEnabled && (
        <>
          <div className="friends-row-item">
            <div>
              <div className="friends-row-label">{L("直连监听端口", "LAN Port")}</div>
              <div className="friends-row-sub-text">
                {snapshot.lanError || L(`当前生效端口：${snapshot.effectiveLanPort || "未启动"}（0 为自动分配）`, `Active port: ${snapshot.effectiveLanPort || "stopped"} (0 = auto)`)}
              </div>
            </div>
            <input className="friends-inline-input is-mono" style={{ width: 96, minWidth: 96 }} inputMode="numeric" value={lanPortDraft} onChange={(e) => onLanPortDraftChange(e.target.value.replace(/[^\d]/g, ""))} onBlur={onCommitLanPort} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
          </div>
          <div className="friends-row-item">
            <div style={{ minWidth: 0 }}>
              <div className="friends-row-label">{L("本机可达内网地址", "Detected LAN Addresses")}</div>
              <div className="friends-row-sub-text friends-mono">
                {(snapshot.detectedLanAddrs || []).length > 0 ? snapshot.detectedLanAddrs.join(" · ") : L("未检测到局域网 IPv4 地址", "No private IPv4 detected")}
              </div>
            </div>
            <button type="button" className="btn ghost btn-sm" onClick={onRefresh}>
              <RefreshCw size={13} strokeWidth={1.85} /><span>{L("刷新", "Refresh")}</span>
            </button>
          </div>
        </>
      )}

      <div className="friends-row-item">
        <div style={{ minWidth: 0 }}>
          <div className="friends-row-label">{L("公网盲转中继", "Public Blind Relay")}</div>
          <div className="friends-row-sub-text friends-mono">
            {snapshot?.relayUrl
              ? snapshot.relayUrl
              : snapshot?.publicRelayDisabled
                ? L("当前环境策略已禁用公网中继", "Disabled by host policy")
                : "—"}
          </div>
        </div>
        {snapshot?.publicRelayDisabled && !snapshot?.relayUrl ? (
          <span className="friends-link-pill is-offline">
            <span className="friends-link-pill-dot" />
            {L("已禁用 · 仅内网直连", "Disabled · LAN only")}
          </span>
        ) : (
          <span className={`friends-link-pill ${snapshot?.relayConnected ? "is-relay" : "is-offline"}`}>
            <span className="friends-link-pill-dot" />
            {snapshot?.relayConnected ? L("长连在线 · 零落盘", "Connected · Stateless") : (snapshot?.friends.length ?? 0) === 0 ? L("加好友后按需连接", "Connects on demand") : L("重连中", "Reconnecting")}
          </span>
        )}
      </div>
    </div>
  );
}

function MyProfileHero({
  snapshot,
  myInitial,
  creatingInvite,
  onOpenInvite,
}: Pick<MyProfilePaneProps, "snapshot" | "myInitial" | "creatingInvite" | "onOpenInvite">) {
  const { L } = useI18n();
  return (
    <div className="friends-hero">
      <div className="friends-hero-left">
        <span className="friends-host-badge is-lg">
          {myInitial}
          <span className={`friends-status-dot ${snapshot?.lanListening ? "is-lan" : snapshot?.relayConnected ? "is-relay" : "is-offline"}`} />
        </span>
        <div style={{ minWidth: 0 }}>
          <div className="friends-hero-title-row">
            <span className="friends-hero-name">{snapshot?.profile.displayName || L("我的猫咖", "My Clowder")}</span>
          </div>
          <div className="friends-hero-id">{snapshot?.fingerprint || "—"}</div>
        </div>
      </div>
      <div className="friends-hero-actions">
        <button type="button" className="btn primary btn-sm" onClick={onOpenInvite} disabled={creatingInvite}>
          <QrCode size={14} strokeWidth={1.85} /><span>{L("生成一次性邀请码", "Create Invite Code")}</span>
        </button>
      </div>
    </div>
  );
}

export function MyProfilePane({
  agents, snapshot, ownerTrust, myInitial, localExposedAgents, defaultLocalAgent,
  creatingInvite, highlightExposedCats, returnFriendName, onReturnToFriend,
  onOpenInvite, onRefresh, onSaveProfile, onFlashNotice,
}: MyProfilePaneProps) {
  const { L } = useI18n();
  const [displayNameDraft, setDisplayNameDraft] = useState(snapshot?.profile.displayName || "");
  const [lanPortDraft, setLanPortDraft] = useState(String(snapshot?.profile.lanPort ?? 18991));

  const syncedDisplayNameRef = useRef<string | null>(snapshot ? snapshot.profile.displayName || "" : null);
  const syncedLanPortRef = useRef<number | null>(snapshot ? (snapshot.profile.lanPort ?? 18991) : null);
  const serverDisplayName = snapshot?.profile.displayName;
  const serverLanPort = snapshot?.profile.lanPort;

  useEffect(() => {
    if (!snapshot) return;
    const nextName = serverDisplayName || "";
    if (syncedDisplayNameRef.current !== nextName) { syncedDisplayNameRef.current = nextName; setDisplayNameDraft(nextName); }
    const nextPort = serverLanPort ?? 18991;
    if (syncedLanPortRef.current !== nextPort) { syncedLanPortRef.current = nextPort; setLanPortDraft(String(nextPort)); }
  }, [Boolean(snapshot), serverDisplayName, serverLanPort]);

  const handleSetDefaultCat = useCallback((agentId: string) => {
    const prevExposed = snapshot?.profile.exposedCatIds ?? [];
    const nextExposed = prevExposed.includes(agentId) ? prevExposed : [agentId, ...prevExposed];
    const cat = agents.find((a) => a.id === agentId);
    void onSaveProfile({ defaultCatId: agentId, exposedCatIds: nextExposed }, L(`默认接待猫已设为「${cat?.displayName || agentId}」`, `Default reception cat set to ${cat?.displayName || agentId}`));
  }, [snapshot, agents, onSaveProfile, L]);

  const handleToggleExposeCat = useCallback((agentId: string) => {
    const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
    if (agentId === defId) {
      onFlashNotice(L("默认接待猫需保持对好友公开", "Default reception cat stays exposed"), true);
      return;
    }
    const prev = snapshot?.profile.exposedCatIds ?? [];
    const exists = prev.includes(agentId);
    const next = exists ? prev.filter((id) => id !== agentId) : [...prev, agentId];
    const cat = agents.find((a) => a.id === agentId);
    void onSaveProfile({ exposedCatIds: next }, exists ? L(`已对好友隐藏「${cat?.displayName || agentId}」`, `Hidden ${cat?.displayName || agentId} from friends`) : L(`已开放「${cat?.displayName || agentId}」给好友点名`, `Exposed ${cat?.displayName || agentId} to friends`));
  }, [snapshot, defaultLocalAgent, agents, onSaveProfile, onFlashNotice, L]);

  const handleCommitDisplayName = useCallback(async () => {
    const trimmed = displayNameDraft.trim();
    if (trimmed && trimmed !== snapshot?.profile.displayName) {
      const ok = await onSaveProfile({ displayName: trimmed }, L("已更新对外显示名", "Display name updated"));
      if (!ok) {
        const fallbackName = syncedDisplayNameRef.current ?? snapshot?.profile.displayName ?? "";
        setDisplayNameDraft((cur) => (cur.trim() === trimmed ? fallbackName : cur));
      }
    }
  }, [displayNameDraft, snapshot, onSaveProfile, L]);

  const handleCommitLanPort = useCallback(async () => {
    const serverPort = syncedLanPortRef.current ?? snapshot?.profile.lanPort ?? 18991;
    const parsed = parseLanPortDraft(lanPortDraft);
    if (parsed === null) {
      setLanPortDraft(String(serverPort));
      onFlashNotice(L("端口范围需在 0–65535 之间", "Port must be between 0 and 65535"), true);
      return;
    }
    if (parsed !== snapshot?.profile.lanPort) {
      const ok = await onSaveProfile({ lanPort: parsed }, L(`直连端口已更新为 ${parsed}`, `LAN port updated to ${parsed}`));
      if (!ok) {
        const rollbackPort = syncedLanPortRef.current ?? snapshot?.profile.lanPort ?? 18991;
        setLanPortDraft((cur) => resolveLanPortRollback(cur, parsed, rollbackPort));
      }
    }
  }, [lanPortDraft, snapshot, onSaveProfile, onFlashNotice, L]);

  return (
    <>
      <FriendTrustBanner trust={ownerTrust} />
      {returnFriendName && onReturnToFriend && (
        <div className="friends-return-bar">
          <span>
            {L(
              `正在为「${returnFriendName}」补充可用接待猫`,
              `Adding exposed cats for "${returnFriendName}"`,
            )}
          </span>
          <button type="button" className="btn btn-sm" onClick={onReturnToFriend}>
            <ArrowLeft size={13} strokeWidth={1.9} />
            <span>{L("返回原好友", "Back to friend")}</span>
          </button>
        </div>
      )}

      {ownerTrust.kind !== "mobile" && (
      <MyProfileHero
        snapshot={snapshot}
        myInitial={myInitial}
        creatingInvite={creatingInvite}
        onOpenInvite={onOpenInvite}
      />
      )}

      <div className="friends-sec-label">
        <span>{L("本机对外名片", "Local Card")}</span>
        <span>{L("头像直选接待猫与开放范围", "Click cat avatars to pick")}</span>
      </div>
      <MyProfileCardSection
        agents={agents} snapshot={snapshot} ownerTrust={ownerTrust}
        localExposedAgents={localExposedAgents} defaultLocalAgent={defaultLocalAgent}
        highlightExposedCats={highlightExposedCats}
        displayNameDraft={displayNameDraft} onDisplayNameDraftChange={setDisplayNameDraft}
        onCommitDisplayName={() => void handleCommitDisplayName()} onSetDefaultCat={handleSetDefaultCat} onToggleExposeCat={handleToggleExposeCat}
      />

      {ownerTrust.kind !== "mobile" && <>
      <div className="friends-sec-label">
        <span>{L("最近可达网络", "Nearest Reachable Transport")}</span>
        <span>
          {snapshot?.publicRelayDisabled && !snapshot?.relayUrl
            ? L("仅内网直连", "LAN Direct Only")
            : L("内网直连优先 · 中继兜底", "LAN Direct First · Relay Fallback")}
        </span>
      </div>
      <MyTransportCardSection
        snapshot={snapshot} lanPortDraft={lanPortDraft} onLanPortDraftChange={setLanPortDraft}
        onCommitLanPort={() => void handleCommitLanPort()} onSaveProfile={onSaveProfile} onRefresh={onRefresh}
      />
      </>}
    </>
  );
}
