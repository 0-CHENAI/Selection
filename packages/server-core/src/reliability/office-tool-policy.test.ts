import { expect, test } from 'bun:test'
import { assertOfficeRevisionTool, isDocumentRenderTool, isOfficeAllowedTool } from './office-tool-policy'

test('isolated Office revisions block browser rendering before tool execution', () => {
  for (const command of [
    '"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless',
    'npx playwright screenshot http://localhost:1234',
    'open -a "Google Chrome" page.html',
    'xdg-open https://example.com',
  ]) expect(() => assertOfficeRevisionTool('Bash', { command })).toThrow()
  expect(() => assertOfficeRevisionTool('browser_navigate', { url: 'http://localhost' })).toThrow()
  expect(() => assertOfficeRevisionTool('mcp__session__browser_tool', { command: 'screenshot' })).toThrow()
  for (const command of ['python -s generate.py', 'ls -la']) {
    expect(() => assertOfficeRevisionTool('Bash', { command })).not.toThrow()
  }
})

test('sanctioned LibreOfficeKit and Python Office tools are allowed', () => {
  for (const tool of [
    'document_render',
    'document_convert',
    'document_recalculate',
    'load_workspace_dependencies',
  ]) {
    for (const prefix of ['', 'mcp__session__', 'session__']) {
      const name = `${prefix}${tool}`
      expect(isOfficeAllowedTool(name)).toBe(true)
      expect(() => assertOfficeRevisionTool(name, { path: '/tmp/report.docx' })).not.toThrow()
    }
  }
  expect(isDocumentRenderTool('document_render')).toBe(true)
  expect(isDocumentRenderTool('mcp__session__document_render')).toBe(true)
  expect(isDocumentRenderTool('mcp__other__document_render')).toBe(false)
  expect(isOfficeAllowedTool('document_render_browser')).toBe(false)
  expect(() => assertOfficeRevisionTool('document_render_browser', {})).toThrow()
})

test('OCR stays blocked during Office revisions', () => {
  for (const command of [
    'tesseract page-1.png out',
    'ocrmypdf in.pdf out.pdf',
    'python3 -m pytesseract page.png',
    'python3 -c "import pytesseract; print(pytesseract.image_to_string(\'p.png\'))"',
    'cd /tmp && /usr/local/bin/tesseract p.png -',
    'swift -e "let r = VNRecognizeTextRequest()"',
  ]) expect(() => assertOfficeRevisionTool('Bash', { command })).toThrow(/OCR/)
})
