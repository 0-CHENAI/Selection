/**
 * Canvas page rendering with HiDPI pixel-budget capping, cooperative
 * AbortSignal cancellation, and guaranteed page cleanup.
 *
 * Modeled after DeepSeek Harness `ui-sidebar-documentpreview/.../pdf/document.ts`.
 */

import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist'

/** Maximum pixel count per rendered page canvas (16M pixels = 64 MiB RGBA). */
export const MAX_PDF_RASTER_PIXELS = 16_777_216

/** Canonical CSS-pixel scale for PDF points (96 CSS px per 72 PDF pt). */
export const PDF_CSS_UNITS = 96 / 72

/** Minimal document interface required by the viewer. */
export type PdfDocument = Pick<PDFDocumentProxy, 'numPages' | 'getPage' | 'getDestination' | 'getPageIndex'>

/** One in-flight PDF load and its idempotent asynchronous cleanup. */
export interface PdfSession {
  readonly document: Promise<PdfDocument>
  dispose(): Promise<void>
}

/** Page geometry expressed in canonical CSS pixels (at scale 96/72). */
export interface PdfPageSize {
  readonly width: number
  readonly height: number
}

/** Optional selectable text layer render handle sharing the page cleanup barrier. */
export type RenderPdfText = (page: PDFPageProxy, viewport: PageViewport) => {
  readonly promise: Promise<void>
  cancel(): void
}

/**
 * Cap the raster pixel ratio so large zoom levels on HiDPI screens cannot
 * exceed GPU / canvas memory limits while preserving layout CSS dimensions.
 */
export function computePdfRasterRatio(width: number, height: number, pixelRatio: number): number {
  const safeRatio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1
  const area = Math.max(1, width * height)
  const maxRatio = Math.sqrt(MAX_PDF_RASTER_PIXELS / area)
  return Math.max(0.25, Math.min(safeRatio, maxRatio))
}

/**
 * Render one PDF page into an exclusively owned offscreen `canvas`.
 *
 * Cancellation cannot write dimensions after a delayed `getPage`; active render
 * and text tasks are cancelled and awaited BEFORE `page.cleanup()` runs so
 * PDF.js never hits concurrent-canvas errors.
 */
export async function renderPdfPage(
  document: PdfDocument,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  pixelRatio: number | ((size: PdfPageSize) => number),
  renderText?: RenderPdfText,
): Promise<PdfPageSize> {
  signal.throwIfAborted()
  const page: PDFPageProxy = await document.getPage(pageNumber)
  try {
    signal.throwIfAborted()
    const viewport = page.getViewport({ scale: PDF_CSS_UNITS })
    const resolvedPixelRatio =
      typeof pixelRatio === 'function'
        ? pixelRatio({ width: viewport.width, height: viewport.height })
        : pixelRatio
    const ratio = computePdfRasterRatio(viewport.width, viewport.height, resolvedPixelRatio)

    canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio))

    const task = page.render({
      canvas,
      viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
    })

    let text: ReturnType<RenderPdfText> | undefined
    let cancelled = false
    const cancel = (): void => {
      if (cancelled) return
      cancelled = true
      task.cancel()
      text?.cancel()
    }

    signal.addEventListener('abort', cancel, { once: true })
    try {
      text = renderText?.(page, viewport)
      if (signal.aborted) cancel()
      await Promise.all([task.promise, text?.promise])
      signal.throwIfAborted()
      return { width: viewport.width, height: viewport.height }
    } catch (error) {
      cancel()
      await Promise.allSettled([task.promise, text?.promise])
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  } finally {
    page.cleanup()
  }
}
