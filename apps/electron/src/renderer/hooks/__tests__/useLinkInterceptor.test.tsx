import { expect, it } from 'bun:test'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { getDocumentPreviewOwner, useLinkInterceptor } from '../useLinkInterceptor'

it('restores each conversation’s document and closes only the active preview', async () => {
  let links!: ReturnType<typeof useLinkInterceptor>
  function Probe({ scope }: { scope: string | null }) {
    links = useLinkInterceptor({
      previewScope: scope,
      openHtmlFile: async () => true,
      openFileExternal: async () => true,
      openUrl: async () => {},
      showInFolder: async () => {},
      readFile: async () => '',
      readFileDataUrl: async () => '',
      readFileBinary: async () => new Uint8Array(),
    })
    return null
  }
  let tree!: ReactTestRenderer
  act(() => { tree = create(<Probe scope="A" />) })
  const select = (scope: string | null) => act(() => tree.update(<Probe scope={scope} />))
  const open = (path: string) => act(async () => { await links.handleOpenFile(path) })
  try {
    await open('slides.pptx')
    select(null)
    expect(links.previewState).toBeNull()
    select('B')
    expect(links.previewState).toBeNull()
    await open('report.pdf')
    select('A')
    expect(links.previewState).toEqual({ type: 'office', filePath: 'slides.pptx' })
    act(() => links.closePreview())
    select('B')
    expect(links.previewState).toEqual({ type: 'pdf', filePath: 'report.pdf' })
    select('A')
    expect(links.previewState).toBeNull()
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
