/**
 * Selectable PDF text layer helper built directly on `pdfjs-dist` `TextLayer`.
 * Lazily imports `pdfjs-dist` so non-browser test runners never evaluate
 * browser-only globals (`DOMMatrix`) at module import time.
 */

import type { PDFPageProxy, PageViewport } from 'pdfjs-dist'
import type { RenderPdfText } from './document'

/**
 * Create a `RenderPdfText` callback bound to a page's text overlay host element.
 * Renders selectable transparent text spans aligned to the canonical page viewport.
 */
export function createPdfTextRenderer(host: HTMLDivElement): RenderPdfText {
  return (page: PDFPageProxy, viewport: PageViewport) => {
    const layerEl = host.ownerDocument.createElement('div')
    layerEl.className = 'textLayer selection-pdf-text-layer'
    layerEl.style.setProperty('--scale-factor', String(viewport.scale))
    layerEl.style.setProperty('--total-scale-factor', String(viewport.scale))
    layerEl.style.setProperty('--user-unit', '1')

    let cancelled = false
    let activeLayer: { cancel(): void } | undefined

    const promise = import('pdfjs-dist').then((pdfjs) => {
      if (cancelled) return
      const TextLayerCtor = pdfjs.TextLayer
      if (typeof TextLayerCtor !== 'function') return
      const textLayer = new TextLayerCtor({
        textContentSource: page.streamTextContent(),
        container: layerEl,
        viewport,
      })
      activeLayer = textLayer
      return textLayer.render().then(() => {
        if (cancelled) return
        host.replaceChildren(layerEl)
      })
    })

    return {
      promise,
      cancel: () => {
        if (cancelled) return
        cancelled = true
        try {
          activeLayer?.cancel()
        } catch {
          // Ignore cancellation errors on already-settled TextLayer
        }
        layerEl.remove()
      },
    }
  }
}
