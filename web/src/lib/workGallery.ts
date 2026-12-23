export const initialGallery = { index: 0, grid: false, attempts: {} as Record<number, number> };

type Action = { select: number } | { grid: boolean } | { retry: number };

export function galleryView(state: typeof initialGallery, action: Action) {
  if ("grid" in action) return { ...state, grid: action.grid };
  if ("select" in action) return { ...state, index: action.select, grid: false };
  const i = action.retry;
  return { ...state, attempts: { ...state.attempts, [i]: (state.attempts[i] ?? 0) + 1 } };
}

export function galleryMove(key: string, index: number, count: number) {
  switch (key.toLowerCase()) {
    case "arrowleft": return Math.max(0, index - 1);
    case "arrowright": return Math.min(count - 1, index + 1);
    case "home": return 0;
    case "end": return count - 1;
    default: return null;
  }
}
