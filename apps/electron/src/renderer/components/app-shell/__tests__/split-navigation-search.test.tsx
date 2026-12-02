import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { useSplitNavigationController } from '../useSplitNavigationController'

type Listener = (event: unknown) => void

class FakeElement {
  id = ''
  tabIndex = -1
  attrs = new Map<string, string>()
  parent: FakeElement | null = null
  children: FakeElement[] = []
  selectionStart: number | null = null
  selectionEnd: number | null = null
  selectionCalls: Array<[number, number]> = []

  constructor(
    private doc: FakeDocument,
    attrs: Record<string, string> = {},
  ) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'id') this.id = v
      else if (k === 'tabindex') this.tabIndex = Number(v)
      this.attrs.set(k, v)
    }
  }

  append(child: FakeElement) {
    child.parent = this
    this.children.push(child)
    return child
  }

  matches(selector: string): boolean {
    if (selector === '[data-session-search-input]') return this.attrs.has('data-session-search-input')
    if (selector === '[data-list-role="sessions"]') return this.attrs.get('data-list-role') === 'sessions'
    if (selector === '[data-navigation-drawer]') return this.attrs.has('data-navigation-drawer')
    if (selector === '[data-navigation-overlay]') return this.attrs.has('data-navigation-overlay')
    if (selector === '[tabindex="0"]') return this.tabIndex === 0
    if (selector === '[id]') return this.id.length > 0
    if (selector === '[data-list-role="sessions"] [tabindex="0"]') {
      return this.tabIndex === 0 && Boolean(this.closest('[data-list-role="sessions"]'))
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parent
    }
    return null
  }

  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child
      const nested = child.querySelector(selector)
      if (nested) return nested
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    for (const child of this.children) {
      if (child.matches(selector)) out.push(child)
      out.push(...child.querySelectorAll(selector))
    }
    return out
  }

  focus() {
    this.doc.activeElement = this
  }

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
    this.selectionCalls.push([start, end])
  }
}

class FakeDocument {
  body: FakeElement
  activeElement: FakeElement
  private listeners = new Map<string, Set<Listener>>()

  constructor() {
    this.body = new FakeElement(this, { id: 'body' })
    this.activeElement = this.body
  }

  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn)
  }

  dispatch(type: string, event: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(event)
  }

  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector)
  }
}

function buildSessionDom(doc: FakeDocument, container: FakeElement, includeSearch: boolean) {
  container.children = []
  const list = container.append(new FakeElement(doc, { 'data-list-role': 'sessions' }))
  const search = includeSearch
    ? list.append(new FakeElement(doc, { 'data-session-search-input': '' }))
    : null
  const row1 = list.append(new FakeElement(doc, { id: 'item-s1', tabindex: '0' }))
  const row2 = list.append(new FakeElement(doc, { id: 'item-s2', tabindex: '-1' }))
  return { list, search, row1, row2 }
}

const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
let activeTree: ReactTestRenderer | null = null

afterEach(() => {
  if (activeTree) {
    act(() => activeTree!.unmount())
    activeTree = null
  }
  if (originalDocumentDescriptor) {
    Object.defineProperty(globalThis, 'document', originalDocumentDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'document')
  }
})

function mountController(initialHideSplit: boolean, initialSearchActive = false) {
  const doc = new FakeDocument()
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })

  const shellEl = doc.body.append(new FakeElement(doc, { id: 'shell' }))
  const frameEl = doc.body.append(new FakeElement(doc, { id: 'workspace-frame' }))
  const drawerEl = frameEl.append(new FakeElement(doc, { 'data-navigation-drawer': '' }))

  const shellRef = { current: shellEl as unknown as HTMLElement }
  const workspaceFrameRef = { current: frameEl as unknown as HTMLElement }

  const navigated: string[] = []
  let restoreListFocusCalls = 0
  let searchActiveState = initialSearchActive
  let controller!: ReturnType<typeof useSplitNavigationController>

  let inlineDom = buildSessionDom(doc, shellEl, initialSearchActive)
  let drawerDom = buildSessionDom(doc, drawerEl, initialSearchActive)
  let mountedKey = ''

  function syncDom(hideSplit: boolean, open: boolean, searchActive: boolean) {
    const nextKey = `${hideSplit ? (open ? 'drawer-open' : 'drawer-closed') : 'inline'}:${searchActive}`
    if (nextKey === mountedKey) return
    mountedKey = nextKey
    if (hideSplit) {
      shellEl.children = []
      if (open) {
        drawerDom = buildSessionDom(doc, drawerEl, searchActive)
      } else {
        drawerEl.children = []
        drawerDom = { list: drawerEl, search: null, row1: drawerEl, row2: drawerEl }
      }
    } else {
      drawerEl.children = []
      inlineDom = buildSessionDom(doc, shellEl, searchActive)
    }
  }

  function Probe({ hideSplit }: { hideSplit: boolean }) {
    const [searchActive, setSearchActive] = React.useState(initialSearchActive)
    searchActiveState = searchActive
    controller = useSplitNavigationController({
      hideSplitNavigation: hideSplit,
      isSessionsView: true,
      searchActive,
      setSearchActive,
      shellRef,
      workspaceFrameRef,
      onNavigateSession: (id) => { navigated.push(id) },
      onRestoreListFocus: () => { restoreListFocusCalls += 1 },
    })
    // Keep the fake DOM mirrored to whichever layout owns the mounted SessionList.
    syncDom(hideSplit, controller.navigationOpen, searchActive)
    return null
  }

  act(() => {
    activeTree = create(<Probe hideSplit={initialHideSplit} />)
  })

  return {
    doc,
    shellEl,
    drawerEl,
    navigated,
    get inlineDom() { return inlineDom },
    get drawerDom() { return drawerDom },
    get controller() { return controller },
    get searchActive() { return searchActiveState },
    get restoreListFocusCalls() { return restoreListFocusCalls },
    update(hideSplit: boolean) {
      act(() => activeTree!.update(<Probe hideSplit={hideSplit} />))
    },
  }
}

describe('split navigation search & keyboard browsing', () => {
  it('opens the navigation drawer and focuses the search input when Cmd/Ctrl+F runs with split navigation collapsed', () => {
    const harness = mountController(true, false)
    expect(harness.controller.navigationOpen).toBe(false)

    act(() => harness.controller.openSessionSearch())

    expect(harness.searchActive).toBe(true)
    expect(harness.controller.navigationOpen).toBe(true)
    expect(harness.drawerDom.search).not.toBeNull()
    expect(harness.doc.activeElement).toBe(harness.drawerDom.search!)

    // Simulate Radix Dialog onOpenAutoFocus firing — it should keep focus on the search input.
    let prevented = false
    harness.controller.handleDrawerOpenAutoFocus({
      currentTarget: harness.drawerEl,
      preventDefault() { prevented = true },
    } as unknown as Event)
    expect(prevented).toBe(true)
    expect(harness.doc.activeElement).toBe(harness.drawerDom.search!)
  })

  it('preserves inline search behavior without opening the drawer when split navigation is expanded', () => {
    const harness = mountController(false, false)

    act(() => harness.controller.openSessionSearch())

    expect(harness.searchActive).toBe(true)
    expect(harness.controller.navigationOpen).toBe(false)
    expect(harness.controller.searchFocusRequest).toBe(1)
  })

  it('keeps the drawer open on arrow navigation and dismisses it only on deliberate activation', () => {
    const harness = mountController(true, false)
    act(() => harness.controller.openSessionSearch())
    expect(harness.controller.navigationOpen).toBe(true)
    expect(harness.doc.activeElement).toBe(harness.drawerDom.search!)

    // Arrow key navigation through search results keeps the drawer open.
    act(() => harness.controller.selectListedSession('s2', 'navigate'))
    expect(harness.navigated).toEqual(['s2'])
    expect(harness.controller.navigationOpen).toBe(true)

    // Deliberate click / Enter activation dismisses the drawer.
    act(() => harness.controller.selectListedSession('s2', 'activate'))
    expect(harness.navigated).toEqual(['s2', 's2'])
    expect(harness.controller.navigationOpen).toBe(false)
  })

  it('preserves search input focus and caret when arrow navigation switches from drawer to inline layout', () => {
    const harness = mountController(true, false)
    act(() => harness.controller.openSessionSearch())
    harness.drawerDom.search!.selectionStart = 3
    harness.drawerDom.search!.selectionEnd = 3

    // Arrow down selects a session without a PDF preview, expanding back to inline layout.
    act(() => harness.controller.selectListedSession('s2', 'navigate'))
    harness.update(false)

    expect(harness.controller.navigationOpen).toBe(false)
    expect(harness.doc.activeElement).toBe(harness.inlineDom.search!)
    expect(harness.inlineDom.search!.selectionCalls).toContainEqual([3, 3])

    // Radix Dialog onCloseAutoFocus must not steal focus away from the inline search input.
    let prevented = false
    harness.controller.handleDrawerCloseAutoFocus({
      preventDefault() { prevented = true },
    } as unknown as Event)
    expect(prevented).toBe(true)
  })

  it('opens the drawer and preserves search input focus when inline arrow navigation selects a session with a docked preview', () => {
    const harness = mountController(false, true)
    harness.inlineDom.search!.focus()
    harness.inlineDom.search!.selectionStart = 4
    harness.inlineDom.search!.selectionEnd = 4

    // Arrow down selects a session that restores a docked PDF, collapsing split navigation.
    act(() => harness.controller.selectListedSession('s2', 'navigate'))
    harness.update(true)

    expect(harness.controller.navigationOpen).toBe(true)
    expect(harness.doc.activeElement).toBe(harness.drawerDom.search!)
    expect(harness.drawerDom.search!.selectionCalls).toContainEqual([4, 4])
  })

  it('preserves focused session row across inline <-> drawer layout flips and stops tracking once focus leaves the list', () => {
    const harness = mountController(false, false)
    harness.inlineDom.row1.focus()

    act(() => harness.controller.selectListedSession('s2', 'navigate'))
    harness.update(true)

    expect(harness.controller.navigationOpen).toBe(true)
    expect(harness.doc.activeElement).toBe(harness.drawerDom.row2)
    expect(harness.restoreListFocusCalls).toBeGreaterThan(0)

    // Transition back to inline keeps focus on the active session row.
    act(() => harness.controller.selectListedSession('s1', 'navigate'))
    harness.update(false)
    expect(harness.controller.navigationOpen).toBe(false)
    expect(harness.doc.activeElement).toBe(harness.inlineDom.row1)

    // Clicking outside the session list ends keyboard-browse tracking so later collapses do not auto-open the drawer.
    const chatArea = harness.doc.body.append(new FakeElement(harness.doc, { id: 'chat' }))
    act(() => harness.doc.dispatch('pointerdown', { target: chatArea }))
    harness.update(true)
    expect(harness.controller.navigationOpen).toBe(false)
  })

  it('wires SessionList arrow navigation as navigate and clicks/Enter as activate', () => {
    const source = readFileSync(join(import.meta.dir, '../SessionList.tsx'), 'utf8')
    expect(source).toContain("navigateToSession(row.item.id, 'navigate')")
    expect(source).toContain("navigateToSession(row.item.id, 'activate')")
    expect(source).toContain("navigateToSession(selectedId, 'activate')")
  })
})
