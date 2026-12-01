import { describe, expect, it } from 'bun:test'
import { classifyFile, FILE_EXTENSIONS_PATTERN, getOfficeFormatLabel } from '../file-classification'

describe('classifyFile', () => {
  it('renders HTML files as a webpage preview, not source', () => {
    expect(classifyFile('D:\\selection\\巡察工作\\report.html')).toEqual({
      type: 'html',
      canPreview: true,
    })
    expect(classifyFile('index.htm')).toEqual({ type: 'html', canPreview: true })
    expect(classifyFile('docs/page.xhtml')).toEqual({ type: 'html', canPreview: true })
  })

  it('classifies Office documents (.pptx/.ppt/.docx/.doc/.xlsx/.xls) as previewable office files', () => {
    for (const file of [
      'C:\\Users\\demo\\deck.pptx',
      'slides/legacy.ppt',
      'reports/年度总结.DOCX',
      'archive/notice.doc',
      'finance/budget.xlsx',
      'finance/old-model.XLS',
    ]) {
      expect(classifyFile(file)).toEqual({ type: 'office', canPreview: true })
    }
    expect(getOfficeFormatLabel('C:\\Users\\demo\\deck.pptx')).toBe('PPTX')
    expect(getOfficeFormatLabel('reports/年度总结.DOCX')).toBe('DOCX')
    expect(getOfficeFormatLabel('finance/old-model.XLS')).toBe('XLS')
    expect(getOfficeFormatLabel('report.pdf')).toBeUndefined()
  })

  it('keeps archives, media, and macro-enabled xlsm external-only', () => {
    expect(classifyFile('macro.xlsm')).toEqual({ type: null, canPreview: false })
    expect(classifyFile('bundle.zip')).toEqual({ type: null, canPreview: false })
    expect(classifyFile('clip.mp4')).toEqual({ type: null, canPreview: false })
  })

  it('still treats XML as code and SVG as an image', () => {
    expect(classifyFile('data.xml')).toEqual({ type: 'code', canPreview: true })
    expect(classifyFile('logo.svg')).toEqual({ type: 'image', canPreview: true })
  })

  it('previews HEIC/HEIF after server-side JPEG transcode', () => {
    expect(classifyFile('IMG_0001.HEIC')).toEqual({ type: 'image', canPreview: true })
    expect(classifyFile('photo.heif')).toEqual({ type: 'image', canPreview: true })
  })

  it('still treats other code files as code', () => {
    expect(classifyFile('app.ts')).toEqual({ type: 'code', canPreview: true })
    expect(classifyFile('styles.css')).toEqual({ type: 'code', canPreview: true })
  })

  it('detects .html and Office paths for markdown autolinking', () => {
    const extRe = new RegExp(`\\.(?:${FILE_EXTENSIONS_PATTERN})$`, 'i')
    expect(extRe.test('report.html')).toBe(true)
    expect(extRe.test('deck.pptx')).toBe(true)
    expect(extRe.test('memo.docx')).toBe(true)
    expect(extRe.test('sheet.xlsx')).toBe(true)
    expect(extRe.test('legacy.doc')).toBe(true)
    expect(extRe.test('legacy.ppt')).toBe(true)
    expect(extRe.test('legacy.xls')).toBe(true)
  })
})
