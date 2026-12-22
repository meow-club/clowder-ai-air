import { useSyncExternalStore } from "react";
import { subscribeGlobalEvents } from "./api/sse.ts";
import { isDesktopApp, subscribeDesktopSystemState, type DesktopSystemState } from "./desktopBridge.ts";
import { fetchDesktopSystemState } from "./desktopSystem.ts";
import { resolveFriendOwnerTrustState, type FriendOwnerTrustState } from "./friendPrivacy.ts";
import { relayClient } from "./relayClient.ts";

const listeners = new Set<() => void>();
let snapshot: FriendOwnerTrustState | undefined;
let stop: (() => void) | undefined;

function readTrust(st?: DesktopSystemState | null) {
  return resolveFriendOwnerTrustState({
    isRemote: relayClient.isRemoteMode(),
    isDesktop: isDesktopApp(),
    canApproveFriendActions: st?.canApproveFriendActions,
  });
}

function getSnapshot() {
  return snapshot ??= readTrust();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1 && isDesktopApp() && !relayClient.isRemoteMode()) {
    let revision = 0;
    function update(st?: DesktopSystemState | null) {
      revision++;
      const next = readTrust(st);
      if (next.kind === snapshot?.kind) return;
      snapshot = next;
      listeners.forEach(fn => fn());
    }
    async function refresh() {
      update();
      const current = revision;
      const st = await fetchDesktopSystemState();
      if (current === revision) update(st);
    }
    const offState = subscribeDesktopSystemState(update);
    const offEvents = subscribeGlobalEvents({ onReconnect: refresh });
    void refresh();
    stop = () => {
      revision++;
      offState();
      offEvents();
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      stop?.();
      stop = undefined;
      snapshot = undefined;
    }
  };
}

export function useFriendOwnerTrust() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
