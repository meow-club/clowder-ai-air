/**
 * Determines whether the top-level Shared DB ("共享库" / "Shared DB") navigation
 * button should be rendered in the left NavRail.
 *
 * Plan A (Issue #60): hide the primary nav entry by default when the shared
 * workspace has no tables, while keeping it visible if the user is currently
 * viewing DataView so the active destination never vanishes mid-session.
 */
export function shouldShowDataNav(
  dataCount = 0,
  dataActive = false,
): boolean {
  return dataCount > 0 || dataActive;
}
