import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { SessionSelectionReason } from './SessionList'

export type SessionBrowseFocusTarget =
  | { kind: 'search'; selectionStart: number | null; selectionEnd: number | null }
  | { kind: 'list'; sessionId: string }

function isElementLike(node: unknown): node is Element {
  return Boolean(
    node &&
    typeof node === 'object' &&
    typeof (node as Element).matches === 'function' &&
    typeof (node as Element).closest === 'function',
  )
}

export function captureSessionBrowseFocus(
  activeElement: Element | null,
  sessionId: string,
): SessionBrowseFocusTarget | null {
  if (!isElementLike(activeElement)) return null
  if (activeElement.matches('[data-session-search-input]')) {
    const input = activeElement as HTMLInputElement
    return {
      kind: 'search',
      selectionStart: typeof input.selectionStart === 'number' ? input.selectionStart : null,
      selectionEnd: typeof input.selectionEnd === 'number' ? input.selectionEnd : null,
    }
  }
  if (activeElement.closest('[data-list-role="sessions"]')) {
    return { kind: 'list', sessionId }
  }
  return null
}

function findSessionItemElement(root: ParentNode, sessionId: string): HTMLElement | null {
  const targetId = `item-${sessionId}`
  const list = root.querySelector('[data-list-role="sessions"]')
  if (!list) return null
  const nodes = list.querySelectorAll<HTMLElement>('[id]')
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (node?.id === targetId) return node
  }
  return null
}

export function resolveSessionBrowseFocusElement(
  root: ParentNode,
  target: SessionBrowseFocusTarget,
): HTMLElement | null {
  if (target.kind === 'search') {
    return root.querySelector<HTMLInputElement>('[data-session-search-input]')
  }
  return (
    findSessionItemElement(root, target.sessionId) ??
    root.querySelector<HTMLElement>('[data-list-role="sessions"] [tabindex="0"]') ??
    root.querySelector<HTMLElement>('[data-list-role="sessions"]')
  )
}

export function restoreSessionBrowseFocus(
  root: ParentNode,
  target: SessionBrowseFocusTarget,
): HTMLElement | null {
  const element = resolveSessionBrowseFocusElement(root, target)
  if (!element) return null
  element.focus()
  if (
    target.kind === 'search' &&
    'setSelectionRange' in element &&
    typeof element.setSelectionRange === 'function' &&
    target.selectionStart !== null &&
    target.selectionEnd !== null
  ) {
    try {
      element.setSelectionRange(target.selectionStart, target.selectionEnd)
    } catch {
      // Ignore selection range errors on detached or unsupported inputs.
    }
  }
  return element
}

interface UseSplitNavigationControllerOptions {
  hideSplitNavigation: boolean
  isSessionsView: boolean
  searchActive: boolean
  setSearchActive: (active: boolean) => void
  shellRef: RefObject<HTMLElement | null>
  workspaceFrameRef: RefObject<HTMLElement | null>
  onNavigateSession: (sessionId: string) => void
  onRestoreListFocus?: () => void
}

/**
 * Coordinates the split-view navigation drawer with session search and keyboard browsing:
 * - Opening session search while split navigation is collapsed opens the drawer and focuses search.
 * - Arrow-key navigation keeps the drawer open; only deliberate activation dismisses it.
 * - If arrow navigation flips the layout between drawer and inline (e.g. switching between
 *   sessions with and without a docked document preview), keyboard focus follows the list/search.
 */
export function useSplitNavigationController({
  hideSplitNavigation,
  isSessionsView,
  searchActive,
  setSearchActive,
  shellRef,
  workspaceFrameRef,
  onNavigateSession,
  onRestoreListFocus,
}: UseSplitNavigationControllerOptions) {
  const [navigationOpen, setNavigationOpen] = useState(false)
  const [searchFocusRequest, setSearchFocusRequest] = useState(0)

  const keyboardBrowseRef = useRef<SessionBrowseFocusTarget | null>(null)
  const pendingInlineFocusRef = useRef<SessionBrowseFocusTarget | null>(null)
  const pendingDrawerFocusRef = useRef<SessionBrowseFocusTarget | null>(null)
  const prevHideSplitNavigationRef = useRef(hideSplitNavigation)

  const dismissNavigation = useCallback(() => {
    keyboardBrowseRef.current = null
    pendingDrawerFocusRef.current = null
    pendingInlineFocusRef.current = null
    setNavigationOpen(false)
  }, [])

  const handleNavigationOpenChange = useCallback((open: boolean) => {
    if (!open) {
      keyboardBrowseRef.current = null
      pendingDrawerFocusRef.current = null
    }
    setNavigationOpen(open)
  }, [])

  const openSessionSearch = useCallback(() => {
    setSearchActive(true)
    setSearchFocusRequest(count => count + 1)
    if (hideSplitNavigation && isSessionsView) {
      pendingDrawerFocusRef.current = { kind: 'search', selectionStart: null, selectionEnd: null }
      setNavigationOpen(true)
    }
  }, [hideSplitNavigation, isSessionsView, setSearchActive])

  const selectListedSession = useCallback((sessionId: string, reason: SessionSelectionReason = 'activate') => {
    if (reason === 'navigate') {
      const captured = captureSessionBrowseFocus(
        typeof document !== 'undefined' ? document.activeElement : null,
        sessionId,
      )
      if (captured) {
        keyboardBrowseRef.current = captured
      } else if (keyboardBrowseRef.current) {
        keyboardBrowseRef.current = keyboardBrowseRef.current.kind === 'list'
          ? { kind: 'list', sessionId }
          : keyboardBrowseRef.current
      }
      onNavigateSession(sessionId)
      return
    }

    keyboardBrowseRef.current = null
    pendingDrawerFocusRef.current = null
    pendingInlineFocusRef.current = null
    setNavigationOpen(false)
    onNavigateSession(sessionId)
  }, [onNavigateSession])

  useLayoutEffect(() => {
    const prev = prevHideSplitNavigationRef.current
    prevHideSplitNavigationRef.current = hideSplitNavigation
    if (prev === hideSplitNavigation) return

    if (!hideSplitNavigation) {
      setNavigationOpen(false)
      pendingDrawerFocusRef.current = null
      if (keyboardBrowseRef.current) {
        pendingInlineFocusRef.current = keyboardBrowseRef.current
      }
      return
    }

    if (keyboardBrowseRef.current) {
      pendingDrawerFocusRef.current = keyboardBrowseRef.current
      setNavigationOpen(true)
    }
  }, [hideSplitNavigation])

  useEffect(() => {
    if (!hideSplitNavigation && pendingInlineFocusRef.current) {
      const target = pendingInlineFocusRef.current
      pendingInlineFocusRef.current = null
      const root = shellRef.current ?? (typeof document !== 'undefined' ? document : null)
      if (root) {
        const focused = restoreSessionBrowseFocus(root, target)
        if (focused && target.kind === 'list') {
          onRestoreListFocus?.()
        }
      }
      return
    }

    if (hideSplitNavigation && navigationOpen && pendingDrawerFocusRef.current) {
      const target = pendingDrawerFocusRef.current
      const drawerRoot =
        workspaceFrameRef.current?.querySelector('[data-navigation-drawer]') ??
        (typeof document !== 'undefined' ? document.querySelector('[data-navigation-drawer]') : null)
      if (drawerRoot) {
        const focused = restoreSessionBrowseFocus(drawerRoot, target)
        if (focused) {
          pendingDrawerFocusRef.current = null
          if (target.kind === 'list') {
            onRestoreListFocus?.()
          }
        }
      }
    }
  }, [hideSplitNavigation, navigationOpen, searchFocusRequest, shellRef, workspaceFrameRef, onRestoreListFocus])

  useEffect(() => {
    if (!searchActive && keyboardBrowseRef.current?.kind === 'search') {
      keyboardBrowseRef.current = null
    }
  }, [searchActive])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return

    const isInsideSessionBrowse = (node: EventTarget | null): boolean => {
      if (!isElementLike(node)) return false
      return Boolean(
        node.matches('[data-session-search-input]') ||
        node.closest('[data-list-role="sessions"]'),
      )
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!keyboardBrowseRef.current) return
      if (!isInsideSessionBrowse(event.target)) {
        keyboardBrowseRef.current = null
      }
    }

    const handleFocusIn = (event: FocusEvent) => {
      if (!keyboardBrowseRef.current) return
      const target = event.target
      if (!target || target === document.body) return
      if (isElementLike(target) && target.matches('[data-navigation-overlay]')) return
      if (!isInsideSessionBrowse(target)) {
        keyboardBrowseRef.current = null
      }
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
    }
  }, [])

  const handleDrawerOpenAutoFocus = useCallback((event: Event) => {
    const drawerRoot = (event.currentTarget as ParentNode | null) ?? workspaceFrameRef.current
    if (!drawerRoot) return
    const target = pendingDrawerFocusRef.current ?? (
      searchActive ? ({ kind: 'search', selectionStart: null, selectionEnd: null } as const) : null
    )
    if (!target) return
    const focused = restoreSessionBrowseFocus(drawerRoot, target)
    if (focused) {
      event.preventDefault()
      pendingDrawerFocusRef.current = null
      if (target.kind === 'list') {
        onRestoreListFocus?.()
      }
    }
  }, [searchActive, workspaceFrameRef, onRestoreListFocus])

  const handleDrawerCloseAutoFocus = useCallback((event: Event) => {
    if (
      pendingInlineFocusRef.current ||
      keyboardBrowseRef.current ||
      (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body)
    ) {
      event.preventDefault()
    }
  }, [])

  return {
    navigationOpen,
    searchFocusRequest,
    handleNavigationOpenChange,
    dismissNavigation,
    openSessionSearch,
    selectListedSession,
    handleDrawerOpenAutoFocus,
    handleDrawerCloseAutoFocus,
  }
}
