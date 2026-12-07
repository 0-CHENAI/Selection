import { afterEach, describe, expect, test } from 'bun:test'
import { OfficePreviewService, isSupportedOfficePreviewPath } from './office-preview'
import { setOfficeKitService, type OfficeKitService, type OfficeRenderPdfResult } from '../services/office-kit'

function createMockOfficeKit(handler: (input: { path: string; knownSha256?: string }) => Promise<OfficeRenderPdfResult>): OfficeKitService {
  return {
    renderPdf: handler,
    renderImages: async () => { throw new Error('not implemented') },
    convert: async () => { throw new Error('not implemented') },
    recalculate: async () => { throw new Error('not implemented') },
    discoverRuntime: async () => ({ available: true, backend: 'native', transport: 'in-process' }),
    dispose: async () => {},
  }
}

afterEach(() => {
  setOfficeKitService(null)
})

describe('OfficePreviewService', () => {
  test('recognizes supported Office & PDF extensions', () => {
    for (const ext of ['.pptx', '.ppt', '.odp', '.docx', '.doc', '.odt', '.xlsx', '.xls', '.ods', '.pdf']) {
      expect(isSupportedOfficePreviewPath(`/tmp/sample${ext}`)).toBe(true)
    }
    for (const ext of ['.txt', '.png', '.zip', '.html']) {
      expect(isSupportedOfficePreviewPath(`/tmp/sample${ext}`)).toBe(false)
    }
  })

  test('renders Office file to base64 PDF payload with missingFonts and renderer', async () => {
    const pdfBytes = new Uint8Array(Buffer.from('%PDF-1.7\nhello'))
    const mock = createMockOfficeKit(async (input) => ({
      path: input.path,
      pdf: pdfBytes,
      pageCount: 3,
      missingFonts: ['Calibri', 'SimSun'],
      sha256: 'a'.repeat(64),
      renderer: 'native',
      cached: false,
    }))
    const service = new OfficePreviewService(mock)

    const result = await service.render({ path: '/workspace/deck.pptx' })

    expect(result.path).toBe('/workspace/deck.pptx')
    expect(result.sha256).toBe('a'.repeat(64))
    expect(result.kind).toBe('pdf')
    expect(result.unchanged).toBeUndefined()
    expect(result.pageCount).toBe(3)
    expect(result.missingFonts).toEqual(['Calibri', 'SimSun'])
    expect(result.renderer).toBe('native')
    expect(Buffer.from(result.pdfBase64!, 'base64').toString('utf8')).toBe('%PDF-1.7\nhello')
  })

  test('returns unchanged fast-path without pdfBase64 when knownSha256 matches', async () => {
    const sha = 'b'.repeat(64)
    const mock = createMockOfficeKit(async (input) => {
      expect(input.knownSha256).toBe(sha)
      return {
        path: input.path,
        pdf: new Uint8Array(0),
        pageCount: 5,
        missingFonts: [],
        sha256: sha,
        renderer: 'native',
        cached: true,
        unchanged: true,
      }
    })
    setOfficeKitService(mock)
    const service = new OfficePreviewService()

    const result = await service.render({ path: '/workspace/report.docx', knownSha256: sha })

    expect(result.unchanged).toBe(true)
    expect(result.sha256).toBe(sha)
    expect(result.pdfBase64).toBeUndefined()
    expect(result.pageCount).toBe(5)
    expect(result.renderer).toBe('native')
  })

  test('rejects unsupported file extensions and missing OfficeKitService', async () => {
    const service = new OfficePreviewService()
    await expect(service.render({ path: '/workspace/notes.txt' })).rejects.toThrow('仅支持预览')
    await expect(service.render({ path: '/workspace/deck.pptx' })).rejects.toThrow('Office 预览引擎未就绪')
  })
})
