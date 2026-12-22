import { req, reqOwnerSensitive } from "./client.ts";
import type { Topic } from "./topics.ts";

export interface RelayPairedClient {
  clientId: string;
  name: string;
  signPub: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export type FriendTransportVia = "lan" | "relay" | "offline";

export interface FriendCat {
  id: string;
  name: string;
  role?: string;
  color?: string;
  avatar?: string;
  adapter?: string;
  isDefault?: boolean;
}

export interface FriendProfileConfig {
  displayName: string;
  defaultCatId?: string;
  exposedCatIds?: string[];
  lanEnabled: boolean;
  lanPort: number;
  extraLanAddrs?: string[];
}

export interface FriendView {
  deviceId: string;
  fingerprint: string;
  replyPolicy?: "ask_before_send" | "auto" | string;
  shareNote?: string;
  exposedCatIds?: string[];
  name: string;
  deviceName?: string;
  relayUrl?: string;
  lanAddrs: string[];
  manualLanAddrs: string[];
  cats: FriendCat[];
  topicId?: string;
  addedAt: string;
  lastContactAt?: string;
  status: FriendTransportVia;
  latencyMs?: number;
  activeAddr?: string;
}

export interface FriendsSnapshot {
  deviceId: string;
  fingerprint: string;
  profile: FriendProfileConfig;
  exposedCats: FriendCat[];
  effectiveLanPort: number;
  detectedLanAddrs: string[];
  lanListening: boolean;
  lanError?: string;
  relayUrl: string;
  relayConnected: boolean;
  relayError?: string;
  publicRelayDisabled?: boolean;
  friends: FriendView[];
}

export interface FriendActiveInvite {
  code: string;
  shortCode?: string;
  offlineCode?: string;
  mode?: "short" | "offline";
  qrSvg?: string;
  qrHasCenter?: boolean;
  offlineQrSvg?: string;
  expiresAt: string;
  deviceId: string;
  fingerprint: string;
  displayName: string;
  lanAddrs: string[];
  relayUrl: string;
  exposedCats: FriendCat[];
}

export interface FriendSendResult {
  delivered: boolean;
  offline?: boolean;
  friendDeviceId: string;
  friendName: string;
  targetCat: string;
  threadId: string;
  via: FriendTransportVia;
  latencyMs?: number;
  error?: string;
}

export interface RelayStatusView {
  enabled: boolean;
  remoteDisabled?: boolean;
  publicRelayDisabled?: boolean;
  connected: boolean;
  lastError?: string;
  relayUrl: string;
  defaultRelayUrl: string;
  customRelayUrl: string;
  usingCustom: boolean;
  hasToken: boolean;
  deviceId: string;
  fingerprint: string;
  deviceName: string;
  activeSessions: number;
  clients: RelayPairedClient[];
}

export interface RelayActivePairing {
  url: string;
  qrSvg: string;
  expiresAt: string;
  deviceId: string;
  deviceName: string;
  fingerprint: string;
}

export const friendsApi = {
  getRelayStatus: () => req<RelayStatusView>("/api/v1/relay/status"),
  updateRelayConfig: (patch: {
    enabled?: boolean;
    relayUrl?: string;
    token?: string;
    clearToken?: boolean;
    deviceName?: string;
  }) =>
    req<RelayStatusView>("/api/v1/relay/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  createRelayPairing: () =>
    req<RelayActivePairing>("/api/v1/relay/pair", {
      method: "POST",
    }),
  renameRelayClient: (clientId: string, name: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),
  revokeRelayClient: (clientId: string) =>
    req<RelayStatusView>(`/api/v1/relay/clients/${encodeURIComponent(clientId)}`, {
      method: "DELETE",
    }),

  getFriends: () => req<FriendsSnapshot>("/api/v1/friends"),
  updateFriendsProfile: (patch: {
    displayName?: string;
    defaultCatId?: string;
    exposedCatIds?: string[];
    lanEnabled?: boolean;
    lanPort?: number;
    extraLanAddrs?: string[];
  }) => {
    const sensitive =
      patch.defaultCatId !== undefined || patch.exposedCatIds !== undefined;
    if (sensitive) {
      return reqOwnerSensitive<FriendsSnapshot>(
        "/api/v1/friends/profile",
        "PATCH",
        patch,
      );
    }
    return req<FriendsSnapshot>("/api/v1/friends/profile", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
  createFriendInvite: () =>
    req<FriendActiveInvite>("/api/v1/friends/invite", {
      method: "POST",
      body: "{}",
    }),
  addFriend: (code: string, alias = "") =>
    req<{ friend: FriendView; via: FriendTransportVia; snapshot: FriendsSnapshot }>(
      "/api/v1/friends/add",
      {
        method: "POST",
        body: JSON.stringify({ code, alias }),
      },
    ),
  updateFriend: (
    deviceId: string,
    patch: {
      name?: string;
      manualLanAddrs?: string[];
      replyPolicy?: "ask_before_send" | "auto";
      shareNote?: string;
      exposedCatIds?: string[];
    },
  ) => {
    const sensitive =
      patch.replyPolicy !== undefined ||
      patch.shareNote !== undefined ||
      patch.exposedCatIds !== undefined;
    const path = `/api/v1/friends/${encodeURIComponent(deviceId)}`;
    if (sensitive) {
      return reqOwnerSensitive<FriendsSnapshot>(path, "PATCH", patch);
    }
    return req<FriendsSnapshot>(path, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
  removeFriend: (deviceId: string) =>
    req<FriendsSnapshot>(`/api/v1/friends/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    }),
  probeFriend: (deviceId: string) =>
    req<{ friend: FriendView; snapshot: FriendsSnapshot }>(
      `/api/v1/friends/${encodeURIComponent(deviceId)}/probe`,
      { method: "POST", body: "{}" },
    ),
  ensureFriendTopic: (deviceId: string) =>
    req<Topic>(`/api/v1/friends/${encodeURIComponent(deviceId)}/topic`, {
      method: "POST",
      body: "{}",
    }),
  sendFriendMessage: (payload: {
    friend: string;
    cat?: string;
    text: string;
    threadId?: string;
    topicId?: string;
    agentId?: string;
  }) =>
    req<FriendSendResult>("/api/v1/friends/send", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
