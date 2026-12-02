import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FileAttachment } from '../../../../shared/types'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('react-pdf', () => ({ pdfjs: { GlobalWorkerOptions: {} }, Document: () => null, Page: () => null }))

let AttachmentPreview: typeof import('../AttachmentPreview').AttachmentPreview
let ATTACHMENT_CARD_CLASSES: typeof import('@craft-agent/ui').ATTACHMENT_CARD_CLASSES

beforeAll(async () => {
  ;({ ATTACHMENT_CARD_CLASSES } = await import('@craft-agent/ui'))
  ;({ AttachmentPreview } = await import('../AttachmentPreview'))
})

function extractDocumentCards(html: string): string[] {
  return html.match(/<div[^>]*data-attachment-card="document"[^>]*>/g) ?? []
}

function extractImageCards(html: string): string[] {
  return html.match(/<div[^>]*data-attachment-card="image"[^>]*>/g) ?? []
}

describe('AttachmentPreview uniform attachment cards', () => {
  it('applies identical fixed width and height to long and short document filenames in the composer strip', () => {
    const longName = '数智事业部-杨佳东-变电AI识图建模系统.pptx'
    const shortName = '编制想法.txt'
    const attachments: FileAttachment[] = [
      {
        type: 'office',
        path: `/tmp/${longName}`,
        name: longName,
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: 1024 * 512,
      },
      {
        type: 'text',
        path: `/tmp/${shortName}`,
        name: shortName,
        mimeType: 'text/plain',
        size: 512,
      },
    ]

    const html = renderToStaticMarkup(
      <AttachmentPreview attachments={attachments} onRemove={() => {}} />,
    )

    const documentCards = extractDocumentCards(html)
    expect(documentCards).toHaveLength(2)

    for (const card of documentCards) {
      expect(card).toContain(ATTACHMENT_CARD_CLASSES.composerDocument)
      expect(card).toContain('h-16')
      expect(card).toContain('w-[200px]')
      expect(card).toContain('max-w-full')
      expect(card).toContain('overflow-hidden')
    }

    expect(html).toContain(`title="${longName}"`)
    expect(html).toContain(`title="${shortName}"`)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.textColumn)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.fileName)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.fileType)
    expect(html).not.toContain('max-w-[120px]')
  })

  it('matches image thumbnail height with document cards while keeping square image previews', () => {
    const attachments: FileAttachment[] = [
      {
        type: 'image',
        path: '/tmp/slide.png',
        name: 'slide.png',
        mimeType: 'image/png',
        size: 2048,
        base64: 'iVBORw0KGgo=',
      },
      {
        type: 'text',
        path: '/tmp/编制想法.txt',
        name: '编制想法.txt',
        mimeType: 'text/plain',
        size: 512,
      },
    ]

    const html = renderToStaticMarkup(
      <AttachmentPreview attachments={attachments} onRemove={() => {}} />,
    )

    const imageCards = extractImageCards(html)
    const documentCards = extractDocumentCards(html)

    expect(imageCards).toHaveLength(1)
    expect(documentCards).toHaveLength(1)
    expect(imageCards[0]).toContain(ATTACHMENT_CARD_CLASSES.composerImage)
    expect(imageCards[0]).toContain('h-16 w-16')
    expect(documentCards[0]).toContain('h-16 w-[200px]')
  })
})
