export const HTML_THUMB_DEFAULT_VIRTUAL_WIDTH = 960;

export interface HtmlThumbLayout {
  frameWidth: number;
  frameHeight: number;
  scale: number;
}

export function computeHtmlThumbLayout(
  containerWidth: number,
  containerHeight: number,
  virtualWidth = HTML_THUMB_DEFAULT_VIRTUAL_WIDTH,
): HtmlThumbLayout | null {
  if (![containerWidth, containerHeight, virtualWidth].every(n => Number.isFinite(n) && n > 0)) return null;

  // Round outward so fractional grid tracks never leave an uncovered edge.
  const targetWidth = Math.ceil(containerWidth);
  const targetHeight = Math.ceil(containerHeight);
  const frameWidth = Math.max(Math.round(virtualWidth), targetWidth);
  const scale = targetWidth / frameWidth;
  const frameHeight = Math.max(1, Math.ceil(targetHeight / scale));
  return { frameWidth, frameHeight, scale };
}
