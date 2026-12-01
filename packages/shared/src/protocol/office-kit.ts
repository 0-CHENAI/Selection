/**
 * Frozen Wave 0 protocol contracts for the DeepSeek Harness Office architecture
 * (PPT + Word + Excel + PDF unified preview, quote-based collaboration, and
 * native template/sample pass-through).
 *
 * Kept alongside legacy `artifacts.ts` during Wave 1 so parallel workers can
 * build against stable types without breaking existing callers before Wave 2.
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

export type OfficeDocumentKind = 'pptx' | 'docx' | 'xlsx' | 'pdf'

export type OfficeKitPreviewRenderer = 'native' | 'wasm' | 'passthrough'

/** Page range occupied by a single Excel worksheet inside a rendered PDF preview. */
export interface OfficeSheetPageRange {
  name: string
  /** 1-based starting page number in the rendered PDF. */
  startPage: number
  /** Number of rendered PDF pages belonging to this worksheet. */
  pageCount: number
}

export interface OfficeKitPreviewRenderRequest {
  sessionId: string
  path: string
  /** Optional SHA-256 of the document already displayed; host may return `unchanged: true`. */
  knownSha256?: string
}

export interface OfficeKitPreviewPrepareCaseRequest {
  sessionId: string
  caseId: string
}

export type OfficeKitPreviewOperation =
  | ({ type: 'render' } & OfficeKitPreviewRenderRequest)
  | ({ type: 'prepareCase' } & OfficeKitPreviewPrepareCaseRequest)

export interface OfficeKitPreviewResult {
  previewId: string
  artifactId?: string
  baseVersion?: number
  path: string
  sha256: string
  unchanged?: true
  kind: 'pdf'
  pdfBase64?: string
  pdfPath?: string
  pageCount: number
  missingFonts: string[]
  /** Present for spreadsheet previews so the viewer can render bottom Sheet Tabs. */
  sheets?: OfficeSheetPageRange[]
  /** Bundled case sample or read-only preview target. */
  readOnly?: boolean
  renderer?: OfficeKitPreviewRenderer
}

/**
 * Lightweight quote / page / sheet context sent from the PDF side-panel preview
 * back to the main agent. Coexists freely with image/file attachments.
 */
export interface OfficeQuoteContext {
  path: string
  fileName: string
  kind: OfficeDocumentKind
  /** 1-based pinned page numbers (PPT slides or Word/PDF pages). */
  selectedPages?: number[]
  /** Active Excel worksheet name quoted from Sheet Tabs. */
  activeSheet?: string
  /** Text selected from the native PDF text layer. */
  quotedText?: string
  /** 1-based page number where `quotedText` was selected. */
  quotedPage?: number
}

/** Read-only native `.pptx` master template context passed directly to `python-pptx`. */
export interface OfficePptxTemplateContext {
  type: 'pptx_template'
  /** Absolute path to the read-only `.pptx` template original (`source.pptx` or bundled `.pptx`). */
  templatePath: string
  templateId?: string
  title?: string
  canvas?: string
  layouts?: string[]
  brandColor?: string
  logoPath?: string
  readOnly?: true
}

/** Read-only native `.docx` case/style sample context passed directly to `python-docx`. */
export interface OfficeDocxSampleContext {
  type: 'docx_sample'
  /** Absolute path to the read-only `.docx` sample (`example.docx`). */
  samplePath: string
  caseId?: string
  title?: string
  guidance?: string
  businessSkills?: string[]
  readOnly?: true
}

/** Read-only native `.xlsx` case sample context passed directly to `openpyxl`. */
export interface OfficeXlsxSampleContext {
  type: 'xlsx_sample'
  /** Absolute path to the read-only `.xlsx` sample (`example.xlsx`). */
  samplePath: string
  caseId?: string
  title?: string
  inputPaths?: string[]
  guidance?: string
  businessSkills?: string[]
  readOnly?: true
}

/** Unified pass-through template/sample context for PPT, Word, and Excel. */
export type OfficeTemplateContext =
  | OfficePptxTemplateContext
  | OfficeDocxSampleContext
  | OfficeXlsxSampleContext
