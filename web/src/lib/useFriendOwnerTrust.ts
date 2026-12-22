import { useEffect, useState } from "react";
import {
  getDesktopBridgeInfo,
  isDesktopApp,
  subscribeDesktopSystemState,
} from "./desktopBridge.ts";
import { fetchDesktopSystemState } from "./desktopSystem.ts";
import {
  resolveFriendOwnerTrustState,
  type FriendOwnerTrustState,
} from "./friendPrivacy.ts";
import { relayClient } from "./relayClient.ts";

function readInitialTrust(): FriendOwnerTrustState {
  const isRemote = relayClient.isRemoteMode();
  const bridge = getDesktopBridgeInfo();
  const isDesktop = bridge !== null;
  return resolveFriendOwnerTrustState({
    isRemote,
    isDesktop,
    canApproveFriendActions: bridge?.canApproveFriendActions,
  });
}

let cachedLiveTrust: FriendOwnerTrustState | null = null;
let liveSyncStarted = false;
const listeners = new Set<(st: FriendOwnerTrustState) => void>();

function notifyTrust(next: FriendOwnerTrustState) {
  if (
    cachedLiveTrust &&
    cachedLiveTrust.trusted === next.trusted &&
    cachedLiveTrust.kind === next.kind
  ) {
    return;
  }
  cachedLiveTrust = next;
  for (const fn of Array.from(listeners)) {
    try {
      fn(next);
    } catch {
      // isolate subscriber errors
    }
  }
}

export async function refreshFriendOwnerTrust(): Promise<FriendOwnerTrustState> {
  if (relayClient.isRemoteMode()) {
    const next: FriendOwnerTrustState = { trusted: true, kind: "mobile" };
    notifyTrust(next);
    return next;
  }
  if (!isDesktopApp()) {
    const next: FriendOwnerTrustState = { trusted: false, kind: "web" };
    notifyTrust(next);
    return next;
  }
  const st = await fetchDesktopSystemState();
  if (st) {
    const next = resolveFriendOwnerTrustState({
      isRemote: false,
      isDesktop: true,
      canApproveFriendActions:
        typeof st.canApproveFriendActions === "boolean"
          ? st.canApproveFriendActions
          : st.mode === "embedded",
      desktopMode: st.mode,
    });
    notifyTrust(next);
    return next;
  }
  const fallback = readInitialTrust();
  notifyTrust(fallback);
  return fallback;
}

function ensureLiveSync() {
  if (liveSyncStarted || typeof window === "undefined") return;
  liveSyncStarted = true;
  if (!isDesktopApp() || relayClient.isRemoteMode()) return;

  // F5 / hard reload must re-fetch GET /system/state so stale sessionStorage
  // bootstrap flags never leave trusted controls stuck in the wrong mode.
  void refreshFriendOwnerTrust();

  subscribeDesktopSystemState((st) => {
    notifyTrust(
      resolveFriendOwnerTrustState({
        isRemote: false,
        isDesktop: true,
        canApproveFriendActions:
          typeof st.canApproveFriendActions === "boolean"
            ? st.canApproveFriendActions
            : st.mode === "embedded",
        desktopMode: st.mode,
      }),
    );
  });
}

/**
 * Returns the live owner-trust state for sensitive friend privacy & outbound
 * approval actions. Shared across FriendsView, InlineApprovalCard and Inbox.
 */
export function useFriendOwnerTrust(): FriendOwnerTrustState {
  const [state, setState] = useState<FriendOwnerTrustState>(
    () => cachedLiveTrust ?? readInitialTrust(),
  );

  useEffect(() => {
    listeners.add(setState);
    ensureLiveSync();
    // Always sync once when mounted on desktop if we haven't checked yet or
    // after a reload.
    if (cachedLiveTrust) {
      setState(cachedLiveTrust);
    } else if (isDesktopApp() && !relayClient.isRemoteMode()) {
      void refreshFriendOwnerTrust();
    }
    return () => {
      listeners.delete(setState);
    };
  }, []);

  return state;
}

/** Test-only helper to reset cached trust state. */
export function resetFriendOwnerTrustForTest(): void {
  cachedLiveTrust = null;
  liveSyncStarted = false;
  listeners.clear();
}
