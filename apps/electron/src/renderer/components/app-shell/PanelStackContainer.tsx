/**
 * PanelStackContainer
 *
 * Horizontal layout container for ALL panels:
 * Sidebar → Navigator → Content Panel(s) with resize sashes.
 *
 * Content panels use CSS flex-grow with their proportions as weights:
 * - Each panel gets `flex: <proportion> 1 0px` with `min-width: PANEL_MIN_WIDTH`
 * - Flex distributes available space proportionally — panels fill the viewport
 * - When panels hit min-width, overflow-x: auto kicks in naturally
 *
 * Sidebar and Navigator are NOT part of the proportional layout —
 * they have their own fixed/user-resizable widths managed by AppShell.
 * They just reduce the available width for content panels and scroll with everything else.
 *
 * The right sidebar stays OUTSIDE this container.
 *
 * Compact mode (mobile / narrow window):
 * The flex layout is replaced with an absolute-positioned, transform-animated
 * stack — navigator and the focused content panel both stay mounted and slide
 * in/out via CompactPanelTransition. This produces an iOS UINavigationController
 * feel rather than a CSS reflow.
 */

import { useTranslation } from 'react-i18next'
import * as Dialog from '@radix-ui/react-dialog'
import './WorkspaceNavigationDrawer.css'
import { useRef, useEffect } from 'react'
import { useAtomValue } from 'jotai'
import { motion, useReducedMotion } from 'motion/react'
import { cn } from '@/lib/utils'
import { panelStackAtom, focusedPanelIdAtom, focusedPanelRouteAtom } from '@/atoms/panel-stack'
import { parseRouteToNavigationState } from '../../../shared/route-parser'
import { isDetailNavState } from '@/lib/nav-helpers'
import { PanelSlot } from './PanelSlot'
import { PanelResizeSash } from './PanelResizeSash'
import { CompactPanelTransition } from './CompactPanelTransition'
import {
  PANEL_GAP,
  PANEL_EDGE_INSET,
  PANEL_STACK_VERTICAL_OVERFLOW,
  RADIUS_EDGE,
  RADIUS_INNER,
} from './panel-constants'

/** Same spring as Office and reference sources. Dragging and reduced motion snap. */
import { panelPushTransition } from '@craft-agent/ui'
import { OverlayLayerProvider } from '@craft-agent/ui/overlay-layer'

/** Visual breathing room between the fixed compact TopBar and the first panel. */
const COMPACT_PANEL_TOP_GAP = 8

interface PanelStackContainerProps {
  sidebarSlot: React.ReactNode
  sidebarWidth: number
  navigationDrawer?: {
    frame: HTMLElement
    sidebarWidth: number
    navigatorWidth: number
    onOpenAutoFocus?: (event: Event) => void
    onCloseAutoFocus?: (event: Event) => void
  }
  navigatorSlot: React.ReactNode
  navigatorWidth: number
  isSidebarAndNavigatorHidden: boolean
  isRightSidebarVisible?: boolean
  /** Compact mode: single-panel, list/content toggle (mobile or narrow window) */
  isCompact?: boolean
  isResizing?: boolean
  /** Left columns are collapsed. The conversation card fills the space they leave. */
  immersive?: boolean
}

export function PanelStackContainer({
  sidebarSlot,
  navigationDrawer,
  sidebarWidth,
  navigatorSlot,
  navigatorWidth,
  isSidebarAndNavigatorHidden,
  isRightSidebarVisible,
  isCompact = false,
  isResizing,
  immersive = false,
}: PanelStackContainerProps) {
  const { t } = useTranslation()
  const panelStack = useAtomValue(panelStackAtom)
  const focusedPanelId = useAtomValue(focusedPanelIdAtom)
  const focusedRoute = useAtomValue(focusedPanelRouteAtom)

  const contentPanels = panelStack

  // Compact mode: drill-in is "detail focused", not just "session selected".
  // For sessions: a session is selected. For settings: a subpage is selected.
  // For sources/skills/automations: a detail entity is selected.
  const focusedNavState = focusedRoute ? parseRouteToNavigationState(focusedRoute) : null
  const isDetailFocused = isDetailNavState(focusedNavState)
  const hasSelectedContent = isCompact && isDetailFocused

  const visiblePanels = isCompact
    ? contentPanels.filter(e => e.id === focusedPanelId).slice(0, 1)
    : contentPanels

  const scrollRef = useRef<HTMLDivElement>(null)
  const prevCountRef = useRef(contentPanels.length)

  const hasSidebar = sidebarWidth > 0
  // Desktop: navigator is shown when AppShell asks for it. Compact: navigator
  // is always mounted (transform-hidden when detail-focused) so the slide can
  // animate both slots in lockstep.
  const hasNavigator = isCompact ? navigatorWidth > 0 : navigatorWidth > 0
  const isMultiPanel = visiblePanels.length > 1
  const isLeftEdge = !hasSidebar && !hasNavigator

  // Auto-scroll to newly pushed content panel (desktop multi-panel only).
  // Compact mode is single-panel so there's nothing to scroll into view.
  useEffect(() => {
    if (contentPanels.length > prevCountRef.current && scrollRef.current && !isCompact) {
      requestAnimationFrame(() => {
        scrollRef.current?.scrollTo({
          left: scrollRef.current.scrollWidth,
          behavior: 'smooth',
        })
      })
    }
    prevCountRef.current = contentPanels.length
  }, [contentPanels.length, isCompact])

  const reduceMotion = useReducedMotion()
  // Width changes reflow the conversation card, so dragging must not spring.
  const transition = (isResizing || isCompact) ? { duration: 0 } : panelPushTransition(reduceMotion)

  // === COMPACT BRANCH ===
  // Single-panel layout with iOS-style slide between navigator and detail.
  // Both stay in the DOM; CompactPanelTransition transforms whichever should be
  // off-screen. Sidebar is hidden by AppShell in compact mode (sidebarWidth = 0).
  if (isCompact) {
    const focusedEntry = visiblePanels[0]
    return (
      <div
        ref={scrollRef}
        data-mobile-menu-root="true"
        className="flex-1 min-w-0 relative panel-scroll @container/shell"
        style={{
          paddingBlock: PANEL_STACK_VERTICAL_OVERFLOW,
          marginBlock: -PANEL_STACK_VERTICAL_OVERFLOW,
          marginBottom: isRightSidebarVisible ? 0 : -PANEL_EDGE_INSET,
          paddingBottom: isRightSidebarVisible ? 0 : PANEL_EDGE_INSET,
          '--compact-panel-stack-top': `${PANEL_STACK_VERTICAL_OVERFLOW + (isRightSidebarVisible ? 0 : COMPACT_PANEL_TOP_GAP)}px`,
        } as React.CSSProperties}
      >
        {/* Navigator slot — full width, slides left to -30% when detail focused. */}
        {hasNavigator && (
          <CompactPanelTransition role="navigator" isDetailActive={hasSelectedContent}>
            <div
              data-panel-role="navigator"
              className={cn(
                'h-full w-full overflow-hidden relative',
                'bg-background shadow-middle',
              )}
              style={{
                // A trailing sibling keeps the shared frame inset in compact mode too.
                borderTopLeftRadius: RADIUS_INNER,
                borderBottomLeftRadius: isRightSidebarVisible ? RADIUS_INNER : 0,
                borderTopRightRadius: RADIUS_INNER,
                borderBottomRightRadius: isRightSidebarVisible ? RADIUS_INNER : 0,
              }}
            >
              {navigatorSlot}
            </div>
          </CompactPanelTransition>
        )}

        {/* Content slot — full width, slides in from the right when detail focused. */}
        {focusedEntry && (
          <CompactPanelTransition role="detail" isDetailActive={hasSelectedContent}>
            <div className="h-full w-full flex">
              <PanelSlot
                key={focusedEntry.id}
                entry={focusedEntry}
                isOnly={true}
                isFocusedPanel={true}
                isSidebarAndNavigatorHidden={isSidebarAndNavigatorHidden}
                isAtLeftEdge={isLeftEdge}
                isAtRightEdge={!isRightSidebarVisible}
                proportion={focusedEntry.proportion}
                isCompact={true}
                immersive={false}
              />
            </div>
          </CompactPanelTransition>
        )}
      </div>
    )
  }

  // === DESKTOP BRANCH ===
  // The named shell query enables touch controls only in the compact branch above.
  const desktopStack = (
    <div
      ref={scrollRef}
      data-mobile-menu-root="true"
      className="flex-1 min-w-0 flex relative z-panel panel-scroll @container"
      style={{
        overflowX: 'auto',
        overflowY: 'hidden',
        paddingBlock: PANEL_STACK_VERTICAL_OVERFLOW,
        marginBlock: -PANEL_STACK_VERTICAL_OVERFLOW,
        marginBottom: -PANEL_EDGE_INSET,
        paddingBottom: isRightSidebarVisible ? 0 : PANEL_EDGE_INSET,
        paddingRight: 8,
        marginRight: -8,
      }}
    >
      <motion.div
        className="flex h-full w-full"
        initial={false}
        animate={{ paddingLeft: !hasSidebar ? PANEL_EDGE_INSET : 0 }}
        transition={transition}
        style={{
          gap: PANEL_GAP,
          flexGrow: 1,
          minWidth: 0,
          // Keep the horizontal scrollbar in the bottom inset of the split view.
          height: isRightSidebarVisible ? '100cqh' : undefined,
        }}
      >
        {/* === SIDEBAR SLOT === */}
        <motion.div
          data-panel-role="sidebar"
          initial={false}
          animate={{
            width: hasSidebar ? sidebarWidth : 0,
            marginRight: hasSidebar ? 0 : -PANEL_GAP,
            opacity: hasSidebar ? 1 : 0,
          }}
          transition={transition}
          className="h-full relative shrink-0"
          style={{ overflowX: 'clip', overflowY: 'visible' }}
        >
          <div className="h-full" style={{ width: sidebarWidth }}>
            {!navigationDrawer && sidebarSlot}
          </div>
        </motion.div>

        {/* === NAVIGATOR SLOT === */}
        <motion.div
          data-panel-role="navigator"
          initial={false}
          animate={{
            width: hasNavigator ? navigatorWidth : 0,
            marginRight: hasNavigator ? 0 : -PANEL_GAP,
            opacity: hasNavigator ? 1 : 0,
          }}
          transition={transition}
          className={cn(
            'h-full overflow-hidden relative shrink-0 z-[2]',
            'bg-background shadow-middle',
          )}
          style={{
            borderTopLeftRadius: RADIUS_INNER,
            borderBottomLeftRadius: !hasSidebar ? RADIUS_EDGE : RADIUS_INNER,
            borderTopRightRadius: RADIUS_INNER,
            borderBottomRightRadius: RADIUS_INNER,
          }}
        >
          <div className="h-full" style={{ width: navigatorWidth }}>
            {!navigationDrawer && navigatorSlot}
          </div>
        </motion.div>

        {/* === CONTENT PANELS WITH SASHES === */}
        {visiblePanels.length === 0 ? (
          <div className="flex-1 flex items-center justify-center" />
        ) : (
          visiblePanels.map((entry, index) => (
            <PanelSlot
              key={entry.id}
              entry={entry}
              isOnly={visiblePanels.length === 1}
              isFocusedPanel={isMultiPanel ? entry.id === focusedPanelId : true}
              isSidebarAndNavigatorHidden={isSidebarAndNavigatorHidden}
              isAtLeftEdge={index === 0 && isLeftEdge}
              isAtRightEdge={index === visiblePanels.length - 1 && !isRightSidebarVisible}
              proportion={entry.proportion}
              isCompact={false}
              immersive={immersive}
              sash={index > 0 ? (
                <PanelResizeSash
                  leftIndex={index - 1}
                  rightIndex={index}
                />
              ) : undefined}
            />
          ))
        )}
      </motion.div>
    </div>
  )

  return (
    <>
      {desktopStack}
      {navigationDrawer && (
        <Dialog.Portal container={navigationDrawer.frame}>
          <Dialog.Content
            aria-describedby={undefined}
            data-navigation-overlay=""
            onOpenAutoFocus={(event) => {
              navigationDrawer.onOpenAutoFocus?.(event)
              if (event.defaultPrevented) return
              const searchInput = (event.currentTarget as HTMLElement | null)
                ?.querySelector<HTMLInputElement>('[data-session-search-input]')
              if (searchInput) {
                event.preventDefault()
                searchInput.focus()
              }
            }}
            onCloseAutoFocus={(event) => {
              navigationDrawer.onCloseAutoFocus?.(event)
              if (event.defaultPrevented) return
              if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body) {
                event.preventDefault()
              }
            }}
            className="workspace-navigation-overlay absolute top-0 z-modal outline-none"
            style={{
              left: PANEL_EDGE_INSET,
              right: PANEL_EDGE_INSET,
              bottom: PANEL_EDGE_INSET,
              borderRadius: RADIUS_INNER,
              borderBottomLeftRadius: RADIUS_EDGE,
              borderBottomRightRadius: RADIUS_EDGE,
            }}
          >
            <OverlayLayerProvider>
              <Dialog.Title className="sr-only">{t('shortcuts.category.navigation')}</Dialog.Title>
              <Dialog.Close
                aria-hidden="true"
                tabIndex={-1}
                className="workspace-navigation-backdrop absolute inset-0"
              />
              {/* Clip the moving drawer separately: Chromium flattens the blur mask
                  when an overflow clip wraps the backdrop as well. */}
              <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit] [clip-path:border-box]">
                <div
                  data-navigation-drawer=""
                  className="workspace-navigation-drawer pointer-events-auto relative grid h-full w-[clamp(24rem,40%,42rem)] max-w-[calc(100%-2rem)] overflow-hidden rounded-r-[10px] border-r border-border bg-background shadow-strong"
                  style={{
                    gridTemplateColumns: `minmax(0, ${navigationDrawer.sidebarWidth}fr) minmax(0, ${navigationDrawer.navigatorWidth}fr)`,
                  }}
                >
                  <div className="min-w-0 border-r border-border bg-foreground/[0.03] py-2">{sidebarSlot}</div>
                  <div className="min-w-0">{navigatorSlot}</div>
                </div>
              </div>
            </OverlayLayerProvider>
          </Dialog.Content>
        </Dialog.Portal>
      )}
    </>
  )
}
