import { afterEach, describe, expect, it } from 'bun:test'
import * as React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { computeColumnResizeWidth, useColumnResize } from '../useColumnResize'
import { useWorkspaceBreakpoints } from '../useWorkspaceBreakpoints'
import { immersiveDisplayWidths } from '../immersive-mode'

type EventHandler = (event: unknown) => void

function createEventTarget() {
  const listeners = new Map<string, Set<EventHandler>>()
  return {
    addEventListener(type: string, fn: EventHandler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: EventHandler) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

let activeTree: ReactTestRenderer | null = null

afterEach(() => {
  if (activeTree) {
    act(() => activeTree!.unmount())
    activeTree = null
  }
  const restore = (key: 'ResizeObserver' | 'document' | 'window', desc: PropertyDescriptor | undefined) => {
    if (desc) Object.defineProperty(globalThis, key, desc)
    else Reflect.deleteProperty(globalThis, key)
  }
  restore('ResizeObserver', originalResizeObserver)
  restore('document', originalDocument)
  restore('window', originalWindow)
})

describe('column resize through split breakpoint', () => {
  it('computes delta-based widths clamped within column bounds', () => {
    expect(computeColumnResizeWidth({ target: 'session-list', startX: 520, startWidth: 300 }, 590)).toBe(370)
    expect(computeColumnResizeWidth({ target: 'session-list', startX: 520, startWidth: 300 }, 591)).toBe(371)
    expect(computeColumnResizeWidth({ target: 'session-list', startX: 520, startWidth: 300 }, 900)).toBe(480)
    expect(computeColumnResizeWidth({ target: 'session-list', startX: 520, startWidth: 300 }, 100)).toBe(240)
    expect(computeColumnResizeWidth({ target: 'sidebar', startX: 220, startWidth: 220 }, 260)).toBe(260)
    expect(computeColumnResizeWidth({ target: 'sidebar', startX: 220, startWidth: 220 }, 400)).toBe(320)
    expect(computeColumnResizeWidth({ target: 'sidebar', startX: 220, startWidth: 220 }, 50)).toBe(180)
  })

  it('does not jump or save an inflated navigator width when dragging past the split breakpoint with a document docked', () => {
    const doc = createEventTarget()
    const win = createEventTarget()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: win })

    const frame = { current: {} as HTMLElement }
    const shell = { current: {} as HTMLElement }
    const widths = new Map([[frame.current, 1562], [shell.current, 1000]])
    const observerCallbacks = new Set<() => void>()

    class MockResizeObserver {
      constructor(private callback: (entries: { contentBoxSize: { inlineSize: number }[] }[]) => void) {}
      notify = () => {}
      observe(element: HTMLElement) {
        this.notify = () => this.callback([{ contentBoxSize: [{ inlineSize: widths.get(element)! }] }])
        observerCallbacks.add(this.notify)
        this.notify()
      }
      disconnect() {
        observerCallbacks.delete(this.notify)
      }
    }
    Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: MockResizeObserver })

    const persistedSidebar: number[] = []
    const persistedNavigator: number[] = []

    let state!: {
      sidebarWidth: number
      sessionListWidth: number
      displayedSidebarWidth: number
      hideSplitNavigation: boolean
      isResizing: 'sidebar' | 'session-list' | null
      startResize: (target: 'sidebar' | 'session-list', clientX: number) => void
    }

    function Probe() {
      const [sidebarWidth, setSidebarWidth] = React.useState(220)
      const [sessionListWidth, setSessionListWidth] = React.useState(300)
      const [, setSidebarHandleY] = React.useState<number | null>(null)
      const [, setSessionListHandleY] = React.useState<number | null>(null)
      const resizeHandleRef = React.useRef<HTMLDivElement>(null)
      const sessionListHandleRef = React.useRef<HTMLDivElement>(null)

      const { hideSplitNavigation } = useWorkspaceBreakpoints(
        frame,
        shell,
        true,
        sidebarWidth,
        sessionListWidth,
      )
      const displayed = immersiveDisplayWidths(
        { sidebar: sidebarWidth, navigator: sessionListWidth },
        hideSplitNavigation,
      )
      const { isResizing, startResize } = useColumnResize({
        sidebarWidth,
        setSidebarWidth,
        sessionListWidth,
        setSessionListWidth,
        onPersistSidebarWidth: (w) => persistedSidebar.push(w),
        onPersistSessionListWidth: (w) => persistedNavigator.push(w),
        resizeHandleRef,
        sessionListHandleRef,
        setSidebarHandleY,
        setSessionListHandleY,
      })

      state = {
        sidebarWidth,
        sessionListWidth,
        displayedSidebarWidth: displayed.sidebar,
        hideSplitNavigation,
        isResizing,
        startResize,
      }
      return null
    }

    act(() => {
      activeTree = create(<Probe />)
    })

    // Initially expanded beside the docked PDF: 6 + 300 + 6 + 420 + 220 = 952 <= 1000
    expect(state.hideSplitNavigation).toBe(false)
    expect(state.displayedSidebarWidth).toBe(220)
    expect(state.sessionListWidth).toBe(300)

    // Start dragging navigator sash from x = 526 (sidebar 220 + gap 6 + navigator 300).
    act(() => state.startResize('session-list', 526))
    expect(state.isResizing).toBe('session-list')

    // Drag right +70px to 370px: 6 + 370 + 6 + 420 + 220 = 1022 > 1000 -> split nav collapses!
    act(() => doc.dispatch('mousemove', { clientX: 596, clientY: 200 }))
    expect(state.sessionListWidth).toBe(370)
    expect(state.hideSplitNavigation).toBe(true)
    expect(state.displayedSidebarWidth).toBe(0)

    // Move 1px further while displayedSidebarWidth is 0: width must be 371, NOT jumped to 480.
    act(() => doc.dispatch('mousemove', { clientX: 597, clientY: 200 }))
    expect(state.sessionListWidth).toBe(371)
    expect(state.hideSplitNavigation).toBe(true)

    // Dragging back left un-collapses smoothly.
    act(() => doc.dispatch('mousemove', { clientX: 566, clientY: 200 }))
    expect(state.sessionListWidth).toBe(340)
    expect(state.hideSplitNavigation).toBe(false)
    expect(state.displayedSidebarWidth).toBe(220)

    // Drag past breakpoint again to 375 and release: persisted width is 375 (never inflated to 480).
    act(() => doc.dispatch('mousemove', { clientX: 601, clientY: 200 }))
    expect(state.sessionListWidth).toBe(375)
    expect(state.hideSplitNavigation).toBe(true)

    act(() => doc.dispatch('mouseup'))
    expect(state.isResizing).toBeNull()
    expect(persistedNavigator).toEqual([375])
    expect(doc.count('mousemove')).toBe(0)
    expect(doc.count('mouseup')).toBe(0)
    expect(win.count('blur')).toBe(0)

    // Window blur mid-drag also cleans up and persists the latest width.
    act(() => state.startResize('sidebar', 220))
    act(() => doc.dispatch('mousemove', { clientX: 250, clientY: 100 }))
    expect(state.sidebarWidth).toBe(250)
    act(() => win.dispatch('blur'))
    expect(state.isResizing).toBeNull()
    expect(persistedSidebar).toEqual([250])
  })
})
