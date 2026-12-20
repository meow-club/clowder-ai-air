import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type FriendActiveInvite, type FriendsSnapshot, type FriendView } from "../lib/api";
import { useI18n } from "../lib/i18n";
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
  const [inviteModal, setInviteModal] = useState<FriendActiveInvite | null>(null);
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);

  const refreshSeqRef = useRef(0);

  const flashNotice = useCallback((text: string, isError = false) => {
    setNotice({ text, isError });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const next = await api.getFriends();
      if (seq !== refreshSeqRef.current) return;
      onSnapshotChange(next);
    } catch (err) {
      if (seq === refreshSeqRef.current) {
        flashNotice(err instanceof Error ? err.message : L("加载好友清单失败", "Failed to load friends"), true);
      }
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false);
    }
  }, [onSnapshotChange, flashNotice, L]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!snapshot) return;
    if (selectedId !== ME_SELECTION && !snapshot.friends.some((f) => f.deviceId === selectedId)) {
      setSelectedId(snapshot.friends[0]?.deviceId ?? ME_SELECTION);
    }
  }, [snapshot, selectedId]);

  const selectedFriend: FriendView | null = useMemo(() => {
    if (!snapshot || selectedId === ME_SELECTION) return null;
    return snapshot.friends.find((f) => f.deviceId === selectedId) ?? null;
  }, [snapshot, selectedId]);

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

  const handleOpenInvite = useCallback(async () => {
    setCreatingInvite(true);
    try {
      const inv = await api.createFriendInvite();
      setInviteModal(inv);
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

  const myInitial = (snapshot?.profile.displayName || L("我", "M")).slice(0, 1);

  return (
    <div className="friends-view">
      <FriendsListPane
        snapshot={snapshot}
        loading={loading}
        selectedId={selectedId}
        myInitial={myInitial}
        localExposedAgents={localExposedAgents}
        onlineFriendsCount={onlineFriendsCount}
        creatingInvite={creatingInvite}
        onSelect={setSelectedId}
        onOpenInvite={() => void handleOpenInvite()}
        onOpenAdd={() => setAddModalOpen(true)}
      />

      <section className="friends-detail-pane">
        <div className="friends-detail-inner">
          {notice && (
            <div className={`friends-notice${notice.isError ? " is-error" : ""}`}>
              <span>{notice.text}</span>
            </div>
          )}

          {selectedId === ME_SELECTION || !selectedFriend ? (
            <MyProfilePane
              agents={agents}
              snapshot={snapshot}
              myInitial={myInitial}
              localExposedAgents={localExposedAgents}
              defaultLocalAgent={defaultLocalAgent}
              creatingInvite={creatingInvite}
              onOpenInvite={() => void handleOpenInvite()}
              onRefresh={() => void refresh()}
              onSaveProfile={saveProfile}
              onFlashNotice={flashNotice}
            />
          ) : (
            <FriendDetailPane
              friend={selectedFriend}
              fallbackRelayUrl={snapshot?.relayUrl}
              probing={probingId === selectedFriend.deviceId}
              openingTopic={openingTopicId === selectedFriend.deviceId}
              onProbe={(id) => void handleProbe(id)}
              onOpenTopic={(id) => void handleOpenTopic(id)}
              onCopyText={(text, ok) => void handleCopyText(text, ok)}
              onSnapshotChange={onSnapshotChange}
              onAfterRemove={(next) => {
                onSnapshotChange(next);
                setSelectedId(next.friends[0]?.deviceId ?? ME_SELECTION);
              }}
              onFlashNotice={flashNotice}
            />
          )}
        </div>
      </section>

      {inviteModal && (
        <FriendInviteModal
          invite={inviteModal}
          creatingInvite={creatingInvite}
          onRotate={() => void handleOpenInvite()}
          onCopyText={(text, ok) => void handleCopyText(text, ok)}
          onClose={() => setInviteModal(null)}
        />
      )}

      {addModalOpen && (
        <AddFriendModal
          onClose={() => setAddModalOpen(false)}
          onAdded={(deviceId, next) => {
            onSnapshotChange(next);
            setSelectedId(deviceId);
            setAddModalOpen(false);
          }}
          onFlashNotice={flashNotice}
        />
      )}
    </div>
  );
}
