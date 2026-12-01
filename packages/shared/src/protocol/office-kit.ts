/**
 * Frozen Wave 0 protocol contracts for lightweight read-only Office PDF modal
 * preview (reusing `PDFPreviewOverlay` with `missingFonts` notice and open-in-app).
 *
 * Strictly aligned with the pure-chat DeepSeek Harness architecture: no side-panel
 * selection/quote collaboration, no template/case libraries, and no Excel Sheet Tabs.
 */

export const OFFICE_SUPPORTED_PREVIEW_EXTENSIONS = [
  '.pptx',
  '.ppt',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pdf',
] as const

export type OfficeSupportedPreviewExtension =
  (typeof OFFICE_SUPPORTED_PREVIEW_EXTENSIONS)[number]

export type OfficeKitPreviewRenderer = 'native' | 'wasm' | 'passthrough'

export interface OfficeKitPreviewRenderRequest {
  sessionId?: string
  path: string
  /** Optional SHA-256 already held by the caller; host may return `unchanged: true`. */
  knownSha256?: string
}

export interface OfficeKitPreviewResult {
  path: string
  sha256: string
  unchanged?: true
  kind: 'pdf'
  pdfBase64?: string
  pageCount: number
  missingFonts: string[]
  renderer: OfficeKitPreviewRenderer
}
