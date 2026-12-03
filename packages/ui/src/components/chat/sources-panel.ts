/** Visible seam between the conversation card and the sources column. Same width as PANEL_GAP. */
export const SOURCE_PANEL_GAP_PX = 6

/** Column width for the sources panel plus its seam. The resize handle is not in flow. */
export function sourceColumnWidth(panelWidth: number): number {
  return panelWidth + SOURCE_PANEL_GAP_PX
}

/** The sources column can be hidden without clearing the open set or its width. */
export function isSourcesPanelShown(hasSources: boolean, suspended: boolean): boolean {
  return hasSources && !suspended
}

/** Only the active entry and its column own Escape. Portaled menus dismiss independently. */
export function isArtifactEscapeTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-artifact-escape]') !== null
}

const previewEscapes = new WeakSet<Event>()

/** The enclosing preview vetoes its own dismissal while the panel handles the same key. */
export function forwardPreviewEscapeToPanel(event: Event): void {
  if (event.defaultPrevented) return
  previewEscapes.add(event)
  event.preventDefault()
}

export function canDismissArtifactPanel(event: Event): boolean {
  return !event.defaultPrevented || previewEscapes.delete(event)
}
