export const FOLD_HEIGHT = 240;

export function messageFold(height: number, complete: boolean, keepOpen: boolean, override?: boolean) {
  if (!complete || height <= 340) return "plain";
  return (override ?? keepOpen) ? "expanded" : "collapsed";
}
