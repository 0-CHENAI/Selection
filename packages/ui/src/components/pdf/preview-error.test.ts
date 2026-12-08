import { describe, expect, it } from 'bun:test'
import { cleanPreviewErrorMessage, describePreviewError } from './preview-error'

describe('preview-error', () => {
  it('strips Electron IPC and nested Error wrappers cleanly', () => {
    expect(
      cleanPreviewErrorMessage(
        "Error invoking remote method 'artifacts:officePreview': Error: Failed to read file as binary: ENOENT: no such file",
      ),
    ).toBe('ENOENT: no such file')
  })

  it('classifies missing files, access restrictions, passwords, and Office failures with clear format-aware titles', () => {
    const missing = describePreviewError(
      "Error invoking remote method 'artifacts:officePreview': Error: 找不到文件：C:\\Users\\demo\\Desktop\\a.docx",
      { formatLabel: 'DOCX', filePath: 'C:\\Users\\demo\\Desktop\\a.docx', isZh: true },
    )
    expect(missing.category).toBe('not_found')
    expect(missing.title).toBe('找不到该文件')
    expect(missing.detail).toBe('C:\\Users\\demo\\Desktop\\a.docx')

    const denied = describePreviewError(
      'Access denied: file path is outside allowed directories',
      { formatLabel: 'DOCX', filePath: 'D:\\Restricted\\secret.docx', isZh: true },
    )
    expect(denied.category).toBe('access_denied')
    expect(denied.title).toBe('无法访问此位置的文件')
    expect(denied.title).not.toContain('PDF')

    const sensitive = describePreviewError(
      'Access denied: cannot read sensitive files',
      { formatLabel: 'DOCX', isZh: true },
    )
    expect(sensitive.category).toBe('access_denied')
    expect(sensitive.title).toBe('无法预览敏感文件')

    const password = describePreviewError('此 PDF 受密码保护，暂不支持内嵌预览。', {
      formatLabel: 'PDF',
      isZh: true,
    })
    expect(password.category).toBe('password_protected')
    expect(password.title).toBe('文档受密码保护')

    const docxFailure = describePreviewError('LibreOffice conversion exited with code 1', {
      formatLabel: 'DOCX',
      isZh: true,
    })
    expect(docxFailure.category).toBe('office_conversion')
    expect(docxFailure.title).toBe('无法预览 DOCX 文档')
    expect(docxFailure.detail).toBe('LibreOffice conversion exited with code 1')

    const pdfFailure = describePreviewError('Invalid PDF structure', {
      formatLabel: 'PDF',
      isZh: true,
    })
    expect(pdfFailure.category).toBe('pdf_render')
    expect(pdfFailure.title).toBe('无法渲染 PDF 文档')
    expect(pdfFailure.detail).toBe('Invalid PDF structure')
  })
})
