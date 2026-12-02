import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StoredAttachment } from '@craft-agent/core'
import { TooltipProvider } from '../../tooltip'
import { ATTACHMENT_CARD_CLASSES } from '../attachment-helpers'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
mock.module('react-pdf', () => ({ pdfjs: { GlobalWorkerOptions: {} }, Document: () => null, Page: () => null }))

let UserMessageBubble: typeof import('../UserMessageBubble').UserMessageBubble

beforeAll(async () => {
  const module = await import('../UserMessageBubble')
  UserMessageBubble = module.UserMessageBubble
})

async function renderBubble(attachments: StoredAttachment[]) {
  const testI18n = createInstance()
  await testI18n.use(initReactI18next).init({
    lng: 'zh-Hans',
    fallbackLng: 'en',
    resources: {
      'zh-Hans': {
        translation: {
          'common.copy': '复制',
          'common.copied': '已复制',
          'chat.clickToOpen': '点击打开 {{name}}',
          'chat.followUps': '追问',
        },
      },
    },
    interpolation: { escapeValue: false },
  })

  return renderToStaticMarkup(
    <I18nextProvider i18n={testI18n}>
      <TooltipProvider>
        <UserMessageBubble
          content="请根据编制想法完成竞赛PPT编制"
          attachments={attachments}
        />
      </TooltipProvider>
    </I18nextProvider>,
  )
}

function extractDocumentCards(html: string): string[] {
  return html.match(/<div[^>]*data-attachment-card="document"[^>]*>/g) ?? []
}

function extractImageCards(html: string): string[] {
  return html.match(/<div[^>]*data-attachment-card="image"[^>]*>/g) ?? []
}

describe('UserMessageBubble uniform attachment cards', () => {
  it('renders long and short document filenames with identical fixed width, fixed height, and truncation classes', async () => {
    const longName = '数智事业部-杨佳东-变电AI识图建模系统.pptx'
    const shortName = '编制想法.txt'
    const html = await renderBubble([
      {
        id: 'att-pptx',
        name: longName,
        type: 'office',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        size: 1024 * 512,
        storedPath: '/workspace/数智事业部-杨佳东-变电AI识图建模系统.pptx',
      },
      {
        id: 'att-txt',
        name: shortName,
        type: 'text',
        mimeType: 'text/plain',
        size: 512,
        storedPath: '/workspace/编制想法.txt',
      },
    ])

    const documentCards = extractDocumentCards(html)
    expect(documentCards).toHaveLength(2)

    const [longCard, shortCard] = documentCards
    expect(longCard).toBe(shortCard)
    expect(longCard).toContain(ATTACHMENT_CARD_CLASSES.messageDocument)
    expect(longCard).toContain('h-14')
    expect(longCard).toContain('w-[200px]')
    expect(longCard).toContain('max-w-full')
    expect(longCard).toContain('overflow-hidden')
    expect(longCard).not.toContain('py-1.5')

    // Full filenames preserved in hover titles and rendered with 2-line clamp + single-line type label
    expect(html).toContain(`title="${longName}"`)
    expect(html).toContain(`title="${shortName}"`)
    expect(html).toContain(`title="点击打开 ${longName}"`)
    expect(html).toContain(`title="点击打开 ${shortName}"`)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.textColumn)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.fileName)
    expect(html).toContain(ATTACHMENT_CARD_CLASSES.fileType)
    expect(html).not.toContain('max-w-[120px]')

    // Row container stays wrap-safe and overflow-contained on narrow viewports
    expect(html).toContain('flex items-end gap-2 justify-end max-w-[80%] min-w-0 flex-wrap')
    expect(html).toContain('shrink-0 max-w-full cursor-pointer')
  })

  it('keeps image thumbnail cards square at the same fixed height alongside document cards', async () => {
    const html = await renderBubble([
      {
        id: 'att-img',
        name: 'preview.png',
        type: 'image',
        mimeType: 'image/png',
        size: 2048,
        storedPath: '/workspace/preview.png',
        thumbnailBase64: 'iVBORw0KGgo=',
      },
      {
        id: 'att-doc',
        name: '编制想法.txt',
        type: 'text',
        mimeType: 'text/plain',
        size: 512,
        storedPath: '/workspace/编制想法.txt',
      },
    ])

    const imageCards = extractImageCards(html)
    const documentCards = extractDocumentCards(html)

    expect(imageCards).toHaveLength(1)
    expect(documentCards).toHaveLength(1)
    expect(imageCards[0]).toContain(ATTACHMENT_CARD_CLASSES.messageImage)
    expect(imageCards[0]).toContain('h-14 w-14')
    expect(documentCards[0]).toContain('h-14 w-[200px]')
  })
})
