export const bridgeStorageKey = "clowder-desktop-bridge-v1";

export function canConfirmReset(value: string) {
  return value === "RESET";
}

export function clearResetStorage(local: Storage, session: Storage, db: IDBFactory) {
  local.clear();
  for (let i = session.length - 1; i >= 0; i--) {
    const key = session.key(i);
    if (key !== null && key !== bridgeStorageKey) session.removeItem(key);
  }
  return new Promise<void>((resolve, reject) => {
    const req = db.deleteDatabase("clowder-relay-vault-v1");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("IndexedDB blocked"));
  });
}

export let showResetProgress: (pid: number) => void;

export function onResetAccepted(callback: (pid: number) => void) {
  showResetProgress = callback;
}
