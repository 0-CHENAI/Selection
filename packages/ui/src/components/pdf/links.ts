import type { PageViewport, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'

export interface PdfLink {
  label: string
  url?: string
  destination?: string | unknown[]
  left: number
  top: number
  width: number
  height: number
}

/** Use PDF.js viewport coordinates so rotation and cropped page boxes apply to links. */
export async function readPdfLinks(page: PDFPageProxy, viewport: PageViewport): Promise<PdfLink[]> {
  const links: PdfLink[] = []
  for (const annotation of await page.getAnnotations({ intent: 'display' })) {
    if (annotation.subtype !== 'Link' || !Array.isArray(annotation.rect) || annotation.rect.length !== 4) continue
    const url = typeof annotation.url === 'string' && /^(?:https?:\/\/|mailto:)/i.test(annotation.url)
      ? annotation.url : undefined
    const destination = typeof annotation.dest === 'string' || Array.isArray(annotation.dest) ? annotation.dest : undefined
    if (!url && !destination) continue
    const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(annotation.rect)
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue
    links.push({
      url, destination, label: annotation.contentsObj?.str || url || (typeof destination === 'string' ? destination : ''),
      left: Math.min(x1, x2) / viewport.width, top: Math.min(y1, y2) / viewport.height,
      width: Math.abs(x2 - x1) / viewport.width, height: Math.abs(y2 - y1) / viewport.height,
    })
  }
  return links
}

export async function pdfDestinationPage(
  document: Pick<PDFDocumentProxy, 'getDestination' | 'getPageIndex' | 'numPages'>,
  destination: string | unknown[],
): Promise<number | null> {
  const target = typeof destination === 'string' ? await document.getDestination(destination) : destination
  const ref = target?.[0]
  let index: number
  if (typeof ref === 'number') index = ref
  else if (ref && typeof ref === 'object' && 'num' in ref && typeof ref.num === 'number' && 'gen' in ref && typeof ref.gen === 'number') {
    index = await document.getPageIndex({ num: ref.num, gen: ref.gen })
  } else return null
  return Number.isInteger(index) && index >= 0 && index < document.numPages ? index + 1 : null
}
