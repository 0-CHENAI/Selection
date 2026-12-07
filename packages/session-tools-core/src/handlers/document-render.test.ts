import { describe, it, expect } from 'bun:test';
import {
  handleDocumentRender,
  DOCUMENT_RENDER_DESCRIPTION,
  type DocumentToolContext,
} from './document-render.ts';
import type { DocumentRenderResult } from '../office-tool-contracts.ts';

function makeCtx(extra: Partial<DocumentToolContext> = {}): DocumentToolContext {
  return { sessionId: 's-doc-render', ...extra } as unknown as DocumentToolContext;
}

const samplePptxResult: DocumentRenderResult = {
  path: '/work/deck.pptx',
  format: 'pptx',
  pageCount: 12,
  dpi: 144,
  renderer: 'native',
  images: [
    { page: 1, label: 'Page 1', width: 1920, height: 1080, bytes: 12345, dataBase64: 'AAAA' },
    { page: 2, label: 'Page 2', width: 1920, height: 1080, bytes: 23456, dataBase64: 'BBBB' },
  ],
  missingFonts: ['FangSong_GB2312', 'KaiTi_GB2312'],
  structuralIssues: [
    {
      severity: 'warning',
      code: 'sample_warning',
      message: 'Example structural diagnostic',
      part: 'ppt/slides/slide1.xml',
    },
  ],
};

const sampleXlsxResult: DocumentRenderResult = {
  path: '/work/model.xlsx',
  format: 'xlsx',
  pageCount: 3,
  dpi: 144,
  renderer: 'native',
  sheets: ['经营总览', '收入明细', '假设'],
  images: [
    {
      sheet: '经营总览',
      range: 'A1:N35',
      label: 'Sheet 经营总览 (A1:N35)',
      width: 1680,
      height: 940,
      bytes: 54321,
      dataBase64: 'CCCC',
      savedPath: '/tmp/sheet-1.png',
    },
  ],
  missingFonts: [],
};

describe('document_render handler', () => {
  it('returns objective text and ordered PNG image blocks without any G4 or verdict boilerplate', async () => {
    let received: unknown;
    const result = await handleDocumentRender(
      makeCtx({
        supportsImages: true,
        documentRender: async args => {
          received = args;
          return samplePptxResult;
        },
      }),
      { path: '/work/deck.pptx', pages: '1-2', dpi: 144 },
    );

    expect(result.isError).toBe(false);
    expect(received).toEqual({ path: '/work/deck.pptx', pages: '1-2', dpi: 144, maxImages: 20 });

    const [header, ...rest] = result.content;
    expect(header.text).toContain('Rendered 2 images of /work/deck.pptx (12 slides in document) at 144 DPI with libreoffice-kit (native).');
    expect(header.text).toContain('Fonts not installed and substituted: FangSong_GB2312, KaiTi_GB2312.');
    expect(header.text).toContain('Structural diagnostics (1):');
    expect(header.text).not.toContain('<ppt_g4>');
    expect(header.text).not.toContain('verdict');
    expect(header.text).not.toContain('Leave the deck unchanged');
    expect(DOCUMENT_RENDER_DESCRIPTION).not.toContain('<ppt_g4>');

    expect(rest).toEqual([
      { type: 'text', text: 'Page 1: 1920x1080 px' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: 'Page 2: 1920x1080 px' },
      { type: 'image', data: 'BBBB', mimeType: 'image/png' },
    ]);

    // structuredContent strips base64 payload
    expect((result.structuredContent?.images as Array<Record<string, unknown>>)[0]?.dataBase64).toBeUndefined();
  });

  it('formats Excel sheet/range captions accurately', async () => {
    const result = await handleDocumentRender(
      makeCtx({
        supportsImages: true,
        documentRender: async () => sampleXlsxResult,
      }),
      { path: '/work/model.xlsx', sheet: '经营总览', range: 'A1:N35' },
    );

    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('Worksheets: 经营总览, 收入明细, 假设.');
    expect(result.content[0].text).toContain('Saved PNGs:');
    expect(result.content[0].text).toContain('/tmp/sheet-1.png');
    expect(result.content[1]).toEqual({ type: 'text', text: 'Sheet 经营总览 (A1:N35): 1680x940 px' });
    expect(result.content[2]).toEqual({ type: 'image', data: 'CCCC', mimeType: 'image/png' });
  });

  it('omits image blocks and lists savedPath objectively when supportsImages is false', async () => {
    const result = await handleDocumentRender(
      makeCtx({
        supportsImages: false,
        documentRender: async () => sampleXlsxResult,
      }),
      { path: '/work/model.xlsx', sheet: '经营总览', range: 'A1:N35' },
    );

    expect(result.isError).toBe(false);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain('does not support image inputs');
    expect(result.content[0].text).toContain('/tmp/sheet-1.png');
  });

  it('caps returned images at 20 and rejects pages+sheet or pages on xlsx', async () => {
    const twentyFiveImages: DocumentRenderResult = {
      ...samplePptxResult,
      pageCount: 25,
      images: Array.from({ length: 25 }, (_, i) => ({
        page: i + 1,
        label: `Page ${i + 1}`,
        width: 800,
        height: 600,
        bytes: 1000,
        dataBase64: `IMG_${i + 1}`,
      })),
    };
    const capped = await handleDocumentRender(
      makeCtx({ documentRender: async () => twentyFiveImages }),
      { path: '/work/deck.pptx' },
    );
    expect(capped.isError).toBe(false);
    // 1 header + 20 * (label + image) = 41
    expect(capped.content).toHaveLength(41);
    expect(capped.structuredContent?.truncated).toBe(true);

    const badCombo = await handleDocumentRender(
      makeCtx({ documentRender: async () => sampleXlsxResult }),
      { path: '/work/model.xlsx', pages: '1-2' },
    );
    expect(badCombo.isError).toBe(true);
    expect(badCombo.content[0].text).toContain('not supported for spreadsheets');

    const badSheetOnPptx = await handleDocumentRender(
      makeCtx({ documentRender: async () => samplePptxResult }),
      { path: '/work/deck.pptx', sheet: 'Slide1' },
    );
    expect(badSheetOnPptx.isError).toBe(true);
    expect(badSheetOnPptx.content[0].text).toContain('only supported for spreadsheets');

    const tooManyRequested = await handleDocumentRender(
      makeCtx({ documentRender: async () => samplePptxResult }),
      { path: '/work/deck.pptx', maxImages: 21 },
    );
    expect(tooManyRequested.isError).toBe(true);
  });

  it('strips UI metadata keys and reports unavailable host cleanly', async () => {
    const unavailable = await handleDocumentRender(makeCtx(), { path: '/work/a.pdf' });
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content[0].text).toContain('unavailable');

    let received: unknown;
    const ok = await handleDocumentRender(
      makeCtx({
        documentRender: async args => {
          received = args;
          return samplePptxResult;
        },
      }),
      { path: '/work/deck.pptx', _intent: 'preview', intent: 'preview', _displayName: 'Render', displayName: 'Render' },
    );
    expect(ok.isError).toBe(false);
    expect(received).toEqual({ path: '/work/deck.pptx', dpi: 144, maxImages: 20 });
  });

  it('prominently surfaces error-severity OOXML structural diagnostics in tool text output', async () => {
    const withErrors: DocumentRenderResult = {
      ...samplePptxResult,
      structuralIssues: [
        {
          severity: 'error',
          code: 'pptx-sppr-element-order',
          message: 'Slide 2 has 1 shape(s) whose spPr child order violates ECMA-376 CT_ShapeProperties.',
          part: 'ppt/slides/slide2.xml',
          location: 'slide 2',
        },
        {
          severity: 'error',
          code: 'pptx-gradfill-stop-pos',
          message: 'Slide 2 has 1 <a:gradFill> gradient(s) with 0..1000-scaled <a:gs pos> stop values.',
          part: 'ppt/slides/slide2.xml',
          location: 'slide 2',
        },
      ],
    };
    const result = await handleDocumentRender(
      makeCtx({
        supportsImages: true,
        documentRender: async () => withErrors,
      }),
      { path: '/work/deck.pptx', pages: '1-2', dpi: 144 },
    );
    expect(result.isError).toBe(false);
    const text = result.content[0].text;
    expect(text).toContain('OOXML STRUCTURAL ERRORS (2)');
    expect(text).toContain('Structural diagnostics (2):');
    expect(text).toContain('- [error] pptx-sppr-element-order (slide 2):');
    expect(text).toContain('- [error] pptx-gradfill-stop-pos (slide 2):');

    // Warning-only diagnostics surface in Structural diagnostics without the error banner
    const withAdvisoryOnly: DocumentRenderResult = {
      ...samplePptxResult,
      structuralIssues: [
        {
          severity: 'warning',
          code: 'pptx-gradfill-stop-pos',
          message: 'Slide 2 has 1 <a:gradFill> gradient(s) whose <a:gs pos> stop values all fall within 0..1000.',
          part: 'ppt/slides/slide2.xml',
          location: 'slide 2',
        },
      ],
    };
    const advisoryRes = await handleDocumentRender(
      makeCtx({
        supportsImages: true,
        documentRender: async () => withAdvisoryOnly,
      }),
      { path: '/work/deck.pptx', pages: '1-2', dpi: 144 },
    );
    expect(advisoryRes.isError).toBe(false);
    expect(advisoryRes.content[0].text).not.toContain('OOXML STRUCTURAL ERRORS');
    expect(advisoryRes.content[0].text).toContain('Structural diagnostics (1):');
    expect(advisoryRes.content[0].text).toContain('- [warning] pptx-gradfill-stop-pos (slide 2):');
  });
});
