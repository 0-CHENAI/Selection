import { expect, it } from 'bun:test'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { getDocumentPreviewOwner, useLinkInterceptor } from '../useLinkInterceptor'

function mountPreview(readFile: () => Promise<string> = async () => '') {
  let links!: ReturnType<typeof useLinkInterceptor>
  function Probe({ scope }: { scope: string | null }) {
    links = useLinkInterceptor({
      previewScope: scope,
      openHtmlFile: async () => true,
      openFileExternal: async () => true,
      openUrl: async () => {},
      showInFolder: async () => {},
      readFile,
      readFileDataUrl: async () => '',
      readFileBinary: async () => new Uint8Array(),
    })
    return null
  }
  let tree!: ReactTestRenderer
  act(() => { tree = create(<Probe scope="A" />) })
  const select = (scope: string | null) => act(() => tree.update(<Probe scope={scope} />))
  const open = (path: string) => act(async () => { await links.handleOpenFile(path) })
  return { tree, select, open, get links() { return links } }
}

it('restores each conversation’s document and closes only the active preview', async () => {
  const preview = mountPreview()
  const { open, select, tree } = preview
  try {
    await open('slides.pptx')
    select(null)
    expect(preview.links.previewState).toBeNull()
    select('B')
    expect(preview.links.previewState).toBeNull()
    await open('report.pdf')
    select('A')
    expect(preview.links.previewState).toEqual({ type: 'office', filePath: 'slides.pptx' })
    act(() => preview.links.closePreview())
    select('B')
    expect(preview.links.previewState).toEqual({ type: 'pdf', filePath: 'report.pdf' })
    select('A')
    expect(preview.links.previewState).toBeNull()
  } finally {
    act(() => tree.unmount())
  }
})

it('keeps the draft preview separate from settings and other pages without a session ID', () => {
  expect(getDocumentPreviewOwner('w', 'allSessions')?.scope).toBeTruthy()
  expect(getDocumentPreviewOwner('w', 'allSessions/session/a')?.sessionId).toBe('a')
  expect(getDocumentPreviewOwner('w', 'settings')).toBeNull()
  expect(getDocumentPreviewOwner('w', 'settings/workspace')).toBeNull()
  expect(getDocumentPreviewOwner('w', 'sources')).toBeNull()
  expect(getDocumentPreviewOwner('w', 'board')).toBeNull()
  expect(getDocumentPreviewOwner('w', null)).toBeNull()
})

it.each(['newer file', 'close', 'leave and return'])('ignores a late text read after %s', async action => {
  let finish!: (text: string) => void
  const preview = mountPreview(() => new Promise(resolve => { finish = resolve }))
  try {
    await preview.open('slides.pdf')
    const pending = preview.links.handleOpenFile('notes.md')
    await Promise.resolve()
    if (action === 'newer file') await preview.open('new.pdf')
    if (action === 'close') act(() => preview.links.closePreview())
    if (action === 'leave and return') {
      preview.select('B')
      preview.select('A')
    }
    await act(async () => {
      finish('late content')
      await pending
    })
    expect(preview.links.previewState?.filePath).toBe(
      action === 'newer file' ? 'new.pdf' : action === 'close' ? undefined : 'slides.pdf',
    )
  } finally {
    act(() => preview.tree.unmount())
  }
})
