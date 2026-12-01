import { describe, it, expect } from 'bun:test';
import {
  handleDocumentRecalculate,
  type DocumentRecalculateContext,
} from './document-recalculate.ts';
import type { DocumentRecalculateResult } from '../office-tool-contracts.ts';

function makeCtx(extra: Partial<DocumentRecalculateContext> = {}): DocumentRecalculateContext {
  return { sessionId: 's-doc-recalc', ...extra } as unknown as DocumentRecalculateContext;
}

const sampleRecalcResult: DocumentRecalculateResult = {
  path: '/work/financial-model.xlsx',
  backend: 'native',
  sheetNames: ['总览', '收入预测', '成本明细'],
  formulaCount: 120,
  uncachedFormulaCount: 0,
  formulaErrors: [
    { sheet: '总览', cell: 'D14', error: '#DIV/0!', formula: 'C14/B14' },
  ],
  missingFonts: ['Hiragino Sans GB'],
  structuralIssues: [
    {
      severity: 'warning',
      code: 'xlsx_formula_error',
      message: 'Cell 总览!D14 has error #DIV/0! (formula: =C14/B14).',
      part: 'xl/worksheets/sheet1.xml',
      location: '总览!D14',
    },
  ],
};

describe('document_recalculate handler', () => {
  it('recalculates whole workbook and returns verbatim structured metrics and objective text', async () => {
    let received: unknown;
    const result = await handleDocumentRecalculate(
      makeCtx({
        documentRecalculate: async args => {
          received = args;
          return sampleRecalcResult;
        },
      }),
      { path: '/work/financial-model.xlsx' },
    );

    expect(result.isError).toBe(false);
    expect(received).toEqual({ path: '/work/financial-model.xlsx' });
    expect(result.content[0].text).toContain('Recalculated /work/financial-model.xlsx with libreoffice-kit (native).');
    expect(result.content[0].text).toContain('Sheets (3): 总览, 收入预测, 成本明细.');
    expect(result.content[0].text).toContain('Formulas: 120 total, 0 uncached, 1 error(s).');
    expect(result.content[0].text).toContain('总览!D14: #DIV/0! (formula: =C14/B14)');
    expect(result.content[0].text).toContain('Fonts not installed and substituted: Hiragino Sans GB.');
    expect(result.structuredContent).toEqual(sampleRecalcResult as unknown as Record<string, unknown>);
  });

  it('reports unavailable ODS measurements in text and structured output', async () => {
    const ods = {
      ...sampleRecalcResult,
      path: '/work/model.ods',
      sheetNames: null,
      formulaCount: null,
      uncachedFormulaCount: null,
      formulaErrors: null,
      structuralIssues: [],
    };
    const result = await handleDocumentRecalculate(makeCtx({ documentRecalculate: async () => ods }), { path: ods.path });
    expect(result.content[0].text).toContain('diagnostics are unavailable');
    expect(result.content[0].text).not.toContain('0 error(s)');
    expect(result.structuredContent).toEqual(ods);
  });

  it('rejects the sheet parameter explicitly', async () => {
    let called = false;
    const result = await handleDocumentRecalculate(
      makeCtx({
        documentRecalculate: async () => {
          called = true;
          return sampleRecalcResult;
        },
      }),
      { path: '/work/financial-model.xlsx', sheet: '总览' },
    );

    expect(result.isError).toBe(true);
    expect(called).toBe(false);
    expect(result.content[0].text).toContain('"sheet" is not supported');
  });

  it('rejects unsupported input or output extensions', async () => {
    const stub = async () => sampleRecalcResult;

    const badInput = await handleDocumentRecalculate(
      makeCtx({ documentRecalculate: stub }),
      { path: '/work/report.docx' },
    );
    expect(badInput.isError).toBe(true);
    expect(badInput.content[0].text).toContain('Unsupported input format');

    const badOutput = await handleDocumentRecalculate(
      makeCtx({ documentRecalculate: stub }),
      { path: '/work/model.xlsx', outputPath: '/work/model.csv' },
    );
    expect(badOutput.isError).toBe(true);
    expect(badOutput.content[0].text).toContain('Unsupported outputPath format');
  });

  it('supports optional .xlsx/.ods outputPath and strips UI metadata keys', async () => {
    let received: unknown;
    const result = await handleDocumentRecalculate(
      makeCtx({
        documentRecalculate: async args => {
          received = args;
          return { ...sampleRecalcResult, path: args.outputPath ?? args.path, formulaErrors: [] };
        },
      }),
      { path: '/work/in.xls', outputPath: '/work/out.xlsx', _intent: 'recalc' },
    );

    expect(result.isError).toBe(false);
    expect(received).toEqual({ path: '/work/in.xls', outputPath: '/work/out.xlsx' });
  });
});
