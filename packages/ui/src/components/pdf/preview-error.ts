/**
 * Pure error classifier & formatter for the document preview panel (Office & PDF).
 *
 * Strips raw Electron IPC / filesystem wrappers and turns low-level errors into
 * accurate, format-aware, user-friendly titles and actionable explanations so a
 * DOCX permission/path/conversion error is never mislabeled as "PDF 渲染失败".
 */

export type PreviewErrorCategory =
  | 'not_found'
  | 'access_denied'
  | 'password_protected'
  | 'unsupported_format'
  | 'engine_unavailable'
  | 'office_conversion'
  | 'pdf_render'

export interface DescribedPreviewError {
  readonly category: PreviewErrorCategory
  readonly title: string
  readonly description: string
  readonly detail?: string
}

export interface DescribePreviewErrorOptions {
  /** Format badge label such as 'DOCX', 'XLSX', 'PPTX', 'OFFICE', or 'PDF'. */
  readonly formatLabel?: string
  /** Optional file path being previewed (shown for missing/restricted path errors). */
  readonly filePath?: string
  /** Whether the UI language is Chinese. */
  readonly isZh: boolean
}

/**
 * Strip noisy Electron IPC & wrapper prefixes so technical details stay readable.
 */
export function cleanPreviewErrorMessage(raw: string): string {
  let text = raw.trim()
  // Electron ipcMain.handle wraps thrown errors as:
  // "Error invoking remote method 'artifacts:officePreview': Error: <actual>"
  text = text.replace(/^Error invoking remote method '[^']+':\s*/i, '')
  while (/^Error:\s*/i.test(text)) {
    text = text.replace(/^Error:\s*/i, '')
  }
  text = text.replace(/^Failed to read file(?: as binary)?:\s*/i, '')
  return text.trim()
}

export function describePreviewError(
  rawError: string,
  options: DescribePreviewErrorOptions,
): DescribedPreviewError {
  const { formatLabel, filePath, isZh } = options
  const cleaned = cleanPreviewErrorMessage(rawError)
  const normalizedFormat = formatLabel?.trim().toUpperCase()
  const isOffice = Boolean(normalizedFormat && normalizedFormat !== 'PDF')

  // 1. Missing / moved / deleted file
  if (/\bENOENT\b|no such file|cannot find the (?:file|path)|file not found|找不到文件|文件不存在/i.test(cleaned)) {
    return {
      category: 'not_found',
      title: isZh ? '找不到该文件' : 'File not found',
      description: isZh
        ? '文件可能已被移动、重命名或删除，暂时无法加载预览。'
        : 'This file may have been moved, renamed, or deleted.',
      detail: filePath || undefined,
    }
  }

  // 2. Access / path boundary / sensitive file restriction
  if (/access denied|outside allowed directories|只能选择当前工作区|cannot read sensitive files|does not belong|\bEACCES\b|\bEPERM\b|permission denied/i.test(cleaned)) {
    if (/sensitive files/i.test(cleaned)) {
      return {
        category: 'access_denied',
        title: isZh ? '无法预览敏感文件' : 'Sensitive file blocked',
        description: isZh
          ? '出于安全保护，暂不支持内嵌预览包含敏感信息的文件。'
          : 'For security, sensitive files cannot be previewed inline.',
      }
    }
    return {
      category: 'access_denied',
      title: isZh ? '无法访问此位置的文件' : 'Cannot preview file from this location',
      description: isZh
        ? '当前文件位于应用允许读取的目录范围之外，请点击下方按钮使用系统默认应用打开。'
        : 'This file is outside the directories accessible for inline preview. Open it in your default app instead.',
      detail: filePath || undefined,
    }
  }

  // 3. Password-protected / encrypted document
  if (/PasswordException|password[- ]protected|受密码保护|encrypted|incorrect password/i.test(cleaned)) {
    return {
      category: 'password_protected',
      title: isZh ? '文档受密码保护' : 'Password-protected document',
      description: isZh
        ? '此文档已加密，暂不支持内嵌预览，请使用系统默认应用输入密码查看。'
        : 'Encrypted documents cannot be previewed inline. Open it in your default app to unlock it.',
    }
  }

  // 4. Unsupported document format
  if (/仅支持预览|请选择 Word、Excel|unsupported.*(?:format|office|extension)/i.test(cleaned)) {
    return {
      category: 'unsupported_format',
      title: isZh ? '暂不支持内嵌预览此格式' : 'Format not supported for preview',
      description: isZh
        ? '内嵌预览仅支持 Word (.docx)、Excel (.xlsx)、PowerPoint (.pptx) 与 PDF 文件，请使用默认应用打开。'
        : 'Inline preview supports Word (.docx), Excel (.xlsx), PowerPoint (.pptx), and PDF files. Open it in your default app instead.',
    }
  }

  // 5. Preview engine not ready / unavailable
  if (/预览引擎未就绪|preview is unavailable|not ready on the host|libreoffice.*not found|officekit/i.test(cleaned)) {
    return {
      category: 'engine_unavailable',
      title: isZh ? '预览引擎暂不可用' : 'Preview engine unavailable',
      description: isZh
        ? '文档转换引擎尚未就绪，可稍后点击重试，或直接使用系统默认应用打开。'
        : 'The document preview engine is not ready yet. Retry shortly or open the file in your default app.',
    }
  }

  // 6. Office document conversion failure (DOCX / XLSX / PPTX / etc.)
  if (isOffice) {
    const label = normalizedFormat === 'OFFICE' ? (isZh ? 'Office ' : 'Office ') : `${normalizedFormat} `
    return {
      category: 'office_conversion',
      title: isZh ? `无法预览 ${label.trim()} 文档` : `Unable to preview ${label.trim()} document`,
      description: isZh
        ? '生成文档排版预览时出现异常，可点击重新加载或使用系统默认应用打开查看。'
        : 'Something went wrong while converting this document for preview. Retry or open it in your default app.',
      detail: cleaned || undefined,
    }
  }

  // 7. Native PDF render failure
  const isGenericPdfError = !cleaned || /^PDF 渲染失败$|^Failed to (?:load|render) PDF$/i.test(cleaned)
  return {
    category: 'pdf_render',
    title: isZh ? '无法渲染 PDF 文档' : 'Unable to render PDF',
    description: isZh
      ? '该 PDF 文件可能已损坏或包含暂不支持的特性，可点击重新加载或使用系统默认应用打开。'
      : 'This PDF may be damaged or use unsupported features. Retry or open it in your default app.',
    detail: isGenericPdfError ? undefined : cleaned,
  }
}
