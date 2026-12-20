type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export function overlapsBrowser(a: Box, b: Box): boolean {
  return Math.max(a.left, b.left) < Math.min(a.right, b.right)
    && Math.max(a.top, b.top) < Math.min(a.bottom, b.bottom);
}
