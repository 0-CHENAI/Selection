/**
 * Frozen Wave 0 tool contracts for on-demand Office document tools
 * (`activationGroup: 'office'`).
 *
 * Shared across Wave 1 Agents A1 (`load_workspace_dependencies`),
 * A2 (`document_render`, `document_convert`, `document_recalculate`),
 * and Wave 2 Agent A4 (`SessionToolContext` & `tool-defs.ts` wiring).
 *
 * Self-contained inside `@craft-agent/session-tools-core` (zero circular deps).
 */

import { z } from 'zod';

// ============================================================
// Activation Group & Tool Name Constants
// ============================================================

export const OFFICE_ACTIVATION_GROUP = 'office' as const;

export const OFFICE_TOOL_NAMES = {
  LOAD_WORKSPACE_DEPENDENCIES: 'load_workspace_dependencies',
  DOCUMENT_RENDER: 'document_render',
  DOCUMENT_CONVERT: 'document_convert',
  DOCUMENT_RECALCULATE: 'document_recalculate',
} as const;

export const OFFICE_ACTIVATION_TOOL_NAMES = [
  OFFICE_TOOL_NAMES.LOAD_WORKSPACE_DEPENDENCIES,
  OFFICE_TOOL_NAMES.DOCUMENT_RENDER,
  OFFICE_TOOL_NAMES.DOCUMENT_CONVERT,
  OFFICE_TOOL_NAMES.DOCUMENT_RECALCULATE,
] as const;

export type OfficeActivationToolName = (typeof OFFICE_ACTIVATION_TOOL_NAMES)[number];

export const DOCUMENT_RENDER_MIN_DPI = 72;
export const DOCUMENT_RENDER_MAX_DPI = 300;
export const DOCUMENT_RENDER_DEFAULT_DPI = 144;
export const DOCUMENT_RENDER_MIN_IMAGES = 1;
export const DOCUMENT_RENDER_MAX_IMAGES = 20;
export const DOCUMENT_RENDER_DEFAULT_MAX_IMAGES = 20;

// ============================================================
// Shared Diagnostic Types
// ============================================================

export type OfficeStructuralIssueSeverity = 'error' | 'warning';

export interface OfficeStructuralIssue {
  severity: OfficeStructuralIssueSeverity;
  code: string;
  message: string;
  part?: string;
  location?: string;
}

// ============================================================
// 1. load_workspace_dependencies
// ============================================================

export const LoadWorkspaceDependenciesSchema = z.object({
  runtime: z
    .enum(['python'])
    .optional()
    .describe('Target bundled workspace runtime to inspect. Defaults to "python".'),
}).strict();

export type LoadWorkspaceDependenciesInput = z.input<typeof LoadWorkspaceDependenciesSchema>;
export type LoadWorkspaceDependenciesArgs = z.output<typeof LoadWorkspaceDependenciesSchema>;

export interface LoadWorkspaceDependenciesResult {
  /** Absolute path to Selection's immutable bundled Python executable (`CRAFT_OFFICE_PYTHON`). */
  python: string;
  /** Bundled CPython version string (e.g. `"3.12.16"`). */
  pythonVersion: string;
  /** Isolation flag that must always be passed when invoking the bundled Python. */
  isolatedFlag: '-s';
  /** Ready-to-use shell invocation template (`"<python>" -s <script.py>`). */
  invocation: string;
  /** Always true: all Office libraries are preinstalled offline. */
  offlineOnly: true;
  /** Map of preinstalled package name -> exact locked version. */
  packages: Record<string, string>;
  /** Concise operational guidance for executing scripts offline. */
  note: string;
}

// ============================================================
// 2. document_render
// ============================================================

const SPREADSHEET_EXT_RE = /\.(xlsx|xls|ods)$/i;
const PAGED_DOC_EXT_RE = /\.(pptx|ppt|odp|docx|doc|odt|pdf)$/i;

export const DocumentRenderSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .describe('Path to a .pptx, .ppt, .odp, .docx, .doc, .odt, .xlsx, .xls, .ods, or .pdf file.'),
  pages: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('PowerPoint/Word/PDF only (1-based): e.g. "1", "1,3-5,last", or "all". Cannot be combined with sheet or range.'),
  sheet: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Excel/Calc only: exact worksheet name to render. Cannot be combined with pages.'),
  range: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Excel/Calc only: A1 cell range such as "A1:P40" or "Sheet1!A1:P40". Cannot be combined with pages.'),
  dpi: z
    .number()
    .int()
    .min(DOCUMENT_RENDER_MIN_DPI)
    .max(DOCUMENT_RENDER_MAX_DPI)
    .optional()
    .default(DOCUMENT_RENDER_DEFAULT_DPI)
    .describe('Rasterization DPI between 72 and 300. Defaults to 144.'),
  maxImages: z
    .number()
    .int()
    .min(DOCUMENT_RENDER_MIN_IMAGES)
    .max(DOCUMENT_RENDER_MAX_IMAGES)
    .optional()
    .default(DOCUMENT_RENDER_DEFAULT_MAX_IMAGES)
    .describe('Maximum number of PNG images to return (1–20). Defaults to 20.'),
}).strict().superRefine((value, ctx) => {
  const hasPages = value.pages !== undefined;
  const hasSheetOrRange = value.sheet !== undefined || value.range !== undefined;

  if (hasPages && hasSheetOrRange) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pages'],
      message: 'Cannot combine "pages" with "sheet" or "range". Use "pages" for PowerPoint/Word/PDF, or "sheet"/"range" for spreadsheets.',
    });
  }

  if (hasPages && SPREADSHEET_EXT_RE.test(value.path)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pages'],
      message: '"pages" is not supported for spreadsheets (.xlsx/.xls/.ods). Use "sheet" and/or "range" instead.',
    });
  }

  if (hasSheetOrRange && PAGED_DOC_EXT_RE.test(value.path)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [value.sheet !== undefined ? 'sheet' : 'range'],
      message: '"sheet" and "range" are only supported for spreadsheets (.xlsx/.xls/.ods). Use "pages" instead.',
    });
  }
});

export type DocumentRenderInput = z.input<typeof DocumentRenderSchema>;
export type DocumentRenderArgs = z.output<typeof DocumentRenderSchema>;

export interface DocumentRenderImageItem {
  /** 1-based page or slide number (for PPT/Word/PDF). */
  page?: number;
  /** Exact worksheet name (for Excel). */
  sheet?: string;
  /** Rendered A1 range (for Excel). */
  range?: string;
  /** Human-readable caption label (e.g. `"Page 1"` or `"Sheet Summary (A1:N35)"`). */
  label: string;
  width: number;
  height: number;
  bytes: number;
  /** Optional saved PNG file path (returned when model cannot receive image blocks). */
  savedPath?: string;
  /** Base64-encoded PNG payload for image content blocks. */
  dataBase64?: string;
}

export interface DocumentRenderResult {
  path: string;
  format: string;
  pageCount: number;
  dpi: number;
  renderer: 'native' | 'wasm' | 'passthrough';
  images: DocumentRenderImageItem[];
  missingFonts: string[];
  sheets?: string[];
  truncated?: boolean;
  structuralIssues?: OfficeStructuralIssue[];
}

// ============================================================
// 3. document_convert
// ============================================================

export const DocumentConvertSchema = z.object({
  inputPath: z
    .string()
    .trim()
    .min(1)
    .describe('Path to the source Office document (.doc/.docx/.odt/.xls/.xlsx/.ods/.ppt/.pptx/.odp).'),
  outputPath: z
    .string()
    .trim()
    .min(1)
    .describe('Destination path (.pdf/.docx/.odt/.txt/.xlsx/.ods/.csv/.pptx/.odp). Must differ from inputPath.'),
  sheet: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Exact worksheet name when exporting a multi-sheet spreadsheet to .csv.'),
  overwrite: z
    .boolean()
    .optional()
    .default(false)
    .describe('Allow replacing an existing file at outputPath atomically. Defaults to false.'),
}).strict();

export type DocumentConvertInput = z.input<typeof DocumentConvertSchema>;
export type DocumentConvertArgs = z.output<typeof DocumentConvertSchema>;

export interface DocumentConvertResult {
  inputPath: string;
  outputPath: string;
  inputFormat: string;
  outputFormat: string;
  bytes: number;
  pageCount?: number;
  missingFonts: string[];
  renderer: 'native' | 'wasm';
}

// ============================================================
// 4. document_recalculate
// ============================================================

export const DocumentRecalculateSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .describe('Path to the .xlsx, .xls, or .ods workbook to recalculate across all sheets.'),
  outputPath: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Optional output path (.xlsx or .ods). Omit to recalculate in place atomically.'),
}).strict();

export type DocumentRecalculateInput = z.input<typeof DocumentRecalculateSchema>;
export type DocumentRecalculateArgs = z.output<typeof DocumentRecalculateSchema>;

export interface DocumentRecalculateFormulaError {
  sheet: string;
  cell: string;
  error: string;
  formula?: string;
}

export interface DocumentRecalculateResult {
  path: string;
  backend: 'native' | 'wasm';
  sheetNames: string[] | null;
  formulaCount: number | null;
  uncachedFormulaCount: number | null;
  formulaErrors: DocumentRecalculateFormulaError[] | null;
  missingFonts: string[];
  structuralIssues?: OfficeStructuralIssue[];
}

// ============================================================
// SessionToolContext Extension Interface
// ============================================================

/**
 * Host callback contract implemented by SessionManager / backends in Wave 2
 * and consumed by Wave 1 A1/A2 handlers.
 */
export interface OfficeToolHandlers {
  loadWorkspaceDependencies?: (
    args: LoadWorkspaceDependenciesArgs,
    signal?: AbortSignal,
  ) => Promise<LoadWorkspaceDependenciesResult>;
  documentRender?: (
    args: DocumentRenderArgs,
    signal?: AbortSignal,
  ) => Promise<DocumentRenderResult>;
  documentConvert?: (
    args: DocumentConvertArgs,
    signal?: AbortSignal,
  ) => Promise<DocumentConvertResult>;
  documentRecalculate?: (
    args: DocumentRecalculateArgs,
    signal?: AbortSignal,
  ) => Promise<DocumentRecalculateResult>;
}
