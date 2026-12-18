import type { Dispatch, RefObject, SetStateAction } from "react";
import { api, type AccountsSnapshot, type AccountView } from "./api.ts";

const probedAccountIds = new Set<string>();

export function resetQuotaProbes() {
  probedAccountIds.clear();
}

export function startQuotaProbes(
  accounts: AccountView[],
  mounted: RefObject<boolean>,
  applySnap: (snapshot: AccountsSnapshot) => void,
  setBusyRefreshId: Dispatch<SetStateAction<string>>,
) {
  const pending = accounts.filter(
    (acc) => !acc.lapsed && !acc.quota?.readAt && !probedAccountIds.has(acc.id),
  );
  if (pending.length === 0) return;
  let stopQueue = false;
  (async () => {
    for (const acc of pending) {
      if (stopQueue) return;
      probedAccountIds.add(acc.id);
      setBusyRefreshId(acc.id);
      try {
        const res = await api.refreshAccountQuota(acc.id);
        if (mounted.current) applySnap(res.snapshot);
      } catch {
        // Silent background probe failure; user can click Refresh manually.
      } finally {
        if (mounted.current) {
          setBusyRefreshId((cur) => (cur === acc.id ? "" : cur));
        }
      }
    }
  })();
  return () => {
    stopQueue = true;
  };
}
