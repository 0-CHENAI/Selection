/**
 * `document_convert` — objective Office format conversion handler.
 *
 * Converts legacy/modern Office files (.doc/.docx/.odt, .xls/.xlsx/.ods, .ppt/.pptx/.odp)
 * to modern OOXML, PDF, plain text, or CSV via `ctx.documentConvert`.
 * Enforces conversion matrix, workspace path boundaries, non-same-path, and safe overwrite guards.
 */

import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { SessionToolContext } from '../context.ts';
import {
  DocumentConvertSchema,
  type DocumentConvertArgs,
  type DocumentConvertResult,
  type OfficeToolHandlers,
} from '../office-tool-contracts.ts';
import { errorResponse } from '../response.ts';
import type { ToolResult } from '../types.ts';

export type DocumentConvertContext = SessionToolContext & OfficeToolHandlers;

export const DOCUMENT_CONVERT_DESCRIPTION = [
  'Convert an Office document using LibreOfficeKit.',
  'Supported conversions: Writer (.doc/.docx/.odt -> .pdf/.docx/.odt/.txt), Calc (.xls/.xlsx/.ods -> .pdf/.xlsx/.ods/.csv), Impress (.ppt/.pptx/.odp -> .pdf/.pptx/.odp).',
  'For multi-sheet spreadsheets exported to .csv, provide the exact sheet name.',
  'Refuses to overwrite an existing outputPath unless overwrite is explicitly set to true.',
].join(' ');

const CONVERSION_MATRIX: Readonly<Record<string, readonly string[]>> = {
  '.doc': ['.pdf', '.docx', '.odt', '.txt'],
  '.docx': ['.pdf', '.docx', '.odt', '.txt'],
  '.odt': ['.pdf', '.docx', '.odt', '.txt'],
  '.xls': ['.pdf', '.xlsx', '.ods', '.csv'],
  '.xlsx': ['.pdf', '.xlsx', '.ods', '.csv'],
  '.ods': ['.pdf', '.xlsx', '.ods', '.csv'],
  '.ppt': ['.pdf', '.pptx', '.odp'],
  '.pptx': ['.pdf', '.pptx', '.odp'],
  '.odp': ['.pdf', '.pptx', '.odp'],
};

const UI_METADATA_KEYS = new Set(['_intent', '_displayName', 'intent', 'displayName']);

function stripUiMetadata(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  return Object.fromEntries(
    Object.entries(rawArgs as Record<string, unknown>).filter(([key]) => !UI_METADATA_KEYS.has(key)),
  );
}

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const normalizedTarget = normalizePathForCompare(targetPath);
  const normalizedRoot = normalizePathForCompare(rootPath);
  const rel = relative(normalizedRoot, normalizedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function collectAuthorizedRoots(ctx: DocumentConvertContext): string[] {
  const roots = [ctx.workingDirectory, ctx.workspacePath, ctx.sessionPath, ctx.dataPath].filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0,
  );
  return roots;
}

function resolveToolPath(rawPath: string, baseDir?: string): string {
  if (isAbsolute(rawPath)) return resolve(rawPath);
  if (baseDir) return resolve(baseDir, rawPath);
  return resolve(rawPath);
}

function validatePathBoundaries(
  ctx: DocumentConvertContext,
  args: DocumentConvertArgs,
): { ok: true; resolvedInput: string; resolvedOutput: string } | { ok: false; error: string } {
  if (args.inputPath.includes('\0') || args.outputPath.includes('\0')) {
    return { ok: false, error: 'Invalid path: null bytes are not allowed.' };
  }

  const baseDir = ctx.workingDirectory ?? ctx.workspacePath;
  const resolvedInput = resolveToolPath(args.inputPath, baseDir);
  const resolvedOutput = resolveToolPath(args.outputPath, baseDir);

  if (normalizePathForCompare(resolvedInput) === normalizePathForCompare(resolvedOutput)) {
    return {
      ok: false,
      error: 'outputPath must differ from inputPath; in-place conversion is not allowed.',
    };
  }

  const roots = collectAuthorizedRoots(ctx);
  if (roots.length > 0) {
    if (!roots.some(root => isWithinRoot(resolvedInput, root))) {
      return {
        ok: false,
        error: `inputPath "${args.inputPath}" is outside the authorized workspace boundary.`,
      };
    }
    if (!roots.some(root => isWithinRoot(resolvedOutput, root))) {
      return {
        ok: false,
        error: `outputPath "${args.outputPath}" is outside the authorized workspace boundary.`,
      };
    }
  }

  return { ok: true, resolvedInput, resolvedOutput };
}

export function formatDocumentConvertResult(result: DocumentConvertResult): ToolResult {
  const pageInfo = result.pageCount !== undefined ? `, ${result.pageCount} pages` : '';
  const lines: string[] = [
    `Converted ${result.inputPath} (${result.inputFormat}) -> ${result.outputPath} (${result.outputFormat}, ${result.bytes} bytes${pageInfo}) with libreoffice-kit (${result.renderer}).`,
  ];

  if (result.missingFonts.length > 0) {
    lines.push(`Fonts not installed and substituted: ${result.missingFonts.join(', ')}.`);
  }

  const structuredContent: Record<string, unknown> = {
    inputPath: result.inputPath,
    outputPath: result.outputPath,
    inputFormat: result.inputFormat,
    outputFormat: result.outputFormat,
    bytes: result.bytes,
    ...(result.pageCount !== undefined ? { pageCount: result.pageCount } : {}),
    missingFonts: result.missingFonts,
    renderer: result.renderer,
  };

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent,
    isError: false,
  };
}

export async function handleDocumentConvert(
  ctx: DocumentConvertContext,
  rawArgs: unknown,
): Promise<ToolResult> {
  const sanitized = stripUiMetadata(rawArgs);
  const parsed = DocumentConvertSchema.safeParse(sanitized);
  if (!parsed.success) {
    return errorResponse(
      `Invalid document_convert input: ${parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  const args = parsed.data;
  const inputExt = extname(args.inputPath).toLowerCase();
  const outputExt = extname(args.outputPath).toLowerCase();

  const allowedOutputs = CONVERSION_MATRIX[inputExt];
  if (!allowedOutputs) {
    return errorResponse(
      `Unsupported input format "${inputExt || '(none)'}" for document_convert. ` +
        'Supported input formats: .doc, .docx, .odt, .xls, .xlsx, .ods, .ppt, .pptx, .odp.',
    );
  }

  if (!allowedOutputs.includes(outputExt)) {
    return errorResponse(
      `Cannot convert "${inputExt}" to "${outputExt || '(none)'}". ` +
        `Allowed output formats for ${inputExt}: ${allowedOutputs.join(', ')}.`,
    );
  }

  if (args.sheet !== undefined && outputExt !== '.csv') {
    return errorResponse(
      'The "sheet" parameter is only supported when exporting a spreadsheet to .csv.',
    );
  }

  const pathCheck = validatePathBoundaries(ctx, args);
  if (!pathCheck.ok) {
    return errorResponse(pathCheck.error);
  }

  if (!args.overwrite && ctx.fs?.exists?.(pathCheck.resolvedOutput)) {
    return errorResponse(
      `Output file already exists at "${args.outputPath}". Set overwrite: true to replace it atomically.`,
    );
  }

  if (!ctx.documentConvert) {
    return errorResponse('document_convert is unavailable in this host environment.');
  }

  let result: DocumentConvertResult;
  try {
    result = await ctx.documentConvert(args, ctx.signal);
  } catch (error) {
    return errorResponse(
      `document_convert failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return formatDocumentConvertResult(result);
}
