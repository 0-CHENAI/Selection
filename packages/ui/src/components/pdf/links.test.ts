import { expect, test } from 'bun:test'
import type { PageViewport, PDFPageProxy } from 'pdfjs-dist'
import { pdfDestinationPage, readPdfLinks } from './links'

test('places PDF links in viewport coordinates and ignores unsupported actions', async () => {
  const rect = [20, 50, 10, 10]
  const annotations = [
    { subtype: 'Link', url: 'https://example.com', rect },
    { subtype: 'Link', dest: 'chapter', rect },
    { subtype: 'Link', url: 'file:///etc/hosts', rect },
    { subtype: 'Text', rect },
  ]
  const page = { getAnnotations: async () => annotations } as unknown as PDFPageProxy
  const viewport = { width: 100, height: 200, convertToViewportRectangle: () => [20, 150, 10, 190] } as unknown as PageViewport
  const links = await readPdfLinks(page, viewport)
  expect(links).toHaveLength(2)
  expect(links[0]).toMatchObject({ left: 0.1, top: 0.75, width: 0.1, height: 0.2, url: 'https://example.com' })
  expect(links[1]?.destination).toBe('chapter')
})

test('resolves named and explicit destinations to existing viewer pages', async () => {
  const doc = { numPages: 3, getDestination: async () => [{ num: 9, gen: 0 }], getPageIndex: async () => 1 }
  expect(await pdfDestinationPage(doc, 'chapter')).toBe(2)
  expect(await pdfDestinationPage(doc, [0])).toBe(1)
  expect(await pdfDestinationPage(doc, [3])).toBeNull()
})
