/**
 * Pure geometry solver for the right-side expandable document preview drawer.
 * Kept separate from React/UI imports so unit tests can run cleanly without DOM/pdfjs shims.
 */

export const DRAWER_MIN_WIDTH = 340
export const DRAWER_DEFAULT_MIN_WIDTH = 440
export const DRAWER_DEFAULT_MAX_WIDTH = 680
export const DRAWER_DEFAULT_RATIO = 0.48
export const DRAWER_MIN_CHAT_WIDTH = 420
export const DRAWER_OVERLAY_BREAKPOINT = 900

export interface DrawerLayoutMetrics {
  readonly mode: 'docked' | 'overlay'
  readonly width: number
  readonly minWidth: number
  readonly maxWidth: number
}

/**
 * Compute docked side-by-side width vs automatic narrow-window/maximized overlay mode.
 */
export function computeDocumentDrawerLayout(
  viewportWidth: number,
  preferredWidth: number | null,
  isMaximized: boolean,
): DrawerLayoutMetrics {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  if (isMaximized || safeViewport < DRAWER_OVERLAY_BREAKPOINT) {
    return {
      mode: 'overlay',
      width: safeViewport,
      minWidth: DRAWER_MIN_WIDTH,
      maxWidth: safeViewport,
    }
  }

  const maxWidth = Math.max(DRAWER_MIN_WIDTH, safeViewport - DRAWER_MIN_CHAT_WIDTH)
  const defaultWidth = Math.min(
    maxWidth,
    Math.max(
      DRAWER_DEFAULT_MIN_WIDTH,
      Math.min(Math.round(safeViewport * DRAWER_DEFAULT_RATIO), DRAWER_DEFAULT_MAX_WIDTH),
    ),
  )
  const desired = preferredWidth ?? defaultWidth
  const width = Math.max(DRAWER_MIN_WIDTH, Math.min(Math.round(desired), maxWidth))

  return {
    mode: 'docked',
    width,
    minWidth: DRAWER_MIN_WIDTH,
    maxWidth,
  }
}
