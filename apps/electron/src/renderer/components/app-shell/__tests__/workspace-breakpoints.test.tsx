import { expect, it } from 'bun:test'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { useWorkspaceBreakpoints } from '../useWorkspaceBreakpoints'

it('collapses desktop columns independently of the window-level mobile controls', () => {
  const frame = { current: {} as HTMLElement }
  const shell = { current: {} as HTMLElement }
  const widths = new Map([[frame.current, 1562], [shell.current, 1140]])
  const callbacks = new Set<() => void>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
  class Observer {
    constructor(private callback: (entries: { contentBoxSize: { inlineSize: number }[] }[]) => void) {}
    notify = () => {}
    observe(element: HTMLElement) {
      this.notify = () => this.callback([{ contentBoxSize: [{ inlineSize: widths.get(element)! }] }])
      callbacks.add(this.notify)
      this.notify()
    }
    disconnect() { callbacks.delete(this.notify) }
  }
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: Observer })
  let last: ReturnType<typeof useWorkspaceBreakpoints>
  let tree: ReactTestRenderer | undefined
  function Probe({ preview }: { preview: boolean }) {
    last = useWorkspaceBreakpoints(frame, shell, preview, 220, 300)
    return null
  }
  function check(windowWidth: number, shellWidth: number, mobile: boolean, hideSidebar: boolean, hideNavigator: boolean) {
    act(() => {
      widths.set(frame.current, windowWidth)
      widths.set(shell.current, shellWidth)
      for (const notify of callbacks) notify()
    })
    expect(last).toEqual({ isAutoCompact: mobile, hideSplitSidebar: hideSidebar, hideSplitNavigator: hideNavigator })
  }
  try {
    act(() => { tree = create(<Probe preview />) })
    check(1562, 1140, false, false, false)
    check(1562, 767, false, true, false)
    check(1562, 668, false, true, true)
    check(1562, 420, false, true, true)
    check(1562, 1140, false, false, false)
    check(732, 732, true, false, false)
    act(() => { tree!.update(<Probe preview={false} />) })
    check(1562, 1562, false, false, false)
  } finally {
    act(() => tree?.unmount())
    if (original) Object.defineProperty(globalThis, 'ResizeObserver', original)
    else Reflect.deleteProperty(globalThis, 'ResizeObserver')
  }
})
