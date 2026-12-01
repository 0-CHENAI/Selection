/**
 * Renderer helper for lightweight read-only Office -> PDF modal preview via
 * the frozen Wave 0 `artifacts:officePreview` IPC/RPC contract.
 */

import type { OfficePreviewOperation, OfficePreviewResult } from '@craft-agent/shared/protocol'

export interface OfficePdfPreviewPayload {
  pdfData: Uint8Array
  sha256?: string
  missingFonts: string[]
  pageCount?: number
  renderer?: 'native' | 'wasm' | 'passthrough'
}

export type OfficePreviewInvoker = (
  operation: OfficePreviewOperation,
) => Promise<OfficePreviewResult | void>

/** Decode a base64 string into a Uint8Array (works in browser, Electron renderer, and Bun tests). */
export function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const normalized = base64.replace(/\s+/g, '')
  if (typeof atob === 'function') {
    const binary = atob(normalized)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  }
  return Uint8Array.from(Buffer.from(normalized, 'base64'))
}

/**
 * Invoke `artifacts:officePreview` with `{ type: 'render', sessionId, path, knownSha256 }`
 * and normalize the response for `PDFPreviewOverlay`.
 *
 * When the host returns `{ unchanged: true }` and `previous` is provided, reuses
 * the previously decoded PDF bytes while refreshing `missingFonts` / metadata.
 */
export async function fetchOfficePdfPreview(
  invoke: OfficePreviewInvoker,
  params: {
    filePath: string
    sessionId?: string
    knownSha256?: string
    previous?: OfficePdfPreviewPayload | null
  },
): Promise<OfficePdfPreviewPayload> {
  const result = await invoke({
    type: 'render',
    sessionId: params.sessionId ?? '',
    path: params.filePath,
    ...(params.knownSha256 ? { knownSha256: params.knownSha256 } : {}),
  })

  if (!result || typeof result !== 'object') {
    throw new Error('Office PDF preview returned an empty response. You can open the file in your default app.')
  }

  const missingFonts = Array.isArray(result.missingFonts)
    ? result.missingFonts.filter((font): font is string => typeof font === 'string' && font.trim().length > 0)
    : []

  if (result.unchanged && params.previous?.pdfData) {
    return {
      pdfData: params.previous.pdfData,
      sha256: result.sha256 ?? params.previous.sha256,
      missingFonts,
      pageCount: result.pageCount ?? params.previous.pageCount,
      renderer: result.renderer ?? params.previous.renderer,
    }
  }

  if (typeof result.pdfBase64 !== 'string' || result.pdfBase64.trim().length === 0) {
    throw new Error('Office PDF preview is not ready on the host yet. Open the file in your default app instead.')
  }

  return {
    pdfData: decodeBase64ToUint8Array(result.pdfBase64),
    sha256: result.sha256,
    missingFonts,
    pageCount: result.pageCount,
    renderer: result.renderer,
  }
}
