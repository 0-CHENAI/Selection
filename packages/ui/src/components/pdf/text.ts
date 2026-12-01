/**
 * Selectable PDF text layer helper built directly on `pdfjs-dist` `TextLayer`.
 */

import * as pdfjs from 'pdfjs-dist'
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

    const TextLayerCtor = pdfjs.TextLayer
    if (typeof TextLayerCtor !== 'function') {
      return {
        promise: Promise.resolve(),
        cancel: () => {},
      }
    }

    let cancelled = false
    const textLayer = new TextLayerCtor({
      textContentSource: page.streamTextContent(),
      container: layerEl,
      viewport,
    })

    const promise = textLayer.render().then(() => {
      if (cancelled) return
      host.replaceChildren(layerEl)
    })

    return {
      promise,
      cancel: () => {
        if (cancelled) return
        cancelled = true
        try {
          textLayer.cancel()
        } catch {
          // Ignore cancellation errors on already-settled TextLayer
        }
        layerEl.remove()
      },
    }
  }
}
