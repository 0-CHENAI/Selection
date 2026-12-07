import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'pdf.worker.mjs' }))
mock.module('react-pdf', () => ({ pdfjs: { GlobalWorkerOptions: {} }, Document: () => null, Page: () => null }))
const { Markdown } = await import('../Markdown')
const { classifyLocalPathTarget } = await import('../link-target')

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

  it('renders a folder icon instead of a file icon for directory links', () => {
    const html = renderToStaticMarkup(
      <Markdown>
        {'文件存放在 [outputs 目录](C:\\Users\\tester\\sessions\\demo\\outputs) 与 [技能目录](file:///Users/tester/skills/lieflat-charts/) 中。'}
      </Markdown>,
    )

    expect(html).toContain('markdown-file-link')
    expect(html).toContain('data-file-kind="folder"')
    expect(html).not.toContain('data-file-kind="file"')
    expect(html).toContain('title="outputs"')
    expect(html).toContain('title="lieflat-charts"')
  })

  it('classifies directories, dotfiles, extensionless files, and line-ref files accurately', () => {
    // Directories (with and without trailing slash)
    expect(classifyLocalPathTarget('C:\\Users\\tester\\outputs')).toEqual({ name: 'outputs', isDirectory: true })
    expect(classifyLocalPathTarget('C:\\Users\\tester\\outputs\\')).toEqual({ name: 'outputs', isDirectory: true })
    expect(classifyLocalPathTarget('/Users/tester/skills/lieflat-charts')).toEqual({ name: 'lieflat-charts', isDirectory: true })
    expect(classifyLocalPathTarget('/Users/tester/.selection')).toEqual({ name: '.selection', isDirectory: true })
    expect(classifyLocalPathTarget('/releases/v1.2.0')).toEqual({ name: 'v1.2.0', isDirectory: true })
    expect(classifyLocalPathTarget('/docs/1.项目资料')).toEqual({ name: '1.项目资料', isDirectory: true })
    expect(classifyLocalPathTarget('/docs/01.my-project')).toEqual({ name: '01.my-project', isDirectory: true })
    expect(classifyLocalPathTarget('/project/README/')).toEqual({ name: 'README', isDirectory: true })
    expect(classifyLocalPathTarget('C:/')).toEqual({ name: 'C:/', isDirectory: true })
    expect(classifyLocalPathTarget('/')).toEqual({ name: '/', isDirectory: true })

    // Real files (extensions, dotfiles, known extensionless files, editor :line refs)
    expect(classifyLocalPathTarget('/tmp/文档大纲方案.html')).toEqual({ name: '文档大纲方案.html', isDirectory: false })
    expect(classifyLocalPathTarget('/tmp/archive.7z')).toEqual({ name: 'archive.7z', isDirectory: false })
    expect(classifyLocalPathTarget('/project/.gitignore')).toEqual({ name: '.gitignore', isDirectory: false })
    expect(classifyLocalPathTarget('/project/.env.local')).toEqual({ name: '.env.local', isDirectory: false })
    expect(classifyLocalPathTarget('/project/README')).toEqual({ name: 'README', isDirectory: false })
    expect(classifyLocalPathTarget('/project/Makefile')).toEqual({ name: 'Makefile', isDirectory: false })
    expect(classifyLocalPathTarget('src/App.tsx:42:10')).toEqual({ name: 'App.tsx', isDirectory: false })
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
