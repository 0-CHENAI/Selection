import * as React from 'react'
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('react-pdf', () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: ({ children }: { children?: React.ReactNode }) => React.createElement('div', { 'data-testid': 'mock-pdf-document' }, children),
  Page: ({ pageNumber }: { pageNumber: number }) => React.createElement('div', { 'data-testid': `mock-pdf-page-${pageNumber}` }),
}))
mock.module('react-pdf/dist/Page/AnnotationLayer.css', () => ({}))
mock.module('react-pdf/dist/Page/TextLayer.css', () => ({}))

let FontNotice: typeof import('../PDFPreviewOverlay').FontNotice
let normalizeMissingFonts: typeof import('../PDFPreviewOverlay').normalizeMissingFonts

beforeAll(async () => {
  const mod = await import('../PDFPreviewOverlay')
  FontNotice = mod.FontNotice
  normalizeMissingFonts = mod.normalizeMissingFonts
})

describe('normalizeMissingFonts', () => {
  it('trims, filters empty values, and deduplicates font family names', () => {
    expect(normalizeMissingFonts(undefined)).toEqual([])
    expect(normalizeMissingFonts([])).toEqual([])
    expect(normalizeMissingFonts(['  SimSun ', '', 'FangSong', 'SimSun', '  '])).toEqual([
      'SimSun',
      'FangSong',
    ])
  })
})

describe('FontNotice', () => {
  it('renders nothing when missingFonts is empty', () => {
    expect(renderToStaticMarkup(<FontNotice missingFonts={[]} />)).toBe('')
    expect(renderToStaticMarkup(<FontNotice />)).toBe('')
  })

  it('renders a compact warning icon button (not an inline banner) with missing font count', () => {
    const html = renderToStaticMarkup(
      <FontNotice missingFonts={['方正小标宋简体', '仿宋_GB2312', '方正小标宋简体']} />,
    )
    expect(html).toContain('data-testid="pdf-font-notice-trigger"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toMatch(/2 missing fonts|缺失 2 种字体/)
    // Non-modal popover starts closed until clicked
    expect(html).not.toContain('data-testid="pdf-font-notice-popover"')
  })
})

describe('PDFPreviewOverlay contract & DeepSeek Harness UX details', () => {
  const source = readFileSync(join(import.meta.dir, '../PDFPreviewOverlay.tsx'), 'utf8')

  it('supports light cool-gray and dark matte-black canvas with 12px page gap and text layer', () => {
    expect(source).toContain("theme === 'dark' ? 'bg-[#141416]' : 'bg-[#F0F1F4]'")
    expect(source).toContain('gap-3')
    expect(source).toContain('renderTextLayer={true}')
  })

  it('places FontNotice directly before the Reload button and always provides Open External', () => {
    const fontNoticePos = source.indexOf('<FontNotice missingFonts={missingFonts} />')
    const reloadPos = source.indexOf('data-testid="pdf-reload-button"')
    const openExternalPos = source.indexOf('data-testid="pdf-open-external-button"')
    expect(fontNoticePos).toBeGreaterThan(-1)
    expect(reloadPos).toBeGreaterThan(fontNoticePos)
    expect(openExternalPos).toBeGreaterThan(reloadPos)
  })

  it('dismisses FontNotice popover on Escape without closing the overlay and restores focus with preventScroll', () => {
    expect(source).toContain("if (event.key !== 'Escape') return")
    expect(source).toContain('event.stopPropagation()')
    expect(source).toContain('triggerRef.current?.focus({ preventScroll: true })')
  })

  it('exposes conversion loading and error fallback with Open External action', () => {
    expect(source).toContain('data-testid="pdf-preview-loading"')
    expect(source).toContain('data-testid="pdf-preview-error"')
    expect(source).toContain('data-testid="pdf-error-open-external"')
  })
})
