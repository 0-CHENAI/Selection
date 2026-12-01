/**
 * `document_recalculate` — full-workbook LibreOffice Calc recalculation handler.
 *
 * Recalculates all sheets synchronously via `ctx.documentRecalculate`, refreshes cached
 * formula results, and objectively reports `sheetNames`, `formulaCount`,
 * `uncachedFormulaCount`, `formulaErrors`, `missingFonts`, and `structuralIssues`.
 */

import { extname } from 'node:path';
import type { SessionToolContext } from '../context.ts';
import {
  DocumentRecalculateSchema,
  type DocumentRecalculateResult,
  type OfficeToolHandlers,
} from '../office-tool-contracts.ts';
import { errorResponse } from '../response.ts';
import type { ToolResult } from '../types.ts';

export type DocumentRecalculateContext = SessionToolContext & OfficeToolHandlers;

export const DOCUMENT_RECALCULATE_DESCRIPTION = [
  'Recalculate all formulas across every sheet of an .xlsx, .xls, or .ods workbook using LibreOffice Calc and refresh cached formula values.',
  'Always recalculates the entire workbook (the sheet parameter is not accepted).',
  'Omit outputPath to recalculate in place atomically, or specify an .xlsx/.ods outputPath.',
  'XLSX outputs include worksheet and formula diagnostics. Unavailable measurements are null for ODS or unreadable workbook metadata.',
].join(' ');

const SUPPORTED_INPUT_EXTS = new Set(['.xlsx', '.xls', '.ods']);
const SUPPORTED_OUTPUT_EXTS = new Set(['.xlsx', '.ods']);
const UI_METADATA_KEYS = new Set(['_intent', '_displayName', 'intent', 'displayName']);

function stripUiMetadata(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  return Object.fromEntries(
    Object.entries(rawArgs as Record<string, unknown>).filter(([key]) => !UI_METADATA_KEYS.has(key)),
  );
}

export function formatDocumentRecalculateResult(result: DocumentRecalculateResult): ToolResult {
  const lines: string[] = [
    `Recalculated ${result.path} with libreoffice-kit (${result.backend}).`,
  ];
  if (result.sheetNames !== null && result.formulaErrors !== null) {
    lines.push(
      `Sheets (${result.sheetNames.length}): ${result.sheetNames.join(', ') || '(none)'}.`,
      `Formulas: ${result.formulaCount} total, ${result.uncachedFormulaCount} uncached, ${result.formulaErrors.length} error(s).`,
    );
  } else {
    lines.push('Worksheet and formula diagnostics are unavailable for this output.');
  }

  if (result.formulaErrors?.length) {
    lines.push('Formula errors:');
    for (const err of result.formulaErrors) {
      lines.push(
        `- ${err.sheet}!${err.cell}: ${err.error}${err.formula ? ` (formula: =${err.formula})` : ''}`,
      );
    }
  }

  if (result.missingFonts.length > 0) {
    lines.push(`Fonts not installed and substituted: ${result.missingFonts.join(', ')}.`);
  }

  if (result.structuralIssues && result.structuralIssues.length > 0) {
    lines.push(`Structural diagnostics (${result.structuralIssues.length}):`);
    for (const issue of result.structuralIssues) {
      const loc = issue.location ?? issue.part;
      lines.push(`- [${issue.severity}] ${issue.code}${loc ? ` (${loc})` : ''}: ${issue.message}`);
    }
  }

  const structuredContent: Record<string, unknown> = {
    path: result.path,
    backend: result.backend,
    sheetNames: result.sheetNames,
    formulaCount: result.formulaCount,
    uncachedFormulaCount: result.uncachedFormulaCount,
    formulaErrors: result.formulaErrors,
    missingFonts: result.missingFonts,
    ...(result.structuralIssues ? { structuralIssues: result.structuralIssues } : {}),
  };

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent,
    isError: false,
  };
}

export async function handleDocumentRecalculate(
  ctx: DocumentRecalculateContext,
  rawArgs: unknown,
): Promise<ToolResult> {
  const sanitized = stripUiMetadata(rawArgs);

  if (
    sanitized &&
    typeof sanitized === 'object' &&
    !Array.isArray(sanitized) &&
    'sheet' in sanitized
  ) {
    return errorResponse(
      'Invalid document_recalculate input: "sheet" is not supported because LibreOffice Calc must recalculate the entire workbook across all sheets.',
    );
  }

  const parsed = DocumentRecalculateSchema.safeParse(sanitized);
  if (!parsed.success) {
    return errorResponse(
      `Invalid document_recalculate input: ${parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  const args = parsed.data;
  const inputExt = extname(args.path).toLowerCase();
  if (!SUPPORTED_INPUT_EXTS.has(inputExt)) {
    return errorResponse(
      `Unsupported input format "${inputExt || '(none)'}" for document_recalculate. Supported formats: .xlsx, .xls, .ods.`,
    );
  }

  if (args.outputPath !== undefined) {
    const outputExt = extname(args.outputPath).toLowerCase();
    if (!SUPPORTED_OUTPUT_EXTS.has(outputExt)) {
      return errorResponse(
        `Unsupported outputPath format "${outputExt || '(none)'}" for document_recalculate. Supported output formats: .xlsx, .ods.`,
      );
    }
  }

  if (!ctx.documentRecalculate) {
    return errorResponse('document_recalculate is unavailable in this host environment.');
  }

  let result: DocumentRecalculateResult;
  try {
    result = await ctx.documentRecalculate(args, ctx.signal);
  } catch (error) {
    return errorResponse(
      `document_recalculate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return formatDocumentRecalculateResult(result);
}
