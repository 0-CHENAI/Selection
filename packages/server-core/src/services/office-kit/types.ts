/**
 * Frozen Wave 0 service types, constants, and error classes for `OfficeKitService`
 * (`packages/server-core/src/services/office-kit/`).
 *
 * Shared between Wave 1 Agent A2 (implementation), Agent B2 (PPT library/catalog
 * previews), and Wave 2 Agent A4 (SessionManager & OfficePreviewService wiring).
 */

import type { OfficeSheetPageRange } from '@craft-agent/shared/protocol'

export type OfficeKitErrorCode =
  | 'unavailable'
  | 'invalid-request'
  | 'invalid-document'
  | 'unsupported-format'
  | 'output-too-large'
  | 'timeout'
  | 'cancelled'
  | 'engine-failed'

export class OfficeKitError extends Error {
  readonly code: OfficeKitErrorCode
  readonly details?: Record<string, unknown>

  constructor(
    code: OfficeKitErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'OfficeKitError'
    this.code = code
    this.details = options?.details
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export type OfficeKitBackend = 'native' | 'wasm'
export type OfficeKitRenderer = OfficeKitBackend | 'passthrough'
export type OfficeKitTransport = 'in-process' | 'node-bridge'

export type OfficeRenderableFormat =
  | 'pptx'
  | 'ppt'
  | 'odp'
  | 'docx'
  | 'doc'
  | 'odt'
  | 'xlsx'
  | 'xls'
  | 'ods'
  | 'pdf'

export const OFFICE_KIT_DEFAULTS = {
  maxConcurrency: 2,
  timeoutMs: 120_000,
  maxInputBytes: 64 * 1024 * 1024,
  maxOutputBytes: 128 * 1024 * 1024,
  maxArchiveEntries: 20_000,
  maxUncompressedBytes: 512 * 1024 * 1024,
  maxDiskCacheBytes: 512 * 1024 * 1024,
  maxFontMetadataCacheBytes: 32 * 1024 * 1024,
  maxFontResolutionEntries: 4096,
  minDpi: 72,
  maxDpi: 300,
  defaultDpi: 144,
  minImages: 1,
  maxImages: 20,
  defaultMaxImages: 20,
} as const

export type OoxmlHealthSeverity = 'error' | 'warning'

export interface OoxmlHealthIssue {
  severity: OoxmlHealthSeverity
  code: string
  message: string
  /** Zip part path inside the OOXML archive (e.g. `ppt/slides/slide12.xml`). */
  part?: string
  /** Optional fine-grained location (e.g. slide/sheet/cell reference). */
  location?: string
}

export interface OoxmlHealthReport {
  path: string
  format: 'pptx' | 'docx' | 'xlsx' | 'unknown'
  /** True when `errorCount === 0` (warnings alone do not fail structural health). */
  ok: boolean
  errorCount: number
  warningCount: number
  issues: OoxmlHealthIssue[]
  durationMs?: number
}

export interface OfficeRenderedImage {
  /** 1-based page or slide number (for PPT/Word/PDF). */
  page?: number
  /** Exact worksheet name (for Excel). */
  sheet?: string
  /** Rendered A1 range (for Excel tiles or scoped renders). */
  range?: string
  width: number
  height: number
  png: Uint8Array
  bytes: number
}

export interface OfficeRenderImagesInput {
  path: string
  /** 1-based page spec for PPT/Word/PDF: e.g. `"1"`, `"1,3-5,last"`, `"all"`. */
  pages?: string
  /** Exact worksheet name for Excel. */
  sheet?: string
  /** A1 cell range for Excel: e.g. `"A1:P40"` or `"Summary!A1:P40"`. */
  range?: string
  /** Rasterization DPI (72–300, default 144). */
  dpi?: number
  /** Maximum number of images returned (1–20, default 20). */
  maxImages?: number
  /** Whether to attach deterministic OOXML health diagnostics when supported. */
  includeHealthCheck?: boolean
  signal?: AbortSignal
}

export interface OfficeRenderImagesResult {
  path: string
  format: OfficeRenderableFormat
  images: OfficeRenderedImage[]
  pageCount: number
  dpi: number
  missingFonts: string[]
  renderer: OfficeKitRenderer
  /** True if the requested page/tile set exceeded `maxImages` and was bounded. */
  truncated?: boolean
  /** Available worksheet names when rendering a spreadsheet. */
  sheets?: string[]
  structuralIssues?: OoxmlHealthIssue[]
}

export interface OfficeRenderPdfInput {
  path: string
  /** Optional SHA-256 already held by the caller; enables unchanged fast-path. */
  knownSha256?: string
  signal?: AbortSignal
}

export interface OfficeRenderPdfResult {
  path: string
  pdf: Uint8Array
  pageCount: number
  missingFonts: string[]
  sheets?: OfficeSheetPageRange[]
  sha256: string
  renderer: OfficeKitRenderer
  cached: boolean
  unchanged?: boolean
}

export interface OfficeConvertInput {
  inputPath: string
  outputPath: string
  /** Exact worksheet name required when converting multi-sheet workbooks to `.csv`. */
  sheet?: string
  /** Allow atomically overwriting an existing `outputPath` (default `false`). */
  overwrite?: boolean
  signal?: AbortSignal
}

export interface OfficeConvertResult {
  inputPath: string
  outputPath: string
  inputFormat: string
  outputFormat: string
  bytes: number
  pageCount?: number
  missingFonts: string[]
  renderer: OfficeKitBackend
}

export interface OfficeFormulaError {
  sheet: string
  cell: string
  error: string
  formula?: string
}

export interface OfficeRecalculateInput {
  path: string
  /** Optional output path (`.xlsx` or `.ods`). Omit to recalculate in place atomically. */
  outputPath?: string
  signal?: AbortSignal
}

export interface OfficeRecalculateResult {
  path: string
  backend: OfficeKitBackend
  sheetNames: string[]
  formulaCount: number
  uncachedFormulaCount: number
  formulaErrors: OfficeFormulaError[]
  missingFonts: string[]
  structuralIssues: OoxmlHealthIssue[]
}

export interface OfficeKitRuntimeInfo {
  available: boolean
  backend: OfficeKitBackend | null
  transport: OfficeKitTransport
  enginePackage?: string
  enginePath?: string
  version?: string
  reason?: string
}

export interface OfficeKitService {
  renderPdf(input: OfficeRenderPdfInput): Promise<OfficeRenderPdfResult>
  renderImages(input: OfficeRenderImagesInput): Promise<OfficeRenderImagesResult>
  convert(input: OfficeConvertInput): Promise<OfficeConvertResult>
  recalculate(input: OfficeRecalculateInput): Promise<OfficeRecalculateResult>
  discoverRuntime(): Promise<OfficeKitRuntimeInfo>
  dispose(): Promise<void>
}
