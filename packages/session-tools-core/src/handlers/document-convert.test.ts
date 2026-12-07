import { describe, it, expect } from 'bun:test';
import {
  handleDocumentConvert,
  type DocumentConvertContext,
} from './document-convert.ts';
import type { DocumentConvertResult } from '../office-tool-contracts.ts';

function makeCtx(extra: Partial<DocumentConvertContext> = {}): DocumentConvertContext {
  return { sessionId: 's-doc-convert', ...extra } as unknown as DocumentConvertContext;
}

const sampleConvertResult: DocumentConvertResult = {
  inputPath: '/work/legacy.doc',
  outputPath: '/work/modern.docx',
  inputFormat: 'doc',
  outputFormat: 'docx',
  bytes: 40960,
  missingFonts: ['SimSun'],
  renderer: 'native',
};

describe('document_convert handler', () => {
  it('converts supported formats (.doc -> .docx, .xls -> .xlsx, .ppt -> .pptx, .xlsx -> .csv with sheet)', async () => {
    let captured: unknown;
    const result = await handleDocumentConvert(
      makeCtx({
        workingDirectory: '/work',
        documentConvert: async args => {
          captured = args;
          return sampleConvertResult;
        },
      }),
      { inputPath: '/work/legacy.doc', outputPath: '/work/modern.docx' },
    );

    expect(result.isError).toBe(false);
    expect(captured).toEqual({
      inputPath: '/work/legacy.doc',
      outputPath: '/work/modern.docx',
      overwrite: false,
    });
    expect(result.content[0].text).toContain('Converted /work/legacy.doc (doc) -> /work/modern.docx (docx, 40960 bytes)');
    expect(result.content[0].text).toContain('Fonts not installed and substituted: SimSun.');
    expect(result.structuredContent?.bytes).toBe(40960);

    const csvResult = await handleDocumentConvert(
      makeCtx({
        workingDirectory: '/work',
        documentConvert: async args => ({
          inputPath: args.inputPath,
          outputPath: args.outputPath,
          inputFormat: 'xlsx',
          outputFormat: 'csv',
          bytes: 512,
          missingFonts: [],
          renderer: 'native',
        }),
      }),
      { inputPath: '/work/data.xlsx', outputPath: '/work/summary.csv', sheet: 'Summary', overwrite: true },
    );
    expect(csvResult.isError).toBe(false);
    expect(csvResult.structuredContent?.outputFormat).toBe('csv');
  });

  it('rejects same input/output path, unsupported format pairs, and sheet on non-csv outputs', async () => {
    const stub = async () => sampleConvertResult;

    const samePath = await handleDocumentConvert(
      makeCtx({ documentConvert: stub }),
      { inputPath: '/work/a.docx', outputPath: '/work/a.docx' },
    );
    expect(samePath.isError).toBe(true);
    expect(samePath.content[0].text).toContain('must differ');

    const badMatrix = await handleDocumentConvert(
      makeCtx({ documentConvert: stub }),
      { inputPath: '/work/a.pptx', outputPath: '/work/a.csv' },
    );
    expect(badMatrix.isError).toBe(true);
    expect(badMatrix.content[0].text).toContain('Cannot convert ".pptx" to ".csv"');

    const sheetOnPdf = await handleDocumentConvert(
      makeCtx({ documentConvert: stub }),
      { inputPath: '/work/a.xlsx', outputPath: '/work/a.pdf', sheet: 'Sheet1' },
    );
    expect(sheetOnPdf.isError).toBe(true);
    expect(sheetOnPdf.content[0].text).toContain('only supported when exporting a spreadsheet to .csv');
  });

  it('enforces workspace path boundaries when workingDirectory/workspacePath is configured', async () => {
    const stub = async () => sampleConvertResult;
    const escaped = await handleDocumentConvert(
      makeCtx({
        workingDirectory: '/work/project',
        workspacePath: '/work/ws',
        documentConvert: stub,
      }),
      { inputPath: '/work/project/a.docx', outputPath: '/outside/evil.pdf' },
    );
    expect(escaped.isError).toBe(true);
    expect(escaped.content[0].text).toContain('outside the authorized workspace boundary');
  });

  it('refuses to overwrite existing outputPath unless overwrite: true is specified', async () => {
    let called = false;
    const fsStub = {
      exists: (p: string) => p.endsWith('existing.pdf'),
    } as unknown as DocumentConvertContext['fs'];

    const blocked = await handleDocumentConvert(
      makeCtx({
        fs: fsStub,
        documentConvert: async () => {
          called = true;
          return sampleConvertResult;
        },
      }),
      { inputPath: '/work/a.docx', outputPath: '/work/existing.pdf' },
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain('overwrite: true');
    expect(called).toBe(false);

    const allowed = await handleDocumentConvert(
      makeCtx({
        fs: fsStub,
        documentConvert: async () => {
          called = true;
          return { ...sampleConvertResult, outputPath: '/work/existing.pdf', outputFormat: 'pdf', pageCount: 3 };
        },
      }),
      { inputPath: '/work/a.docx', outputPath: '/work/existing.pdf', overwrite: true },
    );
    expect(allowed.isError).toBe(false);
    expect(called).toBe(true);
    expect(allowed.content[0].text).toContain('3 pages');
  });

  it('surfaces multi-sheet CSV errors from host cleanly', async () => {
    const result = await handleDocumentConvert(
      makeCtx({
        documentConvert: async () => {
          throw new Error('Multi-sheet workbook requires "sheet" for .csv export. Available sheets: 总览, 明细.');
        },
      }),
      { inputPath: '/work/book.xlsx', outputPath: '/work/out.csv' },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Available sheets: 总览, 明细');
  });
});
