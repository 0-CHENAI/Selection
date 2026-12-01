import { describe, expect, it } from 'bun:test'
import { decodeBase64ToUint8Array, fetchOfficePdfPreview } from '../office-pdf-preview'
import type { OfficePreviewOperation, OfficePreviewResult } from '@craft-agent/shared/protocol'

describe('decodeBase64ToUint8Array', () => {
  it('decodes base64 PDF payloads accurately', () => {
    const sample = '%PDF-1.7\n'
    const base64 = Buffer.from(sample, 'utf8').toString('base64')
    const decoded = decodeBase64ToUint8Array(base64)
    expect(Buffer.from(decoded).toString('utf8')).toBe(sample)
  })
})

describe('fetchOfficePdfPreview', () => {
  it('invokes artifacts:officePreview with render operation and decodes pdfBase64 + missingFonts', async () => {
    const calls: OfficePreviewOperation[] = []
    const pdfBytes = Buffer.from('%PDF-1.7 test', 'utf8')

    const payload = await fetchOfficePdfPreview(
      async (op) => {
        calls.push(op)
        return {
          previewId: '',
          artifactId: '',
          baseVersion: '',
          path: 'C:\\work\\deck.pptx',
          sha256: 'abc123',
          kind: 'pdf',
          pdfBase64: pdfBytes.toString('base64'),
          pageCount: 5,
          missingFonts: ['FangSong', 'SimSun'],
          renderer: 'native',
        } satisfies OfficePreviewResult
      },
      { filePath: 'C:\\work\\deck.pptx', sessionId: 'sess-1' },
    )

    expect(calls).toEqual([{
      type: 'render',
      sessionId: 'sess-1',
      path: 'C:\\work\\deck.pptx',
    }])
    expect(Buffer.from(payload.pdfData).toString('utf8')).toBe('%PDF-1.7 test')
    expect(payload.sha256).toBe('abc123')
    expect(payload.missingFonts).toEqual(['FangSong', 'SimSun'])
    expect(payload.pageCount).toBe(5)
    expect(payload.renderer).toBe('native')
  })

  it('reuses cached PDF bytes when host responds with unchanged: true', async () => {
    const previous = {
      pdfData: new Uint8Array([37, 80, 68, 70]),
      sha256: 'sha-1',
      missingFonts: ['SimSun'],
      pageCount: 3,
      renderer: 'native' as const,
    }

    const next = await fetchOfficePdfPreview(
      async (op) => {
        expect(op).toEqual({
          type: 'render',
          sessionId: 'sess-1',
          path: '/work/doc.docx',
          knownSha256: 'sha-1',
        })
        return {
          previewId: '',
          artifactId: '',
          baseVersion: '',
          path: '/work/doc.docx',
          sha256: 'sha-1',
          unchanged: true,
          kind: 'pdf',
          pageCount: 3,
          missingFonts: ['SimSun'],
          renderer: 'native',
        }
      },
      { filePath: '/work/doc.docx', sessionId: 'sess-1', knownSha256: 'sha-1', previous },
    )

    expect(next.pdfData).toBe(previous.pdfData)
    expect(next.missingFonts).toEqual(['SimSun'])
  })

  it('throws a clear fallback error when host has not wired pdfBase64 yet', async () => {
    await expect(
      fetchOfficePdfPreview(
        async () => ({
          previewId: 'p1',
          artifactId: 'a1',
          baseVersion: 'v1',
          path: '/work/sheet.xlsx',
          html: '<html>legacy</html>',
        }),
        { filePath: '/work/sheet.xlsx', sessionId: 'sess-1' },
      ),
    ).rejects.toThrow(/default app/i)
  })
})
