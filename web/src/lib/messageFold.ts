export function isSettled(status: "streaming" | "complete" | "error" | "interrupted") {
  return status !== "streaming";
}

export const FOLD_HEIGHT = 240;

export function messageFold(height: number, settled: boolean, keepOpen: boolean, override?: boolean) {
  if (!settled || height <= 340) return "plain";
  return (override ?? keepOpen) ? "expanded" : "collapsed";
}

export function lastHumanIndex(items: readonly { kind: string; message?: { senderType: string } }[]) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "message" && items[i].message?.senderType === "user") return i;
  }
  return -1;
}
