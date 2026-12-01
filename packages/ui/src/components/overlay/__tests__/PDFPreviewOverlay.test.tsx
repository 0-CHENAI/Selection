import * as React from 'react'
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
mock.module('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: () => ({}),
  PDFWorker: { create: () => ({ destroy: () => {} }) },
  TextLayer: class {},
}))

let FontNotice: typeof import('../PDFPreviewOverlay').FontNotice
let DocumentPreviewHeader: typeof import('../PDFPreviewOverlay').DocumentPreviewHeader
let normalizeMissingFonts: typeof import('../PDFPreviewOverlay').normalizeMissingFonts
let extractPreviewFileName: typeof import('../PDFPreviewOverlay').extractPreviewFileName
let computePdfRasterRatio: typeof import('../../pdf/document').computePdfRasterRatio
let resolvePdfjsAssetUrls: typeof import('../../pdf/assets').resolvePdfjsAssetUrls

beforeAll(async () => {
  const overlayMod = await import('../PDFPreviewOverlay')
  const docMod = await import('../../pdf/document')
  const assetsMod = await import('../../pdf/assets')
  FontNotice = overlayMod.FontNotice
  DocumentPreviewHeader = overlayMod.DocumentPreviewHeader
  normalizeMissingFonts = overlayMod.normalizeMissingFonts
  extractPreviewFileName = overlayMod.extractPreviewFileName
  computePdfRasterRatio = docMod.computePdfRasterRatio
  resolvePdfjsAssetUrls = assetsMod.resolvePdfjsAssetUrls
})

describe('extractPreviewFileName', () => {
  it('extracts only the filename from Windows and POSIX paths', () => {
    expect(
      extractPreviewFileName(
        'C:\\Users\\CHENAI0\\.selection\\workspaces\\my-workspace\\sessions\\261201-plain-branch\\outputs\\青年科技论坛-变电AI识图建模系统-项目竞赛.pptx',
      ),
    ).toBe('青年科技论坛-变电AI识图建模系统-项目竞赛.pptx')
    expect(extractPreviewFileName('/Users/dev/docs/report.pdf')).toBe('report.pdf')
    expect(extractPreviewFileName('deck.pptx')).toBe('deck.pptx')
  })

  it('hides the storage prefix only for files in session attachments', () => {
    const stored = '4177f9e4-c6bc-440e-a435-9f125cbee758_NLP Pipeline.docx'
    expect(extractPreviewFileName(`/workspaces/demo/sessions/s1/attachments/${stored}`)).toBe('NLP Pipeline.docx')
    expect(extractPreviewFileName(`C:\\ws\\sessions\\s1\\attachments\\${stored}`)).toBe('NLP Pipeline.docx')
    expect(extractPreviewFileName(`/docs/${stored}`)).toBe(stored)
    expect(extractPreviewFileName('/sessions/s1/attachments/2026_report.pdf')).toBe('2026_report.pdf')
  })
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
    expect(html).not.toContain('data-testid="pdf-font-notice-popover"')
  })
})

describe('DocumentPreviewHeader', () => {
  it('shows only filename (full path in title), icon-only open external button, and non-overlapping compact layout', () => {
    const winPath =
      'C:\\Users\\CHENAI0\\.selection\\workspaces\\my-workspace\\sessions\\261201-plain-branch\\outputs\\青年科技论坛-变电AI识图建模系统-项目竞赛.pptx'
    const html = renderToStaticMarkup(
      <DocumentPreviewHeader
        filePath={winPath}
        formatLabel="PPTX"
        numPages={20}
        zoomScale={1}
        canZoom={true}
        onZoomOut={() => {}}
        onZoomReset={() => {}}
        onZoomIn={() => {}}
        missingFonts={['思源黑体 CN Normal']}
        onReload={() => {}}
        onOpenExternal={() => {}}
        isMaximized={false}
        onToggleMaximize={() => {}}
        onClose={() => {}}
      />,
    )

    // Filename displayed without full Windows directory prefix inside text node
    expect(html).toContain('>青年科技论坛-变电AI识图建模系统-项目竞赛<')
    expect(html).toContain('>.pptx<')
    expect(html).not.toContain('>C:\\Users\\CHENAI0')
    // Full path preserved in hover tooltip
    expect(html).toContain(`title="${winPath}"`)
    // File and window controls order: FontNotice -> Reload -> OpenExternal -> Maximize -> Close
    const fontPos = html.indexOf('data-testid="pdf-font-notice-trigger"')
    const reloadPos = html.indexOf('data-testid="pdf-reload-button"')
    const openPos = html.indexOf('data-testid="pdf-open-external-button"')
    const maxPos = html.indexOf('data-testid="pdf-maximize-button"')
    const closePos = html.indexOf('data-testid="pdf-close-button"')
    expect(fontPos).toBeGreaterThan(-1)
    expect(reloadPos).toBeGreaterThan(fontPos)
    expect(openPos).toBeGreaterThan(reloadPos)
    expect(maxPos).toBeGreaterThan(openPos)
    expect(closePos).toBeGreaterThan(maxPos)
    // Open external button is icon-only (no inline visible label text that could wrap vertically)
    const openBtnMatch = html.match(/data-testid="pdf-open-external-button"[^>]*>([\s\S]*?)<\/button>/)
    expect(openBtnMatch?.[1]).not.toMatch(/使用默认应用打开|Open in default app/)
  })
})

describe('Offline PDF.js engine (DeepSeek Harness alignment)', () => {
  it('caps HiDPI raster pixel ratio to 16M pixels without altering layout geometry', () => {
    expect(computePdfRasterRatio(1280, 720, 2)).toBe(2)
    // Huge 4000x4000 page at 3x DPR would exceed 16M pixels -> capped to sqrt(16_777_216 / 16_000_000) ≈ 1.024
    const capped = computePdfRasterRatio(4000, 4000, 3)
    expect(capped).toBeLessThan(1.05)
    expect(capped).toBeGreaterThan(1.0)
  })

  it('resolves local offline PDF.js asset URLs for both Vite dev and packaged Electron file://', () => {
    const devUrls = resolvePdfjsAssetUrls('http://localhost:5173/')
    expect(devUrls.workerUrl).toBe('http://localhost:5173/pdfjs/pdf.worker.min.mjs')
    expect(devUrls.cMapUrl).toBe('http://localhost:5173/pdfjs/cmaps/')
    expect(devUrls.standardFontDataUrl).toBe('http://localhost:5173/pdfjs/standard_fonts/')
    expect(devUrls.wasmUrl).toBe('http://localhost:5173/pdfjs/wasm/')

    const fileUrls = resolvePdfjsAssetUrls('file:///C:/Program%20Files/Selection/resources/app/dist/renderer/index.html')
    expect(fileUrls.workerUrl).toBe('file:///C:/Program%20Files/Selection/resources/app/dist/renderer/pdfjs/pdf.worker.min.mjs')
    expect(fileUrls.cMapUrl).toBe('file:///C:/Program%20Files/Selection/resources/app/dist/renderer/pdfjs/cmaps/')
    expect(fileUrls.standardFontDataUrl).toBe('file:///C:/Program%20Files/Selection/resources/app/dist/renderer/pdfjs/standard_fonts/')
    expect(fileUrls.wasmUrl).toBe('file:///C:/Program%20Files/Selection/resources/app/dist/renderer/pdfjs/wasm/')
  })

  it('uses offscreen double-buffering, serialized render queue, IntersectionObserver, and neutral canvas', () => {
    const viewerSource = readFileSync(join(import.meta.dir, '../../pdf/PdfDocumentViewer.tsx'), 'utf8')
    const runtimeSource = readFileSync(join(import.meta.dir, '../../pdf/runtime.ts'), 'utf8')
    const overlaySource = readFileSync(join(import.meta.dir, '../PDFPreviewOverlay.tsx'), 'utf8')

    // Neutral DeepSeek canvas background & 12px gap
    expect(viewerSource).toContain("theme === 'dark' ? 'bg-[#141416]' : 'bg-[#F0F1F4]'")
    // Double-buffered offscreen canvas + serialized render queue + IntersectionObserver
    expect(viewerSource).toContain("canvas.ownerDocument.createElement('canvas')")
    expect(viewerSource).toContain('ctx.drawImage(buffer, 0, 0)')
    expect(viewerSource).toContain('pendingRenderRef.current = pendingRenderRef.current')
    expect(viewerSource).toContain("rootMargin: '100% 0px'")
    // Selectable text layer + loading/error fallback testids
    expect(viewerSource).toContain('data-pdf-text=""')
    expect(viewerSource).toContain('data-testid="pdf-preview-loading"')
    expect(viewerSource).toContain('data-testid="pdf-preview-error"')
    expect(viewerSource).toContain('data-testid="pdf-error-open-external"')
    // Offline cloned bytes + local CMap/font/WASM without worker fetch
    expect(runtimeSource).toContain('data.slice()')
    expect(runtimeSource).toContain('cMapPacked: true')
    expect(runtimeSource).toContain('useWorkerFetch: false')
    // FontNotice Escape dismissal restores focus with preventScroll
    expect(overlaySource).toContain("if (event.key !== 'Escape') return")
    expect(overlaySource).toContain('event.stopPropagation()')
    expect(overlaySource).toContain('triggerRef.current?.focus({ preventScroll: true })')
  })
})
