import { afterEach, describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import * as Dialog from '@radix-ui/react-dialog'
import { createStore, Provider } from 'jotai'
import i18next from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { LOCALE_REGISTRY } from '@craft-agent/shared/i18n'
import { panelStackAtom, focusedPanelIdAtom } from '@/atoms/panel-stack'

// Render Radix portals inline inside react-test-renderer so menu layers and submenus
// can be inspected directly in interactive renderer tests.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

mock.module('react-dom', () => ({
  createPortal: (node: React.ReactNode) => node,
  flushSync: (fn: () => void) => fn(),
}))

mock.module('../PanelSlot', () => ({
  PanelSlot: () => null,
}))

mock.module('../PanelResizeSash', () => ({
  PanelResizeSash: () => null,
}))

mock.module('../CompactPanelTransition', () => ({
  CompactPanelTransition: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
}))

mock.module('@radix-ui/react-dialog', () => {
  const DialogOpenCtx = React.createContext(false)
  return {
    Root: ({ open = false, children }: { open?: boolean; children: React.ReactNode }) =>
      React.createElement(DialogOpenCtx.Provider, { value: open }, children),
    Portal: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    Content: ({ children, ...rest }: Record<string, unknown>) => {
      const open = React.useContext(DialogOpenCtx)
      if (!open) return null
      return React.createElement('div', { role: 'dialog', ...rest }, children as React.ReactNode)
    },
    Title: ({ children, ...rest }: Record<string, unknown>) =>
      React.createElement('h2', rest, children as React.ReactNode),
    Close: ({ children, ...rest }: Record<string, unknown>) =>
      React.createElement('button', { type: 'button', ...rest }, children as React.ReactNode),
  }
})

mock.module('@radix-ui/react-dropdown-menu', () => {
  const OpenCtx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => {},
  })
  const SubCtx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => {},
  })
  return {
    Root: ({ open: controlledOpen, defaultOpen = false, onOpenChange, children }: {
      open?: boolean
      defaultOpen?: boolean
      onOpenChange?: (v: boolean) => void
      children: React.ReactNode
    }) => {
      const [uncontrolled, setUncontrolled] = React.useState(defaultOpen)
      const open = controlledOpen ?? uncontrolled
      const setOpen = (v: boolean) => {
        if (controlledOpen === undefined) setUncontrolled(v)
        onOpenChange?.(v)
      }
      return React.createElement(OpenCtx.Provider, { value: { open, setOpen } }, children)
    },
    Trigger: React.forwardRef<HTMLButtonElement, Record<string, unknown>>(({ children, asChild, onClick, ...rest }, ref) => {
      const { open, setOpen } = React.useContext(OpenCtx)
      const handleClick = (e: unknown) => {
        if (typeof onClick === 'function') onClick(e)
        setOpen(!open)
      }
      if (asChild && React.isValidElement(children)) {
        return React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
          ...rest,
          ref,
          'data-state': open ? 'open' : 'closed',
          onClick: handleClick,
        })
      }
      return React.createElement('button', { type: 'button', ref, onClick: handleClick, ...rest }, children as React.ReactNode)
    }),
    Portal: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    Content: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) => {
      const { open } = React.useContext(OpenCtx)
      if (!open) return null
      return React.createElement('div', { ref, role: 'menu', 'data-testid': 'dropdown-content', ...rest }, children as React.ReactNode)
    }),
    Item: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) =>
      React.createElement('div', { ref, role: 'menuitem', ...rest }, children as React.ReactNode),
    ),
    Separator: React.forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) =>
      React.createElement('div', { ref, role: 'separator', ...props }),
    ),
    Sub: ({ defaultOpen = false, children }: { defaultOpen?: boolean; children: React.ReactNode }) => {
      const [open, setOpen] = React.useState(defaultOpen)
      return React.createElement(SubCtx.Provider, { value: { open, setOpen } }, children)
    },
    SubTrigger: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, onClick, ...rest }, ref) => {
      const { open, setOpen } = React.useContext(SubCtx)
      return React.createElement(
        'div',
        {
          ref,
          role: 'menuitem',
          'data-testid': 'dropdown-subtrigger',
          onClick: (e: unknown) => {
            if (typeof onClick === 'function') onClick(e)
            setOpen(!open)
          },
          ...rest,
        },
        children as React.ReactNode,
      )
    }),
    SubContent: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) => {
      const { open } = React.useContext(SubCtx)
      if (!open) return null
      return React.createElement('div', { ref, role: 'menu', 'data-testid': 'dropdown-subcontent', ...rest }, children as React.ReactNode)
    }),
  }
})

mock.module('@radix-ui/react-context-menu', () => {
  const OpenCtx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => {},
  })
  const SubCtx = React.createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => {},
  })
  return {
    Root: ({ onOpenChange, children }: { onOpenChange?: (v: boolean) => void; children: React.ReactNode }) => {
      const [open, setOpenState] = React.useState(false)
      const setOpen = (v: boolean) => {
        setOpenState(v)
        onOpenChange?.(v)
      }
      return React.createElement(OpenCtx.Provider, { value: { open, setOpen } }, children)
    },
    Trigger: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, asChild, onContextMenu, ...rest }, ref) => {
      const { setOpen } = React.useContext(OpenCtx)
      const handleContextMenu = (e: unknown) => {
        if (typeof onContextMenu === 'function') onContextMenu(e)
        setOpen(true)
      }
      if (asChild && React.isValidElement(children)) {
        return React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
          ...rest,
          ref,
          onContextMenu: handleContextMenu,
        })
      }
      return React.createElement('div', { ref, onContextMenu: handleContextMenu, ...rest }, children as React.ReactNode)
    }),
    Portal: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    Content: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) => {
      const { open } = React.useContext(OpenCtx)
      if (!open) return null
      return React.createElement('div', { ref, role: 'menu', 'data-testid': 'context-content', ...rest }, children as React.ReactNode)
    }),
    Item: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) =>
      React.createElement('div', { ref, role: 'menuitem', ...rest }, children as React.ReactNode),
    ),
    Separator: React.forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) =>
      React.createElement('div', { ref, role: 'separator', ...props }),
    ),
    Group: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    RadioGroup: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    CheckboxItem: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    RadioItem: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    ItemIndicator: ({ children }: { children: React.ReactNode }) => React.createElement('span', null, children),
    Label: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
    Sub: ({ defaultOpen = false, children }: { defaultOpen?: boolean; children: React.ReactNode }) => {
      const [open, setOpen] = React.useState(defaultOpen)
      return React.createElement(SubCtx.Provider, { value: { open, setOpen } }, children)
    },
    SubTrigger: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, onClick, ...rest }, ref) => {
      const { open, setOpen } = React.useContext(SubCtx)
      return React.createElement(
        'div',
        {
          ref,
          role: 'menuitem',
          'data-testid': 'context-subtrigger',
          onClick: (e: unknown) => {
            if (typeof onClick === 'function') onClick(e)
            setOpen(!open)
          },
          ...rest,
        },
        children as React.ReactNode,
      )
    }),
    SubContent: React.forwardRef<HTMLDivElement, Record<string, unknown>>(({ children, ...rest }, ref) => {
      const { open } = React.useContext(SubCtx)
      if (!open) return null
      return React.createElement('div', { ref, role: 'menu', 'data-testid': 'context-subcontent', ...rest }, children as React.ReactNode)
    }),
  }
})

const { PanelStackContainer } = await import('../PanelStackContainer')
const {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
} = await import('@/components/ui/styled-dropdown')
const {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
} = await import('@/components/ui/styled-context-menu')
const {
  DropdownMenuProvider,
  ContextMenuProvider,
  useMenuComponents,
} = await import('@/components/ui/menu-context')

const i18n = i18next.createInstance()
await i18n.init({ lng: 'en', resources: { en: { translation: LOCALE_REGISTRY.en.messages } } })

function SharedSessionRowMenu() {
  const { MenuItem, Sub, SubTrigger, SubContent } = useMenuComponents()
  return (
    <>
      <MenuItem>Rename</MenuItem>
      <Sub>
        <SubTrigger>Projects</SubTrigger>
        <SubContent>
          <MenuItem>No Project</MenuItem>
        </SubContent>
      </Sub>
    </>
  )
}

function SampleDrawerNavigator() {
  return (
    <div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div data-testid="row-context-trigger">Session Row</div>
        </ContextMenuTrigger>
        <StyledContextMenuContent>
          <ContextMenuProvider>
            <SharedSessionRowMenu />
          </ContextMenuProvider>
        </StyledContextMenuContent>
      </ContextMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" data-testid="row-overflow-trigger">More</button>
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent>
          <DropdownMenuProvider>
            <SharedSessionRowMenu />
          </DropdownMenuProvider>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function renderPanelStack(inDrawer: boolean) {
  const store = createStore()
  store.set(panelStackAtom, [])
  store.set(focusedPanelIdAtom, '')
  const frame = {} as HTMLElement

  let tree!: ReactTestRenderer
  act(() => {
    tree = create(
      <I18nextProvider i18n={i18n}>
        <Provider store={store}>
          <Dialog.Root open={inDrawer}>
            <PanelStackContainer
              sidebarSlot={<div />}
              sidebarWidth={inDrawer ? 0 : 220}
              navigatorSlot={<SampleDrawerNavigator />}
              navigatorWidth={inDrawer ? 0 : 300}
              navigationDrawer={inDrawer ? { frame, sidebarWidth: 220, navigatorWidth: 300 } : undefined}
              isSidebarAndNavigatorHidden={inDrawer}
            />
          </Dialog.Root>
        </Provider>
      </I18nextProvider>,
    )
  })
  return tree
}

function classNameOf(node: ReactTestInstance): string {
  return String(node.props.className ?? '')
}

let activeTree: ReactTestRenderer | null = null

afterEach(() => {
  if (activeTree) {
    act(() => activeTree!.unmount())
    activeTree = null
  }
})

describe('navigation drawer menu stacking', () => {
  it('elevates context and overflow menus and their submenus above the drawer without raising inline menus', () => {
    // 1. Inline desktop layout: menus stay on z-dropdown (never globally elevated)
    activeTree = renderPanelStack(false)
    const inlineContextTrigger = activeTree.root.findByProps({ 'data-testid': 'row-context-trigger' })
    act(() => inlineContextTrigger.props.onContextMenu({}))
    const inlineContextContent = activeTree.root.findByProps({ 'data-testid': 'context-content' })
    expect(classNameOf(inlineContextContent)).toContain('z-dropdown')
    expect(classNameOf(inlineContextContent)).not.toContain('z-floating-menu')

    const inlineContextSubTrigger = activeTree.root.findByProps({ 'data-testid': 'context-subtrigger' })
    act(() => inlineContextSubTrigger.props.onClick({}))
    const inlineContextSubContent = activeTree.root.findByProps({ 'data-testid': 'context-subcontent' })
    expect(classNameOf(inlineContextSubContent)).toContain('z-dropdown')
    expect(classNameOf(inlineContextSubContent)).not.toContain('z-floating-menu')

    const inlineOverflowTrigger = activeTree.root.findByProps({ 'data-testid': 'row-overflow-trigger' })
    act(() => inlineOverflowTrigger.props.onClick({}))
    const inlineOverflowContent = activeTree.root.findByProps({ 'data-testid': 'dropdown-content' })
    expect(classNameOf(inlineOverflowContent)).toContain('z-dropdown')
    expect(classNameOf(inlineOverflowContent)).not.toContain('z-floating-menu')

    const inlineOverflowSubTrigger = activeTree.root.findByProps({ 'data-testid': 'dropdown-subtrigger' })
    act(() => inlineOverflowSubTrigger.props.onClick({}))
    const inlineOverflowSubContent = activeTree.root.findByProps({ 'data-testid': 'dropdown-subcontent' })
    expect(classNameOf(inlineOverflowSubContent)).toContain('z-dropdown')
    expect(classNameOf(inlineOverflowSubContent)).not.toContain('z-floating-menu')

    act(() => activeTree!.unmount())
    activeTree = null

    // 2. Navigation drawer layout: drawer is z-modal, and context/overflow menus + submenus elevate to z-floating-menu
    activeTree = renderPanelStack(true)
    const drawerDialog = activeTree.root.findByProps({ 'data-navigation-overlay': '' })
    expect(classNameOf(drawerDialog)).toContain('z-modal')

    const drawerContextTrigger = activeTree.root.findByProps({ 'data-testid': 'row-context-trigger' })
    act(() => drawerContextTrigger.props.onContextMenu({}))
    const drawerContextContent = activeTree.root.findByProps({ 'data-testid': 'context-content' })
    expect(classNameOf(drawerContextContent)).toContain('z-floating-menu')
    expect(classNameOf(drawerContextContent)).not.toContain('z-dropdown')

    const drawerContextSubTrigger = activeTree.root.findByProps({ 'data-testid': 'context-subtrigger' })
    act(() => drawerContextSubTrigger.props.onClick({}))
    const drawerContextSubContent = activeTree.root.findByProps({ 'data-testid': 'context-subcontent' })
    expect(classNameOf(drawerContextSubContent)).toContain('z-floating-menu')
    expect(classNameOf(drawerContextSubContent)).not.toContain('z-dropdown')

    const drawerOverflowTrigger = activeTree.root.findByProps({ 'data-testid': 'row-overflow-trigger' })
    act(() => drawerOverflowTrigger.props.onClick({}))
    const drawerOverflowContent = activeTree.root.findByProps({ 'data-testid': 'dropdown-content' })
    expect(classNameOf(drawerOverflowContent)).toContain('z-floating-menu')
    expect(classNameOf(drawerOverflowContent)).not.toContain('z-dropdown')

    const drawerOverflowSubTrigger = activeTree.root.findByProps({ 'data-testid': 'dropdown-subtrigger' })
    act(() => drawerOverflowSubTrigger.props.onClick({}))
    const drawerOverflowSubContent = activeTree.root.findByProps({ 'data-testid': 'dropdown-subcontent' })
    expect(classNameOf(drawerOverflowSubContent)).toContain('z-floating-menu')
    expect(classNameOf(drawerOverflowSubContent)).not.toContain('z-dropdown')
  })

  it('keeps the floating-menu token ordered above the modal drawer layer in renderer CSS', () => {
    const css = readFileSync(join(import.meta.dir, '../../../index.css'), 'utf8')
    const dropdown = Number(css.match(/--z-dropdown:\s*(\d+)/)?.[1])
    const modal = Number(css.match(/--z-modal:\s*(\d+)/)?.[1])
    const floatingMenu = Number(css.match(/--z-floating-menu:\s*(\d+)/)?.[1])
    expect(dropdown).toBeLessThan(modal)
    expect(modal).toBeLessThan(floatingMenu)
  })
})
