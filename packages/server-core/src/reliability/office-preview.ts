import { extname } from 'node:path'
import {
  OFFICE_SUPPORTED_PREVIEW_EXTENSIONS,
  type OfficePreviewResult,
} from '@craft-agent/shared/protocol'
import { getOfficeKitService, type OfficeKitService } from '../services/office-kit'

const PREVIEW_EXTENSIONS = new Set<string>([
  ...OFFICE_SUPPORTED_PREVIEW_EXTENSIONS,
  '.odp',
  '.odt',
  '.ods',
])

export function isSupportedOfficePreviewPath(filePath: string): boolean {
  return PREVIEW_EXTENSIONS.has(extname(filePath).toLowerCase())
}

export interface OfficePreviewRenderInput {
  path: string
  knownSha256?: string
  signal?: AbortSignal
}

/**
 * Stateless read-only Office -> PDF modal preview service backed by `OfficeKitService`.
 *
 * Replaces the legacy stateful interactive preview process pool with on-demand
 * LibreOfficeKit PDF rendering and SHA-256 unchanged fast-paths.
 */
export class OfficePreviewService {
  private readonly getService: () => OfficeKitService | null

  constructor(officeKitService?: OfficeKitService) {
    this.getService = officeKitService
      ? () => officeKitService
      : () => getOfficeKitService()
  }

  async render(input: OfficePreviewRenderInput): Promise<OfficePreviewResult> {
    if (!input.path || typeof input.path !== 'string') {
      throw new Error('Office 预览需要有效的文件路径')
    }
    if (!isSupportedOfficePreviewPath(input.path)) {
      throw new Error('仅支持预览 Word (.docx/.doc/.odt)、Excel (.xlsx/.xls/.ods)、PowerPoint (.pptx/.ppt/.odp) 与 PDF 文件')
    }

    const service = this.getService()
    if (!service) {
      throw new Error('Office 预览引擎未就绪，请稍后重试或使用默认应用打开')
    }

    const rendered = await service.renderPdf({
      path: input.path,
      ...(input.knownSha256 ? { knownSha256: input.knownSha256 } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })

    if (rendered.unchanged) {
      return {
        previewId: rendered.sha256,
        artifactId: '',
        baseVersion: '',
        path: rendered.path,
        sha256: rendered.sha256,
        unchanged: true,
        kind: 'pdf',
        pageCount: rendered.pageCount,
        missingFonts: rendered.missingFonts,
        renderer: rendered.renderer,
      }
    }

    const pdfBase64 = Buffer.from(
      rendered.pdf.buffer,
      rendered.pdf.byteOffset,
      rendered.pdf.byteLength,
    ).toString('base64')

    return {
      previewId: rendered.sha256,
      artifactId: '',
      baseVersion: '',
      path: rendered.path,
      sha256: rendered.sha256,
      kind: 'pdf',
      pdfBase64,
      pageCount: rendered.pageCount,
      missingFonts: rendered.missingFonts,
      renderer: rendered.renderer,
    }
  }

  dispose(): void {
    // Stateless: lifecycle is owned by the host-wide OfficeKitService singleton.
  }
}
