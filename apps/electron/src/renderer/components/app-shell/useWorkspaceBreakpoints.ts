import type { RefObject } from 'react'
import { useContainerBreakpoint } from '@/hooks/useContainerBreakpoint'
import { DRAWER_MIN_CHAT_WIDTH } from './document-preview-drawer-layout'
import { PANEL_EDGE_INSET, PANEL_GAP } from './panel-constants'

export function useWorkspaceBreakpoints(
  workspaceFrame: RefObject<HTMLElement | null>,
  shell: RefObject<HTMLElement | null>,
  hasTrailingPanel: boolean,
  sidebarWidth: number,
  navigatorWidth: number,
) {
  // Only the entire window can switch navigation, headers and pickers into mobile mode.
  const isAutoCompact = useContainerBreakpoint(workspaceFrame, 768)
  const isDesktopSplit = hasTrailingPanel && !isAutoCompact
  const navigatorAndChat = PANEL_EDGE_INSET + navigatorWidth + PANEL_GAP + DRAWER_MIN_CHAT_WIDTH
  const hideSplitSidebar = useContainerBreakpoint(shell, isDesktopSplit ? navigatorAndChat + sidebarWidth : null)
  const hideSplitNavigator = useContainerBreakpoint(shell, isDesktopSplit ? navigatorAndChat : null)
  return { isAutoCompact, hideSplitSidebar, hideSplitNavigator }
}
