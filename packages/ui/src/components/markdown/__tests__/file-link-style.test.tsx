import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
mock.module('react-pdf', () => ({ pdfjs: { GlobalWorkerOptions: {} }, Document: () => null, Page: () => null }))
const { Markdown } = await import('../Markdown')

describe('inline Markdown file links', () => {
  it('renders an inline file icon, bold weight, and mode-aware link class for file targets', () => {
    const html = renderToStaticMarkup(
      <Markdown>
        {'已删除 [文档大纲方案.html](file:///tmp/文档大纲方案.html) 与 [汇报.docx](file:///tmp/汇报.docx) 的内容。'}
      </Markdown>,
    )

    expect(html).toContain('markdown-file-link')
    expect(html).toContain('font-bold')
    expect(html).toContain('markdown-file-link-icon')
    expect(html).toContain('data-file-kind="code"')
    expect(html).toContain('data-file-kind="word"')
    expect(html).toContain('text-current dark:text-current')
    expect(html).toContain('文档大纲方案.html')
  })

  it('keeps ordinary web links free of file-link styling and icons', () => {
    const html = renderToStaticMarkup(
      <Markdown>{'参考 [Example](https://example.com/docs) 说明。'}</Markdown>,
    )

    expect(html).not.toContain('markdown-file-link')
    expect(html).not.toContain('data-file-kind=')
    expect(html).toContain('href="https://example.com/docs"')
  })

  it('defines light and dark mode colors for both NORM lavender and PRO gold', () => {
    const css = readFileSync(join(import.meta.dir, '../markdown-file-link.css'), 'utf8')

    expect(css).toContain('[data-work-mode="NORM"]')
    expect(css).toContain('.dark [data-work-mode="NORM"]')
    expect(css).toContain('[data-work-mode="PRO"]')
    expect(css).toContain('.dark [data-work-mode="PRO"]')
    expect(css).toContain('var(--pro-accent, oklch(0.50178870 0.09392988 58.44502375))')
    expect(css).toContain('var(--pro-accent, oklch(0.76808414 0.08380584 76.89195147))')
    expect(css).toContain('font-weight: 700')
  })
})
