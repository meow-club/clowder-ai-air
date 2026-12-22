import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type FriendActiveInvite, type FriendsSnapshot, type FriendView } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { useFriendOwnerTrust } from "../lib/useFriendOwnerTrust";
import { AddFriendModal } from "./friends/AddFriendModal";
import { FriendDetailPane } from "./friends/FriendDetailPane";
import { FriendInviteModal } from "./friends/FriendInviteModal";
import { FriendsListPane } from "./friends/FriendsListPane";
import { ME_SELECTION } from "./friends/friendsUtils";
import { MyProfilePane } from "./friends/MyProfilePane";
import "./FriendsView.css";

interface FriendsViewProps {
  agents: Agent[];
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
}

function formatFriendProbeNotice(
  friend: FriendView,
  L: ReturnType<typeof useI18n>["L"],
): { text: string; isError: boolean } {
  if (friend.status === "lan") {
    return {
      text: L(`${friend.name}：内网直连通（${friend.latencyMs ?? 0}ms）`, `${friend.name}: LAN direct (${friend.latencyMs ?? 0}ms)`),
      isError: false,
    };
  }
  if (friend.status === "relay") {
    return {
      text: L(`${friend.name}：中继在线（${friend.latencyMs ?? 0}ms）`, `${friend.name}: Relay online (${friend.latencyMs ?? 0}ms)`),
      isError: false,
    };
  }
  return { text: L(`${friend.name}：当前离线`, `${friend.name}: Offline`), isError: true };
}

function useFriendsInviteAndCopy(flashNotice: (text: string, isError?: boolean) => void) {
  const { L } = useI18n();
  const [inviteModal, setInviteModal] = useState<FriendActiveInvite | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);

  const handleOpenInvite = useCallback(async () => {
    setCreatingInvite(true);
    try {
      setInviteModal(await api.createFriendInvite());
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : L("生成邀请码失败", "Failed to create invite"), true);
    } finally {
      setCreatingInvite(false);
    }
  }, [flashNotice, L]);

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

  return { inviteModal, setInviteModal, creatingInvite, handleOpenInvite, handleCopyText };
}

function useFriendsActions({
  snapshot,
  onSnapshotChange,
  onOpenFriendTopic,
  flashNotice,
}: {
  snapshot: FriendsSnapshot | null;
  onSnapshotChange: (next: FriendsSnapshot) => void;
  onOpenFriendTopic: (deviceId: string) => void | Promise<void>;
  flashNotice: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  const [loading, setLoading] = useState(!snapshot);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [openingTopicId, setOpeningTopicId] = useState<string | null>(null);
  const refreshSeqRef = useRef(0);
  const inviteAndCopy = useFriendsInviteAndCopy(flashNotice);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const next = await api.getFriends();
      if (seq === refreshSeqRef.current) onSnapshotChange(next);
    } catch (err) {
      if (seq === refreshSeqRef.current) {
        flashNotice(err instanceof Error ? err.message : L("加载好友清单失败", "Failed to load friends"), true);
      }
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, [onSnapshotChange, flashNotice, L]);

  useEffect(() => { void refresh(); }, [refresh]);

  const saveProfile = useCallback(
    async (patch: Parameters<typeof api.updateFriendsProfile>[0], successText?: string): Promise<boolean> => {
      try {
        onSnapshotChange(await api.updateFriendsProfile(patch));
        if (successText) flashNotice(successText);
        return true;
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("保存失败", "Save failed"), true);
        return false;
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleProbe = useCallback(
    async (deviceId: string) => {
      setProbingId(deviceId);
      try {
        const res = await api.probeFriend(deviceId);
        onSnapshotChange(res.snapshot);
        const msg = formatFriendProbeNotice(res.friend, L);
        flashNotice(msg.text, msg.isError);
      } catch (err) {
        flashNotice(err instanceof Error ? err.message : L("测通失败", "Probe failed"), true);
      } finally {
        setProbingId(null);
      }
    },
    [onSnapshotChange, flashNotice, L],
  );

  const handleOpenTopic = useCallback(
    async (deviceId: string) => {
      setOpeningTopicId(deviceId);
      try { await onOpenFriendTopic(deviceId); } finally { setOpeningTopicId(null); }
    },
    [onOpenFriendTopic],
  );

  return {
    loading, probingId, openingTopicId, ...inviteAndCopy,
    refresh, saveProfile, handleProbe, handleOpenTopic,
  };
}

export function FriendsView({ agents, snapshot, onSnapshotChange, onOpenFriendTopic }: FriendsViewProps) {
  const { L } = useI18n();
  const ownerTrust = useFriendOwnerTrust();
  const [selectedId, setSelectedId] = useState<string>(ME_SELECTION);
  const [notice, setNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [returnFriendId, setReturnFriendId] = useState<string | null>(null);
  const [highlightExposedCats, setHighlightExposedCats] = useState(false);

  const flashNotice = useCallback((text: string, isError = false) => setNotice({ text, isError }), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.isError ? 5000 : 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!highlightExposedCats) return;
    const timer = window.setTimeout(() => setHighlightExposedCats(false), 3200);
    return () => window.clearTimeout(timer);
  }, [highlightExposedCats]);

  const actions = useFriendsActions({ snapshot, onSnapshotChange, onOpenFriendTopic, flashNotice });

  useEffect(() => {
    if (!snapshot) return;
    if (selectedId !== ME_SELECTION && !snapshot.friends.some((f) => f.deviceId === selectedId)) {
      setSelectedId(snapshot.friends[0]?.deviceId ?? ME_SELECTION);
    }
  }, [snapshot, selectedId]);

  const selectedFriend: FriendView | null = useMemo(
    () => (!snapshot || selectedId === ME_SELECTION ? null : snapshot.friends.find((f) => f.deviceId === selectedId) ?? null),
    [snapshot, selectedId],
  );
  const returnFriend = useMemo(
    () => (returnFriendId ? snapshot?.friends.find((f) => f.deviceId === returnFriendId) ?? null : null),
    [snapshot, returnFriendId],
  );
  const onlineFriendsCount = useMemo(
    () => (snapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [snapshot],
  );
  const localExposedAgents = useMemo(() => {
    const ids = new Set(snapshot?.profile.exposedCatIds ?? []);
    const matched = agents.filter((a) => ids.has(a.id));
    return matched.length > 0 ? matched : [];
  }, [agents, snapshot]);
  const defaultLocalAgent = useMemo(() => {
    const defId = snapshot?.profile.defaultCatId;
    return agents.find((a) => a.id === defId) ?? localExposedAgents[0] ?? agents[0] ?? null;
  }, [agents, localExposedAgents, snapshot]);
  const myInitial = (snapshot?.profile.displayName || L("我", "M")).slice(0, 1);

  const handleGoToMyProfile = useCallback((friendId: string) => {
    setReturnFriendId(friendId);
    setHighlightExposedCats(true);
    setSelectedId(ME_SELECTION);
  }, []);

  const handleReturnToFriend = useCallback(() => {
    const target = returnFriendId;
    setReturnFriendId(null);
    setHighlightExposedCats(false);
    if (target) {
      setSelectedId(target);
      void actions.refresh();
    }
  }, [returnFriendId, actions]);

  return (
    <div className="friends-view">
      <FriendsListPane
        mobile={ownerTrust.kind === "mobile"}
        snapshot={snapshot} loading={actions.loading} selectedId={selectedId} myInitial={myInitial}
        localExposedAgents={localExposedAgents} onlineFriendsCount={onlineFriendsCount}
        creatingInvite={actions.creatingInvite}
        onSelect={(id) => {
          setSelectedId(id);
          if (id !== ME_SELECTION) {
            setHighlightExposedCats(false);
          }
        }}
        onOpenInvite={() => void actions.handleOpenInvite()} onOpenAdd={() => setAddModalOpen(true)}
      />
      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          {notice && <div className={`friends-notice${notice.isError ? " is-error" : ""}`}><span>{notice.text}</span></div>}
          {selectedId === ME_SELECTION || !selectedFriend ? (
            <MyProfilePane
              agents={agents} snapshot={snapshot} ownerTrust={ownerTrust} myInitial={myInitial}
              localExposedAgents={localExposedAgents} defaultLocalAgent={defaultLocalAgent}
              creatingInvite={actions.creatingInvite}
              highlightExposedCats={highlightExposedCats}
              returnFriendName={returnFriend?.name ?? null}
              onReturnToFriend={returnFriend ? handleReturnToFriend : undefined}
              onOpenInvite={() => void actions.handleOpenInvite()}
              onRefresh={() => void actions.refresh()} onSaveProfile={actions.saveProfile} onFlashNotice={flashNotice}
            />
          ) : (
            <FriendDetailPane
              friend={selectedFriend}
              agents={agents}
              globalExposedCatIds={snapshot?.profile.exposedCatIds ?? []}
              ownerTrust={ownerTrust}
              fallbackRelayUrl={snapshot?.relayUrl}
              publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled)}
              probing={actions.probingId === selectedFriend.deviceId}
              openingTopic={actions.openingTopicId === selectedFriend.deviceId}
              onProbe={(id) => void actions.handleProbe(id)}
              onOpenTopic={(id) => void actions.handleOpenTopic(id)}
              onGoToMyProfile={handleGoToMyProfile}
              onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
              onSnapshotChange={onSnapshotChange}
              onAfterRemove={(next) => { onSnapshotChange(next); setSelectedId(next.friends[0]?.deviceId ?? ME_SELECTION); }}
              onFlashNotice={flashNotice}
            />
          )}
        </div>
      </section>
      {actions.inviteModal && (
        <FriendInviteModal
          invite={actions.inviteModal} creatingInvite={actions.creatingInvite}
          onRotate={() => void actions.handleOpenInvite()}
          onCopyText={(text, ok) => void actions.handleCopyText(text, ok)}
          onClose={() => actions.setInviteModal(null)}
        />
      )}
      {addModalOpen && (
        <AddFriendModal
          publicRelayDisabled={Boolean(snapshot?.publicRelayDisabled)}
          onClose={() => setAddModalOpen(false)}
          onAdded={(deviceId, next) => { onSnapshotChange(next); setSelectedId(deviceId); setAddModalOpen(false); }}
          onFlashNotice={flashNotice}
        />
      )}
    </div>
  );
}
