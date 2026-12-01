/**
 * Office document tool policy.
 *
 * `document_render`, `document_convert`, `document_recalculate`, and
 * `load_workspace_dependencies` are the sanctioned host Office tools backed by
 * LibreOfficeKit and Selection's bundled offline Python runtime. External
 * browsers and OCR remain blocked during isolated revisions.
 */
const OFFICE_ALLOWED_TOOL =
  /^(?:mcp__session__|session__)?(?:document_render|document_convert|document_recalculate|load_workspace_dependencies)$/
const DOCUMENT_RENDER_TOOL = /^(?:mcp__session__|session__)?document_render$/
const OCR_COMMAND =
  /(?:^|[\s/"'`;|&(])(?:tesseract|ocrmypdf|paddleocr|easyocr|pytesseract|pyocr|mmocr)(?:\.exe)?(?=[\s"'`;|&)]|$)|\bimport\s+(?:pytesseract|easyocr)\b|\bfrom\s+(?:pytesseract|easyocr|paddleocr)\b|VNRecognizeTextRequest|-m\s+(?:pytesseract|easyocr|paddleocr)\b/i

export function isDocumentRenderTool(toolName: string): boolean {
  return DOCUMENT_RENDER_TOOL.test(toolName)
}

export function isOfficeAllowedTool(toolName: string): boolean {
  return OFFICE_ALLOWED_TOOL.test(toolName)
}

export function assertOfficeRevisionTool(toolName: string, input: Record<string, unknown>): void {
  if (isOfficeAllowedTool(toolName)) return
  if (/browser|playwright|puppeteer|selenium/i.test(toolName)) {
    throw new Error('Office 文档编辑禁止调用外部浏览器，请使用内置 document_render 渲染页图进行检查。')
  }
  if (!/^(bash|shell|exec|exec_command)$/i.test(toolName)) return
  const command = String(input.command ?? input.cmd ?? '').replace(/\\\r?\n/g, ' ')
  if (OCR_COMMAND.test(command)) {
    throw new Error('Office 页面检查禁止 OCR。请调用 document_render 渲染页图后直接看图判断。命令未执行。')
  }
  if (
    /(?:^|[\s/"'])(?:google chrome|chrome|chromium|msedge|firefox|playwright|puppeteer|selenium)(?:\.app|[\s"']|$)/i.test(command)
    || /\b(?:open|xdg-open|start)\s+(?:-[a-z]+\s+)*(?:["']?(?:https?:|file:)|-a\b)/i.test(command)
  ) {
    throw new Error('Office 文档检查不允许启动外部浏览器；要查看渲染页面请调用 document_render。命令未执行。')
  }
}
