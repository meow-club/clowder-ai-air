import {
  ArrowUpRight,
  Check,
  Copy,
  PawPrint,
  Plus,
  QrCode,
  RefreshCw,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type Agent,
  type FriendActiveInvite,
  type FriendCat,
  type FriendsSnapshot,
  type FriendView,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import "./FriendsView.css";

interface FriendsViewProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
}

const ME_SELECTION = "__me__";

const RE_SHORT_INVITE =
  /(?:^|[^A-Z0-9])CAT[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})[\s\-·–—]?([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})(?:$|[^A-Z0-9])/i;
const RE_COMPACT_INVITE = /clowder-f2:\/\/([A-Za-z0-9_-]+)/i;
const RE_LEGACY_INVITE = /clowder-friend:\/\/v1\?d=([A-Za-z0-9_-]+)/i;

function detectInviteInput(raw: string): {
  kind: "empty" | "short" | "compact" | "legacy" | "unknown";
  normalized: string;
} {
  const s = raw.trim();
  if (!s) return { kind: "empty", normalized: "" };
  const compactMatch = s.match(RE_COMPACT_INVITE);
  if (compactMatch) return { kind: "compact", normalized: `clowder-f2://${compactMatch[1]}` };
  const legacyMatch = s.match(RE_LEGACY_INVITE);
  if (legacyMatch) return { kind: "legacy", normalized: `clowder-friend://v1?d=${legacyMatch[1]}` };
  const shortMatch = s.match(RE_SHORT_INVITE);
  if (shortMatch) {
    return {
      kind: "short",
      normalized: `CAT-${shortMatch[1].toUpperCase()}-${shortMatch[2].toUpperCase()}`,
    };
  }
  return { kind: "unknown", normalized: s };
}

function shellQuote(raw: string): string {
  return "'" + raw.replace(/'/g, "'\\''") + "'";
}

function friendCatToAgent(cat: FriendCat): Agent {
  return {
    id: cat.id || cat.name,
    name: cat.name,
    displayName: cat.name,
    customName: true,
    avatar: cat.avatar || "",
    color: cat.color || "#3186FF",
    adapter: cat.adapter || "antigravity",
    accountId: "",
    model: "",
    reasoningEffort: "",
    aliases: [],
    profile: {
      summary: cat.role || "",
      strengths: "",
      cautions: "",
      personality: "",
      moments: "",
      autoUpdate: false,
      sources: [],
    },
    available: true,
    sortOrder: 0,
    createdAt: "",
    updatedAt: "",
  };
}

export function FriendsView({
  agents,
  snapshot,
  onSnapshotChange,
  onOpenFriendTopic,
}: FriendsViewProps) {
  const { L } = useI18n();
  const [selectedId, setSelectedId] = useState<string>(ME_SELECTION);
  const [loading, setLoading] = useState(!snapshot);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [openingTopicId, setOpeningTopicId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  // Profile local draft inputs
  const [displayNameDraft, setDisplayNameDraft] = useState("");
  const [lanPortDraft, setLanPortDraft] = useState("18991");

  // Friend local draft inputs
  const [aliasDraft, setAliasDraft] = useState("");
  const [manualLanDraft, setManualLanDraft] = useState("");

  // Invite & Add dialogs
  const [inviteModal, setInviteModal] = useState<FriendActiveInvite | null>(null);
  const [inviteViewMode, setInviteViewMode] = useState<"short" | "offline">("short");
  const [inviteCopied, setInviteCopied] = useState(false);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addCode, setAddCode] = useState("");
  const [addAlias, setAddAlias] = useState("");
  const [addingFriend, setAddingFriend] = useState(false);

  const flashNotice = useCallback((text: string, isError = false) => {
    setNotice({ text, isError });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const refresh = useCallback(async () => {
    try {
      const next = await api.getFriends();
      onSnapshotChange(next);
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("加载好友清单失败", "Failed to load friends"), true);
    } finally {
      setLoading(false);
    }
  }, [onSnapshotChange, flashNotice, L]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!snapshot) return;
    setDisplayNameDraft(snapshot.profile.displayName || "");
    setLanPortDraft(String(snapshot.profile.lanPort ?? 18991));
    if (selectedId !== ME_SELECTION && !snapshot.friends.some((f) => f.deviceId === selectedId)) {
      setSelectedId(snapshot.friends[0]?.deviceId ?? ME_SELECTION);
    }
  }, [snapshot, selectedId]);

  const selectedFriend: FriendView | null = useMemo(() => {
    if (!snapshot || selectedId === ME_SELECTION) return null;
    return snapshot.friends.find((f) => f.deviceId === selectedId) ?? null;
  }, [snapshot, selectedId]);

  useEffect(() => {
    setConfirmRemoveId(null);
    if (!selectedFriend) {
      setAliasDraft("");
      setManualLanDraft("");
      return;
    }
    setAliasDraft(selectedFriend.name || "");
    setManualLanDraft((selectedFriend.manualLanAddrs || []).join(", "));
  }, [selectedFriend?.deviceId, selectedFriend?.name, selectedFriend?.manualLanAddrs]);

  const onlineFriendsCount = useMemo(
    () => (snapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [snapshot],
  );

  const localExposedAgents = useMemo(() => {
    const ids = new Set(snapshot?.profile.exposedCatIds ?? []);
    const matched = agents.filter((a) => ids.has(a.id));
    if (matched.length > 0) return matched;
    return agents.slice(0, 1);
  }, [agents, snapshot]);

  const defaultLocalAgent = useMemo(() => {
    const defId = snapshot?.profile.defaultCatId;
    return agents.find((a) => a.id === defId) ?? localExposedAgents[0] ?? agents[0] ?? null;
  }, [agents, localExposedAgents, snapshot]);

  const saveProfile = useCallback(
    async (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string) => {
      try {
        const next = await api.updateFriendsProfile(patch);
        onSnapshotChange(next);
        if (successText) flashNotice(successText);
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleSetDefaultCat = useCallback(
    (agentId: string) => {
      const prevExposed = snapshot?.profile.exposedCatIds ?? [];
      const nextExposed = prevExposed.includes(agentId) ? prevExposed : [agentId, ...prevExposed];
      const cat = agents.find((a) => a.id === agentId);
      void saveProfile(
        { defaultCatId: agentId, exposedCatIds: nextExposed },
        L(
          `默认接待猫已设为「${cat?.displayName || agentId}」`,
          `Default reception cat set to ${cat?.displayName || agentId}`,
        ),
      );
    },
    [snapshot, agents, saveProfile, L],
  );

  const handleToggleExposeCat = useCallback(
    (agentId: string) => {
      const defId = snapshot?.profile.defaultCatId || defaultLocalAgent?.id;
      if (agentId === defId) {
        flashNotice(L("默认接待猫需保持对好友公开", "Default reception cat stays exposed"), true);
        return;
      }
      const prev = snapshot?.profile.exposedCatIds ?? [];
      const exists = prev.includes(agentId);
      const next = exists ? prev.filter((id) => id !== agentId) : [...prev, agentId];
      const cat = agents.find((a) => a.id === agentId);
      void saveProfile(
        { exposedCatIds: next },
        exists
          ? L(`已对好友隐藏「${cat?.displayName || agentId}」`, `Hidden ${cat?.displayName || agentId} from friends`)
          : L(`已开放「${cat?.displayName || agentId}」给好友点名`, `Exposed ${cat?.displayName || agentId} to friends`),
      );
    },
    [snapshot, defaultLocalAgent, agents, saveProfile, flashNotice, L],
  );

  const handleCommitDisplayName = useCallback(() => {
    const trimmed = displayNameDraft.trim();
    if (!trimmed || trimmed === snapshot?.profile.displayName) return;
    void saveProfile({ displayName: trimmed }, L("已更新对外显示名", "Display name updated"));
  }, [displayNameDraft, snapshot, saveProfile, L]);

  const handleCommitLanPort = useCallback(() => {
    const parsed = Number.parseInt(lanPortDraft.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
      setLanPortDraft(String(snapshot?.profile.lanPort ?? 18991));
      flashNotice(L("端口范围需在 0–65535 之间", "Port must be between 0 and 65535"), true);
      return;
    }
    if (parsed === snapshot?.profile.lanPort) return;
    void saveProfile({ lanPort: parsed }, L(`直连端口已更新为 ${parsed}`, `LAN port updated to ${parsed}`));
  }, [lanPortDraft, snapshot, saveProfile, flashNotice, L]);

  const handleOpenInvite = useCallback(async () => {
    setCreatingInvite(true);
    try {
      const inv = await api.createFriendInvite();
      setInviteModal(inv);
      setInviteViewMode(inv.mode === "short" && inv.shortCode ? "short" : "offline");
      setInviteCopied(false);
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("生成邀请码失败", "Failed to create invite"), true);
    } finally {
      setCreatingInvite(false);
    }
  }, [flashNotice, L]);

  useEffect(() => {
    if (!inviteCopied) return;
    const timer = window.setTimeout(() => setInviteCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [inviteCopied]);

  const activeInviteDisplay = useMemo(() => {
    if (!inviteModal) return null;
    const hasShort = Boolean(inviteModal.shortCode);
    const showingShort = hasShort && inviteViewMode === "short";
    const code = showingShort
      ? inviteModal.shortCode!
      : inviteModal.offlineCode || inviteModal.code;
    const rawSvg = showingShort
      ? inviteModal.qrSvg || ""
      : inviteModal.offlineQrSvg || inviteModal.qrSvg || "";
    const qrDataUrl = rawSvg
      ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`
      : "";
    const showCenterBadge = showingShort && Boolean(inviteModal.qrHasCenter);
    const hasOfflineAlternative = hasShort && Boolean(inviteModal.offlineCode);
    return {
      showingShort,
      code,
      qrDataUrl,
      showCenterBadge,
      hasOfflineAlternative,
    };
  }, [inviteModal, inviteViewMode]);

  const detectedAddInvite = useMemo(() => detectInviteInput(addCode), [addCode]);

  const handleCopyText = useCallback(
    async (text: string, okText: string) => {
      try {
        await navigator.clipboard.writeText(text);
        flashNotice(okText);
      } catch {
        flashNotice(L("复制失败，请手动选中复制", "Copy failed — please copy manually"), true);
      }
    },
    [flashNotice, L],
  );

  const handleConfirmAdd = useCallback(async () => {
    const code = addCode.trim();
    if (!code) {
      flashNotice(L("请先粘贴好友邀请码", "Paste an invite code first"), true);
      return;
    }
    setAddingFriend(true);
    try {
      const res = await api.addFriend(code, addAlias.trim());
      onSnapshotChange(res.snapshot);
      setSelectedId(res.friend.deviceId);
      setAddModalOpen(false);
      setAddCode("");
      setAddAlias("");
      const viaLabel = res.via === "lan" ? L("内网直连", "LAN direct") : L("腾讯云中继", "Blind relay");
      flashNotice(L(`已添加好友「${res.friend.name}」（${viaLabel}）`, `Added ${res.friend.name} via ${viaLabel}`));
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("添加好友失败", "Failed to add friend"), true);
    } finally {
      setAddingFriend(false);
    }
  }, [addCode, addAlias, onSnapshotChange, flashNotice, L]);

  const handleProbe = useCallback(
    async (deviceId: string) => {
      setProbingId(deviceId);
      try {
        const res = await api.probeFriend(deviceId);
        onSnapshotChange(res.snapshot);
        if (res.friend.status === "lan") {
          flashNotice(
            L(
              `${res.friend.name}：内网直连通（${res.friend.latencyMs ?? 0}ms）`,
              `${res.friend.name}: LAN direct (${res.friend.latencyMs ?? 0}ms)`,
            ),
          );
        } else if (res.friend.status === "relay") {
          flashNotice(
            L(
              `${res.friend.name}：中继在线（${res.friend.latencyMs ?? 0}ms）`,
              `${res.friend.name}: Relay online (${res.friend.latencyMs ?? 0}ms)`,
            ),
          );
        } else {
          flashNotice(L(`${res.friend.name}：当前离线`, `${res.friend.name}: Offline`), true);
        }
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("测通失败", "Probe failed"), true);
      } finally {
        setProbingId(null);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleSaveFriendAlias = useCallback(async () => {
    if (!selectedFriend) return;
    const trimmed = aliasDraft.trim();
    if (!trimmed || trimmed === selectedFriend.name) return;
    try {
      const next = await api.updateFriend(selectedFriend.deviceId, { name: trimmed });
      onSnapshotChange(next);
      flashNotice(L("已更新好友备注名", "Friend alias updated"));
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("更新失败", "Update failed"), true);
    }
  }, [selectedFriend, aliasDraft, onSnapshotChange, flashNotice, L]);

  const handleSaveFriendManualLan = useCallback(async () => {
    if (!selectedFriend) return;
    const list = manualLanDraft
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prevJoined = (selectedFriend.manualLanAddrs || []).join(",");
    if (list.join(",") === prevJoined) return;
    try {
      const next = await api.updateFriend(selectedFriend.deviceId, { manualLanAddrs: list });
      onSnapshotChange(next);
      flashNotice(L("已更新手动内网地址", "Manual LAN addresses saved"));
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
    }
  }, [selectedFriend, manualLanDraft, onSnapshotChange, flashNotice, L]);

  const handleRemoveFriend = useCallback(
    async (deviceId: string, name: string) => {
      if (confirmRemoveId !== deviceId) {
        setConfirmRemoveId(deviceId);
        return;
      }
      try {
        const next = await api.removeFriend(deviceId);
        onSnapshotChange(next);
        setConfirmRemoveId(null);
        setSelectedId(next.friends[0]?.deviceId ?? ME_SELECTION);
        flashNotice(L(`已移除好友「${name}」，其公钥已失效`, `Removed ${name}; public key revoked`));
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("移除失败", "Remove failed"), true);
      }
    },
    [confirmRemoveId, onSnapshotChange, flashNotice, L],
  );

  const handleOpenTopic = useCallback(
    async (deviceId: string) => {
      setOpeningTopicId(deviceId);
      try {
        await onOpenFriendTopic(deviceId);
      } finally {
        setOpeningTopicId(null);
      }
    },
    [onOpenFriendTopic],
  );

  const renderStatusPill = (f: FriendView) => {
    if (f.status === "lan") {
      return (
        <span className="friends-link-pill is-lan">
          <span className="friends-link-pill-dot" />
          {L("内网直连", "LAN Direct")}
          {f.latencyMs ? ` · ${f.latencyMs}ms` : ""}
        </span>
      );
    }
    if (f.status === "relay") {
      return (
        <span className="friends-link-pill is-relay">
          <span className="friends-link-pill-dot" />
          {L("中继在线", "Relay Online")}
          {f.latencyMs ? ` · ${f.latencyMs}ms` : ""}
        </span>
      );
    }
    return (
      <span className="friends-link-pill is-offline">
        <span className="friends-link-pill-dot" />
        {L("当前离线", "Offline")}
      </span>
    );
  };

  const renderStatusSub = (f: FriendView) => {
    if (f.status === "lan") {
      return `${L("内网直连", "LAN")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`;
    }
    if (f.status === "relay") {
      return `${L("中继在线", "Relay")}${f.latencyMs ? ` · ${f.latencyMs}ms` : ""}`;
    }
    return L("离线", "Offline");
  };

  const myInitial = (snapshot?.profile.displayName || L("我", "M")).slice(0, 1);

  return (
    <div className="friends-view">
      {/* Left Master Pane: Self Card + Friends List */}
      <aside className="friends-list-pane">
        <div className="friends-list-head">
          <h2 className="friends-list-title">{L("猫猫好友", "Cat Friends")}</h2>
          <div className="friends-head-actions">
            <button
              type="button"
              className="friends-btn friends-btn-soft"
              onClick={() => void handleOpenInvite()}
              disabled={creatingInvite}
              title={L("生成一次性好友邀请码", "Create one-time invite code")}
            >
              <QrCode size={14} strokeWidth={1.85} />
            </button>
            <button
              type="button"
              className="friends-btn friends-btn-primary"
              onClick={() => setAddModalOpen(true)}
            >
              <Plus size={14} strokeWidth={2} />
              <span>{L("添加", "Add")}</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          className={`friends-me-card${selectedId === ME_SELECTION ? " is-selected" : ""}`}
          onClick={() => setSelectedId(ME_SELECTION)}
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
                  onClick={() => setSelectedId(f.deviceId)}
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

      {/* Right Detail Pane */}
      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          {notice && (
            <div className={`friends-notice${notice.isError ? " is-error" : ""}`}>
              <span>{notice.text}</span>
            </div>
          )}

          {selectedId === ME_SELECTION || !selectedFriend ? (
            <>
              <div className="friends-hero">
                <div className="friends-hero-left">
                  <span className="friends-host-badge is-lg">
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
                  <div style={{ minWidth: 0 }}>
                    <div className="friends-hero-title-row">
                      <span className="friends-hero-name">
                        {snapshot?.profile.displayName || L("我的猫咖", "My Clowder")}
                      </span>
                    </div>
                    <div className="friends-hero-id">
                      {snapshot?.fingerprint || "—"}
                    </div>
                  </div>
                </div>
                <div className="friends-hero-actions">
                  <button
                    type="button"
                    className="friends-btn friends-btn-primary"
                    onClick={() => void handleOpenInvite()}
                    disabled={creatingInvite}
                  >
                    <QrCode size={14} strokeWidth={1.85} />
                    <span>{L("生成一次性邀请码", "Create Invite Code")}</span>
                  </button>
                </div>
              </div>

              <div className="friends-sec-label">
                <span>{L("本机对外名片", "Local Card")}</span>
                <span>{L("头像直选接待猫与开放范围", "Click cat avatars to pick")}</span>
              </div>

              <div className="friends-card">
                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("对外显示名", "Display Name")}</div>
                    <div className="friends-row-sub-text">
                      {L("好友清单和跨机来信中显示的称呼", "Shown in friends' contact list and messages")}
                    </div>
                  </div>
                  <input
                    className="friends-inline-input"
                    value={displayNameDraft}
                    onChange={(e) => setDisplayNameDraft(e.target.value)}
                    onBlur={handleCommitDisplayName}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                    placeholder={L("例如：政东 · Mac Mini", "e.g. Alex · Mac Mini")}
                  />
                </div>

                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("默认接待猫", "Default Reception Cat")}</div>
                    <div className="friends-row-sub-text">
                      {L(
                        `好友未指名时由 ${defaultLocalAgent?.displayName || "—"} 接待`,
                        `Handles unsolicited messages: ${defaultLocalAgent?.displayName || "—"}`,
                      )}
                    </div>
                  </div>
                  <div className="friends-avatar-picker">
                    {agents.map((a) => {
                      const picked = a.id === (snapshot?.profile.defaultCatId || defaultLocalAgent?.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          className={`friends-avatar-pick ${picked ? "is-picked" : "is-dim"}`}
                          title={L(`设为默认接待猫：${a.displayName}`, `Set default: ${a.displayName}`)}
                          onClick={() => handleSetDefaultCat(a.id)}
                        >
                          <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                          {picked && (
                            <span className="friends-avatar-check is-primary">
                              <Check size={9} strokeWidth={3} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("允许好友点名找的猫", "Cats Exposed to Friends")}</div>
                    <div className="friends-row-sub-text">
                      {L(
                        `已开放 ${localExposedAgents.length} 只（默认接待猫始终开放）`,
                        `${localExposedAgents.length} exposed (default cat is always exposed)`,
                      )}
                    </div>
                  </div>
                  <div className="friends-avatar-picker">
                    {agents.map((a) => {
                      const exposed = (snapshot?.profile.exposedCatIds ?? []).includes(a.id);
                      const isDef = a.id === (snapshot?.profile.defaultCatId || defaultLocalAgent?.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          className={`friends-avatar-pick ${exposed ? "is-picked" : "is-dim"}`}
                          title={
                            isDef
                              ? L(`${a.displayName}（默认接待猫）`, `${a.displayName} (Default)`)
                              : exposed
                                ? L(`${a.displayName}（已开放，点击隐藏）`, `${a.displayName} (Exposed, click to hide)`)
                                : L(`${a.displayName}（未开放，点击勾开）`, `${a.displayName} (Hidden, click to expose)`)
                          }
                          onClick={() => handleToggleExposeCat(a.id)}
                        >
                          <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                          {exposed && (
                            <span className="friends-avatar-check">
                              <Check size={9} strokeWidth={3} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="friends-sec-label">
                <span>{L("最近可达网络", "Nearest Reachable Transport")}</span>
                <span>{L("内网直连优先 · 中继兜底", "LAN Direct First · Relay Fallback")}</span>
              </div>

              <div className="friends-card">
                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("内网直连独立端口", "Isolated LAN Direct Listener")}</div>
                    <div className="friends-row-sub-text">
                      {L(
                        "仅收发验签加密好友包，主服务继续仅监听 127.0.0.1",
                        "Accepts signed E2EE friend packets only; main API stays loopback-only",
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`friends-toggle${snapshot?.profile.lanEnabled ? " is-on" : ""}`}
                    aria-label={L("开关内网直连", "Toggle LAN direct")}
                    onClick={() =>
                      void saveProfile(
                        { lanEnabled: !(snapshot?.profile.lanEnabled ?? true) },
                        snapshot?.profile.lanEnabled
                          ? L("已关闭内网直连，统一走中继", "LAN direct disabled; using relay")
                          : L("已开启内网直连", "LAN direct enabled"),
                      )
                    }
                  />
                </div>

                {snapshot?.profile.lanEnabled && (
                  <>
                    <div className="friends-row-item">
                      <div>
                        <div className="friends-row-label">{L("直连监听端口", "LAN Port")}</div>
                        <div className="friends-row-sub-text">
                          {snapshot.lanError
                            ? snapshot.lanError
                            : L(
                                `当前生效端口：${snapshot.effectiveLanPort || "未启动"}（0 为自动分配）`,
                                `Active port: ${snapshot.effectiveLanPort || "stopped"} (0 = auto)`,
                              )}
                        </div>
                      </div>
                      <input
                        className="friends-inline-input is-mono"
                        style={{ width: 96, minWidth: 96 }}
                        inputMode="numeric"
                        value={lanPortDraft}
                        onChange={(e) => setLanPortDraft(e.target.value.replace(/[^\d]/g, ""))}
                        onBlur={handleCommitLanPort}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") e.currentTarget.blur();
                        }}
                      />
                    </div>

                    <div className="friends-row-item">
                      <div style={{ minWidth: 0 }}>
                        <div className="friends-row-label">{L("本机可达内网地址", "Detected LAN Addresses")}</div>
                        <div className="friends-row-sub-text friends-mono">
                          {(snapshot.detectedLanAddrs || []).length > 0
                            ? snapshot.detectedLanAddrs.join(" · ")
                            : L("未检测到局域网 IPv4 地址", "No private IPv4 detected")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="friends-btn friends-btn-ghost"
                        onClick={() => void refresh()}
                      >
                        <RefreshCw size={13} strokeWidth={1.85} />
                        <span>{L("刷新", "Refresh")}</span>
                      </button>
                    </div>
                  </>
                )}

                <div className="friends-row-item">
                  <div style={{ minWidth: 0 }}>
                    <div className="friends-row-label">{L("公网盲转中继", "Public Blind Relay")}</div>
                    <div className="friends-row-sub-text friends-mono">
                      {snapshot?.relayUrl || "—"}
                    </div>
                  </div>
                  <span
                    className={`friends-link-pill ${
                      snapshot?.relayConnected ? "is-relay" : "is-offline"
                    }`}
                  >
                    <span className="friends-link-pill-dot" />
                    {snapshot?.relayConnected
                      ? L("长连在线 · 零落盘", "Connected · Stateless")
                      : (snapshot?.friends.length ?? 0) === 0
                        ? L("加好友后按需连接", "Connects on demand")
                        : L("重连中", "Reconnecting")}
                  </span>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="friends-hero">
                <div className="friends-hero-left">
                  <span className="friends-host-badge is-lg">
                    {(selectedFriend.name || "?").slice(0, 1)}
                    <span className={`friends-status-dot is-${selectedFriend.status}`} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="friends-hero-title-row">
                      <span className="friends-hero-name">{selectedFriend.name}</span>
                      {renderStatusPill(selectedFriend)}
                    </div>
                    <div className="friends-hero-id">
                      {selectedFriend.deviceName ? `${selectedFriend.deviceName} · ` : ""}
                      {selectedFriend.fingerprint}
                    </div>
                  </div>
                </div>
                <div className="friends-hero-actions">
                  <button
                    type="button"
                    className="friends-btn friends-btn-soft"
                    disabled={probingId === selectedFriend.deviceId}
                    onClick={() => void handleProbe(selectedFriend.deviceId)}
                  >
                    <RefreshCw size={13} strokeWidth={1.85} />
                    <span>
                      {probingId === selectedFriend.deviceId
                        ? L("测通中…", "Probing…")
                        : L("测通", "Probe")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="friends-btn friends-btn-primary"
                    disabled={openingTopicId === selectedFriend.deviceId}
                    onClick={() => void handleOpenTopic(selectedFriend.deviceId)}
                  >
                    <span>{L("打开独立话题", "Open Topic")}</span>
                    <ArrowUpRight size={13} strokeWidth={1.9} />
                  </button>
                </div>
              </div>

              <div className="friends-sec-label">
                <span>{L("对方开放点名的猫", "Exposed Cats")}</span>
                <span>
                  {selectedFriend.cats.length} {L("只", "cats")}
                </span>
              </div>

              <div className="friends-card">
                {selectedFriend.cats.length === 0 ? (
                  <div className="friends-row-item">
                    <span className="friends-row-sub-text">
                      {L("暂未同步对方猫列表，点右上角「测通」刷新", "No cat info yet — click Probe to sync")}
                    </span>
                  </div>
                ) : (
                  selectedFriend.cats.map((c) => {
                    const safePeerId = /^[A-Za-z0-9_-]{1,64}$/.test(selectedFriend.deviceId)
                      ? selectedFriend.deviceId
                      : shellQuote(selectedFriend.deviceId);
                    const catFlag = c.isDefault
                      ? ""
                      : ` --cat ${shellQuote(c.id || c.name)}`;
                    const cmd = `clowder friend send ${safePeerId}${catFlag} '...'`;
                    return (
                      <div key={c.id || c.name} className="friends-cat-row">
                        <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.control} />
                        <div className="friends-cat-info">
                          <div className="friends-cat-name-row">
                            <span>{c.name}</span>
                            {c.isDefault && (
                              <span className="friends-tag">{L("默认接待", "Default")}</span>
                            )}
                          </div>
                          {c.role && <div className="friends-cat-role">{c.role}</div>}
                        </div>
                        <button
                          type="button"
                          className="friends-btn friends-btn-ghost"
                          onClick={() =>
                            void handleCopyText(cmd, L("点名命令已复制", "Command copied"))
                          }
                        >
                          <Copy size={13} strokeWidth={1.85} />
                          <span>{L("复制命令", "Copy CLI")}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="friends-sec-label">
                <span>{L("最近可达路径与备注", "Reachability & Alias")}</span>
                <span>{L("内网优先 · 中继兜底", "LAN First · Relay Fallback")}</span>
              </div>

              <div className="friends-card">
                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("好友备注名", "Alias")}</div>
                    <div className="friends-row-sub-text">
                      {L("同步更新对应独立话题标题", "Also updates the friend's dedicated topic title")}
                    </div>
                  </div>
                  <input
                    className="friends-inline-input"
                    value={aliasDraft}
                    onChange={(e) => setAliasDraft(e.target.value)}
                    onBlur={() => void handleSaveFriendAlias()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                  />
                </div>

                <div className="friends-row-item">
                  <div style={{ minWidth: 0 }}>
                    <div className="friends-row-label">{L("自动探测内网地址", "Auto LAN Addresses")}</div>
                    <div className="friends-row-sub-text friends-mono">
                      {selectedFriend.lanAddrs.length > 0
                        ? selectedFriend.lanAddrs.join(" · ")
                        : L("未通告内网地址，自动走中继", "None announced — uses relay")}
                    </div>
                  </div>
                  <span className="friends-tag">
                    {selectedFriend.status === "lan"
                      ? L("当前使用", "Active")
                      : selectedFriend.lanAddrs.length > 0
                        ? L("备用", "Standby")
                        : L("未配置", "None")}
                  </span>
                </div>

                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("手动补充内网地址", "Manual LAN Address")}</div>
                    <div className="friends-row-sub-text">
                      {L("支持多个，逗号分隔，如 10.0.1.8:18991", "Comma-separated, e.g. 10.0.1.8:18991")}
                    </div>
                  </div>
                  <input
                    className="friends-inline-input is-mono"
                    value={manualLanDraft}
                    onChange={(e) => setManualLanDraft(e.target.value)}
                    onBlur={() => void handleSaveFriendManualLan()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                    }}
                    placeholder="192.168.x.x:18991"
                  />
                </div>

                <div className="friends-row-item">
                  <div style={{ minWidth: 0 }}>
                    <div className="friends-row-label">{L("公网中继", "Blind Relay")}</div>
                    <div className="friends-row-sub-text friends-mono">
                      {selectedFriend.relayUrl || snapshot?.relayUrl || "—"}
                    </div>
                  </div>
                  <span className="friends-tag">
                    {selectedFriend.status === "relay"
                      ? L("当前使用", "Active")
                      : L("兜底通道", "Fallback")}
                  </span>
                </div>

                <div className="friends-row-item">
                  <div>
                    <div className="friends-row-label">{L("信任关系", "Trust")}</div>
                    <div className="friends-row-sub-text">
                      {L("移除后对方公钥立即作废，无法再发消息", "Removing revokes their key immediately")}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="friends-btn friends-btn-danger"
                    onClick={() => void handleRemoveFriend(selectedFriend.deviceId, selectedFriend.name)}
                  >
                    <Trash2 size={13} strokeWidth={1.85} />
                    <span>
                      {confirmRemoveId === selectedFriend.deviceId
                        ? L("再点确认移除", "Confirm Remove")
                        : L("移除好友", "Remove")}
                    </span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      {/* One-time Invite Pass Ticket Dialog (C3) */}
      {inviteModal && activeInviteDisplay && (
        <div className="friends-modal-scrim" onClick={() => setInviteModal(null)}>
          <div className="friends-modal friends-modal-pass" onClick={(e) => e.stopPropagation()}>
            <div className="friends-modal-head">
              <div className="friends-modal-title-wrap">
                <span className="friends-brand-emblem" aria-hidden="true">
                  <img src="/icon-192.png" alt="" />
                </span>
                <h3 className="friends-modal-title">
                  {L("猫咖好友通行证", "Clowder Friend Pass")}
                </h3>
              </div>
              <button
                type="button"
                className="friends-btn friends-btn-ghost"
                onClick={() => setInviteModal(null)}
                aria-label={L("关闭", "Close")}
              >
                <X size={15} strokeWidth={1.9} />
              </button>
            </div>
            <div className="friends-modal-body">
              <div className="friends-pass-ticket">
                <div className="friends-pass-main">
                  <span className="friends-pass-watermark" aria-hidden="true">
                    <PawPrint size={38} strokeWidth={1.5} />
                  </span>

                  <div className="friends-pass-top">
                    <span className="friends-pass-brand">
                      <PawPrint size={12.5} strokeWidth={2.1} />
                      <span>CLOWDER PASS</span>
                    </span>
                    <span
                      className={`friends-link-pill ${
                        activeInviteDisplay.showingShort ? "is-lan" : "is-offline"
                      }`}
                    >
                      <span className="friends-link-pill-dot" />
                      <span>
                        {activeInviteDisplay.showingShort
                          ? inviteModal.lanAddrs.length > 0
                            ? L("内网 + 中继", "LAN + Relay")
                            : L("官方中继", "Blind Relay")
                          : L("离线码", "Offline Code")}
                      </span>
                    </span>
                  </div>

                  <button
                    type="button"
                    className="friends-pass-code-btn"
                    title={L("点击复制邀请码", "Click to copy invite code")}
                    onClick={() => {
                      setInviteCopied(true);
                      void handleCopyText(
                        activeInviteDisplay.code,
                        L("一次性邀请码已复制（24h 有效）", "Invite code copied (valid 24h)"),
                      );
                    }}
                  >
                    <div
                      className={`friends-pass-code-text${
                        activeInviteDisplay.showingShort ? "" : " is-offline"
                      }`}
                    >
                      {activeInviteDisplay.code}
                    </div>
                    <div className={`friends-pass-code-hint${inviteCopied ? " is-copied" : ""}`}>
                      {inviteCopied ? (
                        <>
                          <Check size={12} strokeWidth={2.3} />
                          <span>{L("已复制到剪贴板", "Copied to clipboard")}</span>
                        </>
                      ) : (
                        <>
                          <Copy size={12} strokeWidth={1.9} />
                          <span>{L("点击复制短码 · 24h 一次有效", "Click to copy · 24h single-use")}</span>
                        </>
                      )}
                    </div>
                  </button>

                  <div className="friends-pass-bottom">
                    <span className="friends-pass-host">
                      <span className="friends-cat-stack">
                        {inviteModal.exposedCats.slice(0, 4).map((c) => (
                          <span key={c.id || c.name} title={c.name}>
                            <AgentAvatar agent={friendCatToAgent(c)} size={AVATAR_SIZE.compact} />
                          </span>
                        ))}
                      </span>
                      <span className="friends-pass-host-name">
                        {inviteModal.displayName}
                        {inviteModal.exposedCats.length > 0
                          ? L(` · ${inviteModal.exposedCats.length} 只猫`, ` · ${inviteModal.exposedCats.length} cats`)
                          : ""}
                      </span>
                    </span>
                    <span className="friends-pass-e2ee">E2EE</span>
                  </div>
                </div>

                {activeInviteDisplay.qrDataUrl && (
                  <div className="friends-pass-stub">
                    <div className="friends-pass-qr-box">
                      <img
                        src={activeInviteDisplay.qrDataUrl}
                        alt={L("好友邀请二维码", "Friend invite QR code")}
                        className="friends-pass-qr-img"
                      />
                      {activeInviteDisplay.showCenterBadge && (
                        <span className="friends-pass-qr-center" aria-hidden="true">
                          <img src="/icon-192.png" alt="" />
                        </span>
                      )}
                    </div>
                    <span className="friends-pass-qr-cap">{L("当面扫码", "Scan in person")}</span>
                  </div>
                )}
              </div>

              <div className="friends-modal-foot friends-pass-foot">
                <div className="friends-pass-foot-left">
                  <button
                    type="button"
                    className="friends-btn friends-btn-ghost"
                    disabled={creatingInvite}
                    onClick={() => void handleOpenInvite()}
                  >
                    <RefreshCw
                      size={12.5}
                      strokeWidth={1.9}
                      className={creatingInvite ? "is-spinning" : undefined}
                    />
                    <span>{creatingInvite ? L("生成中…", "Rotating…") : L("换一个", "Rotate")}</span>
                  </button>
                  {activeInviteDisplay.hasOfflineAlternative && (
                    <button
                      type="button"
                      className="friends-pass-mode-link"
                      onClick={() => {
                        setInviteCopied(false);
                        setInviteViewMode((m) => (m === "short" ? "offline" : "short"));
                      }}
                    >
                      {activeInviteDisplay.showingShort
                        ? L("离线码", "Offline")
                        : L("切短码", "Short code")}
                    </button>
                  )}
                </div>
                <div className="friends-pass-foot-right">
                  <button
                    type="button"
                    className="friends-btn friends-btn-soft"
                    onClick={() => {
                      const msg = L(
                        `来我的猫咖串门，在「好友 → 添加」粘贴邀请码：${activeInviteDisplay.code}`,
                        `Join my Clowder! Paste this invite in Friends → Add: ${activeInviteDisplay.code}`,
                      );
                      setInviteCopied(true);
                      void handleCopyText(
                        msg,
                        L("已复制带邀请语的消息，直接发微信/飞书即可", "Invite message copied"),
                      );
                    }}
                  >
                    <Share2 size={12.5} strokeWidth={1.9} />
                    <span>{L("带邀请语", "With Note")}</span>
                  </button>
                  <button
                    type="button"
                    className="friends-btn friends-btn-primary"
                    onClick={() => {
                      setInviteCopied(true);
                      void handleCopyText(
                        activeInviteDisplay.code,
                        L("一次性邀请码已复制（24h 有效）", "Invite code copied (valid 24h)"),
                      );
                    }}
                  >
                    {inviteCopied ? (
                      <Check size={13} strokeWidth={2.2} />
                    ) : (
                      <Copy size={13} strokeWidth={1.85} />
                    )}
                    <span>
                      {inviteCopied
                        ? L("已复制", "Copied")
                        : activeInviteDisplay.showingShort
                          ? L("复制短码", "Copy Code")
                          : L("复制离线码", "Copy Offline")}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add Friend Dialog */}
      {addModalOpen && (
        <div className="friends-modal-scrim" onClick={() => setAddModalOpen(false)}>
          <div className="friends-modal" onClick={(e) => e.stopPropagation()}>
            <div className="friends-modal-head">
              <h3 className="friends-modal-title">{L("添加猫猫好友", "Add Cat Friend")}</h3>
              <button
                type="button"
                className="friends-btn friends-btn-ghost"
                onClick={() => setAddModalOpen(false)}
                aria-label={L("关闭", "Close")}
              >
                <X size={15} strokeWidth={1.9} />
              </button>
            </div>
            <div className="friends-modal-body">
              <p className="friends-modal-desc">
                {L(
                  "输入短码或直接粘贴朋友发来的整段邀请消息，自动按「内网优先 → 官方中继」完成双向加密握手。",
                  "Enter a short code or paste the invite message to complete an E2EE handshake (LAN first, relay fallback).",
                )}
              </p>
              <div className="friends-add-code-card">
                <textarea
                  className={`friends-add-input${
                    detectedAddInvite.kind === "short" ? " is-short" : ""
                  }`}
                  rows={detectedAddInvite.kind === "compact" || detectedAddInvite.kind === "legacy" ? 3 : 2}
                  value={addCode}
                  onChange={(e) => setAddCode(e.target.value)}
                  placeholder={L("CAT-7K9P-X3M2，或粘贴整段邀请消息", "CAT-7K9P-X3M2 or paste invite message")}
                  spellCheck={false}
                />
                <div
                  className={`friends-add-detect${
                    detectedAddInvite.kind === "short" ||
                    detectedAddInvite.kind === "compact" ||
                    detectedAddInvite.kind === "legacy"
                      ? " is-ok"
                      : ""
                  }`}
                >
                  {detectedAddInvite.kind === "short" && (
                    <>
                      <Check size={12} strokeWidth={2.2} />
                      <span>
                        {L(
                          `已识别猫咖短码：${detectedAddInvite.normalized}`,
                          `Detected short code: ${detectedAddInvite.normalized}`,
                        )}
                      </span>
                    </>
                  )}
                  {detectedAddInvite.kind === "compact" && (
                    <>
                      <Check size={12} strokeWidth={2.2} />
                      <span>{L("已识别精简离线邀请码", "Detected compact offline invite")}</span>
                    </>
                  )}
                  {detectedAddInvite.kind === "legacy" && (
                    <>
                      <Check size={12} strokeWidth={2.2} />
                      <span>{L("已兼容旧版邀请码", "Detected legacy invite code")}</span>
                    </>
                  )}
                  {(detectedAddInvite.kind === "empty" || detectedAddInvite.kind === "unknown") && (
                    <span>
                      {L(
                        "支持短码（CAT-XXXX-XXXX）、离线码及整段微信/飞书消息自动提取",
                        "Supports CAT-XXXX-XXXX short codes, offline codes, or pasted chat messages",
                      )}
                    </span>
                  )}
                </div>
              </div>
              <input
                className="friends-alias-input"
                value={addAlias}
                onChange={(e) => setAddAlias(e.target.value)}
                placeholder={L("可选备注名（留空使用对方对外显示名）", "Optional alias")}
              />
              <div className="friends-modal-foot">
                <button
                  type="button"
                  className="friends-btn friends-btn-ghost"
                  onClick={() => setAddModalOpen(false)}
                >
                  {L("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="friends-btn friends-btn-primary"
                  disabled={addingFriend || !addCode.trim()}
                  onClick={() => void handleConfirmAdd()}
                >
                  <span>{addingFriend ? L("握手中…", "Connecting…") : L("验证并添加", "Verify & Add")}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
