import { expect, it } from 'bun:test'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { useLinkInterceptor } from '../useLinkInterceptor'

it('restores each conversation’s document and closes only the active preview', async () => {
  let links!: ReturnType<typeof useLinkInterceptor>
  function Probe({ scope }: { scope: string }) {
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
  const select = (scope: string) => act(() => tree.update(<Probe scope={scope} />))
  const open = (path: string) => act(async () => { await links.handleOpenFile(path) })
  try {
    await open('slides.pptx')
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
