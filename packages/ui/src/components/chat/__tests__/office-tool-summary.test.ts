import { describe, expect, it } from 'bun:test'
import {
  formatOfficeToolSummary,
  isOfficeDocumentTool,
  sanitizeOfficeToolOutput,
  stripLegacyPptG4Blocks,
} from '../office-tool-summary'
import { extractOverlayData } from '../../../lib/tool-parsers'

describe('isOfficeDocumentTool', () => {
  it('matches canonical and MCP-prefixed Office document tool names', () => {
    expect(isOfficeDocumentTool('document_render')).toBe(true)
    expect(isOfficeDocumentTool('mcp__session__document_render')).toBe(true)
    expect(isOfficeDocumentTool('session__document_convert')).toBe(true)
    expect(isOfficeDocumentTool('document_recalculate')).toBe(true)
    expect(isOfficeDocumentTool('mcp__session__load_workspace_dependencies')).toBe(true)
    expect(isOfficeDocumentTool('Read')).toBe(false)
    expect(isOfficeDocumentTool('Bash')).toBe(false)
  })
})

describe('formatOfficeToolSummary', () => {
  it('formats concise document_render summary with path, page count, dpi, backend, and missingFonts', () => {
    const result = JSON.stringify({
      path: 'C:\\work\\outputs\\quarterly-deck.pptx',
      pageCount: 14,
      dpi: 144,
      backend: 'native',
      missingFonts: ['方正小标宋简体', '仿宋_GB2312', 'Courier'],
      images: [{ page: 1, data: 'A'.repeat(5000) }],
    })

    const summary = formatOfficeToolSummary('mcp__session__document_render', result)
    expect(summary).toBe('quarterly-deck.pptx · 14 pages · 144 dpi · native · missing fonts: 方正小标宋简体, 仿宋_GB2312 (+1)')
    expect(summary).not.toContain('AAAA')
  })

  it('formats document_convert summary with input -> output and backend', () => {
    const result = JSON.stringify({
      inputPath: '/tmp/legacy.doc',
      outputPath: '/tmp/legacy.docx',
      backend: 'native',
      missingFonts: [],
    })
    expect(formatOfficeToolSummary('document_convert', result)).toBe('legacy.doc → legacy.docx · native')
  })

  it('formats document_recalculate summary with formula error count', () => {
    const result = JSON.stringify({
      path: '/work/model.xlsx',
      backend: 'native',
      formulaErrors: [{ cell: 'Sheet1!B5', error: '#DIV/0!' }],
    })
    expect(formatOfficeToolSummary('document_recalculate', result)).toBe('model.xlsx · native · 1 formula error')
  })

  it('formats load_workspace_dependencies summary', () => {
    const result = JSON.stringify({
      group: 'office',
      activatedTools: ['document_render', 'document_convert', 'document_recalculate'],
    })
    expect(formatOfficeToolSummary('load_workspace_dependencies', result)).toBe('office · 3 tools')
  })
})

describe('sanitizeOfficeToolOutput & extractOverlayData', () => {
  it('redacts large base64 image blobs from document_render overlay JSON', () => {
    const bigBase64 = 'iVBORw0KGgo'.repeat(40)
    const raw = JSON.stringify({
      path: 'deck.pptx',
      pageCount: 2,
      dpi: 144,
      backend: 'native',
      missingFonts: ['SimSun'],
      images: [
        { page: 1, width: 960, height: 540, data: bigBase64 },
        { page: 2, width: 960, height: 540, data: `data:image/png;base64,${bigBase64}` },
      ],
    })

    const sanitized = sanitizeOfficeToolOutput('document_render', raw)
    expect(sanitized).not.toContain(bigBase64)
    expect(sanitized).toContain('"pageCount": 2')
    expect(sanitized).toContain('"missingFonts"')

    const overlay = extractOverlayData({
      id: 'act-1',
      type: 'tool',
      status: 'completed',
      toolName: 'mcp__session__document_render',
      content: raw,
      timestamp: Date.now(),
    })
    expect(overlay?.type).toBe('json')
    if (overlay?.type === 'json') {
      expect(overlay.rawContent).not.toContain(bigBase64)
    }
  })
})

describe('stripLegacyPptG4Blocks', () => {
  it('strips persisted <ppt_g4> visual gate blocks while preserving prose', () => {
    const input = '已完成汇报演示文稿，请查看附件。\n\n<ppt_g4>{"path":"deck.pptx","coveredPages":[1,2],"verdict":"pass","findings":[]}</ppt_g4>\n\n如需调整随时告诉我。'
    expect(stripLegacyPptG4Blocks(input)).toBe('已完成汇报演示文稿，请查看附件。\n\n如需调整随时告诉我。')
  })

  it('strips unclosed trailing <ppt_g4> tags gracefully', () => {
    expect(stripLegacyPptG4Blocks('已完成导出。<ppt_g4>{"verdict":"pass"')).toBe('已完成导出。')
  })

  it('strips uppercase <PPT_G4> tags case-insensitively', () => {
    expect(stripLegacyPptG4Blocks('正文内容\n<PPT_G4>{"verdict":"pass"}</PPT_G4>\n结束')).toBe('正文内容\n结束')
  })

  it('returns ordinary markdown untouched', () => {
    const text = '# Report\n\nSee [deck.pptx](/work/deck.pptx).'
    expect(stripLegacyPptG4Blocks(text)).toBe(text)
  })
})
