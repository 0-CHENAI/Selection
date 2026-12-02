/**
 * `document_render` — objective document rasterization handler.
 *
 * Renders PowerPoint, Word, Excel, and PDF documents to PNG images via the host's
 * LibreOfficeKit / PDFium backend (`ctx.documentRender`) and returns objective
 * metadata, font diagnostics, structural health diagnostics (when present), and
 * PNG image content blocks in document order.
 */

import type { SessionToolContext } from '../context.ts';
import {
  DOCUMENT_RENDER_MAX_IMAGES,
  DocumentRenderSchema,
  type DocumentRenderArgs,
  type DocumentRenderImageItem,
  type DocumentRenderResult,
  type OfficeToolHandlers,
} from '../office-tool-contracts.ts';
import { errorResponse } from '../response.ts';
import type { ImageContent, TextContent, ToolResult } from '../types.ts';

export type DocumentToolContext = SessionToolContext & OfficeToolHandlers;

export const DOCUMENT_RENDER_DESCRIPTION = [
  'Render pages of a .pptx, .ppt, .odp, .docx, .doc, .odt, .xlsx, .xls, .ods, or .pdf file to PNG images using LibreOfficeKit / PDFium.',
  'PowerPoint/Word/PDF: pass optional pages (1-based: "1", "1,3-5,last", "all").',
  'Excel/Calc: pass optional sheet (exact worksheet name) and/or range (A1 range such as "A1:P40" or "Sheet1!A1:P40"); do not pass pages.',
  `Returns up to ${DOCUMENT_RENDER_MAX_IMAGES} images per call along with page count, DPI, renderer backend, missingFonts, and any structural diagnostics.`,
].join(' ');

const SUPPORTED_RENDER_EXT_RE = /\.(pptx|ppt|odp|docx|doc|odt|xlsx|xls|ods|pdf)$/i;
const UI_METADATA_KEYS = new Set(['_intent', '_displayName', 'intent', 'displayName']);

function stripUiMetadata(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  return Object.fromEntries(
    Object.entries(rawArgs as Record<string, unknown>).filter(([key]) => !UI_METADATA_KEYS.has(key)),
  );
}

function pageCountUnit(format: string): string {
  const lower = format.toLowerCase().replace(/^\./, '');
  if (lower === 'pptx' || lower === 'ppt' || lower === 'odp') return 'slides';
  if (lower === 'xlsx' || lower === 'xls' || lower === 'ods') return 'sheets';
  return 'pages';
}

export function formatDocumentRenderImageCaption(image: DocumentRenderImageItem): string {
  if (image.sheet) {
    const rangeSuffix = image.range ? ` (${image.range})` : '';
    return `Sheet ${image.sheet}${rangeSuffix}: ${image.width}x${image.height} px`;
  }
  if (image.page !== undefined) {
    return `Page ${image.page}: ${image.width}x${image.height} px`;
  }
  return `${image.label}: ${image.width}x${image.height} px`;
}

export function formatDocumentRenderResult(
  result: DocumentRenderResult,
  args: DocumentRenderArgs,
  supportsImages: boolean | undefined,
): ToolResult {
  const limit = Math.min(args.maxImages, DOCUMENT_RENDER_MAX_IMAGES);
  const images = result.images.slice(0, limit);
  const truncated = Boolean(result.truncated || result.images.length > limit);

  const unit = pageCountUnit(result.format);
  const lines: string[] = [
    `Rendered ${images.length} ${images.length === 1 ? 'image' : 'images'} of ${result.path} ` +
      `(${result.pageCount} ${unit} in document) at ${result.dpi} DPI with libreoffice-kit (${result.renderer}).`,
  ];

  if (result.missingFonts.length > 0) {
    lines.push(`Fonts not installed and substituted: ${result.missingFonts.join(', ')}.`);
  }

  if (result.sheets && result.sheets.length > 0) {
    lines.push(`Worksheets: ${result.sheets.join(', ')}.`);
  }

  if (truncated) {
    lines.push(
      `Output bounded to ${images.length} images (maxImages=${limit}). Specify pages or sheet/range to inspect remaining content.`,
    );
  }

  if (result.structuralIssues && result.structuralIssues.length > 0) {
    const errorCount = result.structuralIssues.filter(issue => issue.severity === 'error').length;
    if (errorCount > 0) {
      lines.push(
        `OOXML STRUCTURAL ERRORS (${errorCount}) — Microsoft Office may drop styling or fail to open this file; fix before delivery:`,
      );
    }
    lines.push(`Structural diagnostics (${result.structuralIssues.length}):`);
    for (const issue of result.structuralIssues) {
      const loc = issue.location ?? issue.part;
      lines.push(`- [${issue.severity}] ${issue.code}${loc ? ` (${loc})` : ''}: ${issue.message}`);
    }
  }

  const summaryImages = images.map(({ dataBase64: _dataBase64, ...meta }) => meta);
  const structuredContent: Record<string, unknown> = {
    path: result.path,
    format: result.format,
    pageCount: result.pageCount,
    dpi: result.dpi,
    renderer: result.renderer,
    images: summaryImages,
    missingFonts: result.missingFonts,
    ...(result.sheets ? { sheets: result.sheets } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(result.structuralIssues?.length ? { structuralIssues: result.structuralIssues } : {}),
  };

  if (supportsImages === false) {
    lines.push(
      'Current model does not support image inputs; PNG image blocks were omitted.',
    );
    for (const image of images) {
      const caption = formatDocumentRenderImageCaption(image);
      lines.push(image.savedPath ? `- ${caption} -> ${image.savedPath}` : `- ${caption}`);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent,
      isError: false,
    };
  }

  const savedItems = images.filter(image => Boolean(image.savedPath));
  if (savedItems.length > 0) {
    lines.push('Saved PNGs:');
    for (const image of savedItems) {
      lines.push(`- ${image.label} -> ${image.savedPath}`);
    }
  }

  const content: [TextContent, ...(TextContent | ImageContent)[]] = [
    { type: 'text', text: lines.join('\n') },
  ];

  for (const image of images) {
    const caption = formatDocumentRenderImageCaption(image);
    if (image.dataBase64) {
      content.push({ type: 'text', text: caption });
      content.push({
        type: 'image',
        data: image.dataBase64,
        mimeType: 'image/png',
      });
    } else if (image.savedPath) {
      content.push({ type: 'text', text: `${caption} (saved at ${image.savedPath})` });
    } else {
      content.push({ type: 'text', text: caption });
    }
  }

  return {
    content,
    structuredContent,
    isError: false,
  };
}

export async function handleDocumentRender(
  ctx: DocumentToolContext,
  rawArgs: unknown,
): Promise<ToolResult> {
  const sanitized = stripUiMetadata(rawArgs);
  const parsed = DocumentRenderSchema.safeParse(sanitized);
  if (!parsed.success) {
    return errorResponse(
      `Invalid document_render input: ${parsed.error.issues
        .map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`)
        .join('; ')}`,
    );
  }

  const args = parsed.data;
  if (!SUPPORTED_RENDER_EXT_RE.test(args.path)) {
    return errorResponse(
      'document_render only supports .pptx, .ppt, .odp, .docx, .doc, .odt, .xlsx, .xls, .ods, and .pdf files.',
    );
  }

  if (!ctx.documentRender) {
    return errorResponse('document_render is unavailable in this host environment.');
  }

  let result: DocumentRenderResult;
  try {
    result = await ctx.documentRender(args, ctx.signal);
  } catch (error) {
    return errorResponse(
      `document_render failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return formatDocumentRenderResult(result, args, ctx.supportsImages);
}
