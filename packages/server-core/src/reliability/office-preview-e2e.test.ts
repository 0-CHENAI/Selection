import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS, type OfficePreviewResult } from '@craft-agent/shared/protocol'
import { registerFilesHandlers } from '../handlers/rpc/files'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RequestContext, RpcServer } from '../transport'
import { createManagedSession, SessionManager } from '../sessions/SessionManager'
import { createOfficeKitService, setOfficeKitService, type OfficeKitService } from '../services/office-kit'

function makeZip(entries: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(entries)) {
    input[name] = Buffer.from(content, 'utf8')
  }
  return zipSync(input, { level: 6 })
}

function writeMinimalPptx(outPath: string): void {
  const slideRel =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '</Relationships>'
  writeFileSync(
    outPath,
    makeZip({
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>',
      'ppt/presentation.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>' +
        '<p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
      'ppt/_rels/presentation.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '</Relationships>',
      'ppt/slideMasters/slideMaster1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
        '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
        '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
      'ppt/slideMasters/_rels/slideMaster1.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
        '</Relationships>',
      'ppt/slideLayouts/slideLayout1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">' +
        '<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>' +
        '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>',
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        '</Relationships>',
      'ppt/theme/theme1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="QA">' +
        '<a:themeElements><a:clrScheme name="QA"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
        '<a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>' +
        '<a:accent1><a:srgbClr val="1D4ED8"/></a:accent1><a:accent2><a:srgbClr val="047857"/></a:accent2>' +
        '<a:accent3><a:srgbClr val="B45309"/></a:accent3><a:accent4><a:srgbClr val="6D28D9"/></a:accent4>' +
        '<a:accent5><a:srgbClr val="BE123C"/></a:accent5><a:accent6><a:srgbClr val="0369A1"/></a:accent6>' +
        '<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>' +
        '<a:fontScheme name="QA"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
        '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
        '<a:fmtScheme name="QA"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
        '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
        '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
        '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
        '</a:themeElements></a:theme>',
      'ppt/slides/slide1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Banner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1371600"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1D4ED8"/></a:solidFill></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="2800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>QA Preview PPTX</a:t></a:r></a:p></p:txBody></p:sp>' +
        '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>',
      'ppt/slides/_rels/slide1.xml.rels': slideRel,
    }),
  )
}

function writeMissingFontDocx(outPath: string, missingFont: string): void {
  writeFileSync(
    outPath,
    makeZip({
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
      'word/document.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        `<w:p><w:r><w:rPr><w:rFonts w:ascii="${missingFont}" w:hAnsi="${missingFont}" w:eastAsia="${missingFont}"/></w:rPr><w:t>Missing font preview check</w:t></w:r></w:p>` +
        '<w:sectPr/></w:body></w:document>',
    }),
  )
}

function writeMinimalXlsx(outPath: string): void {
  writeFileSync(
    outPath,
    makeZip({
      '[Content_Types].xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
      '_rels/.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
      'xl/workbook.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>',
      'xl/worksheets/sheet1.xml':
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>Revenue</t></is></c><c r="B1"><v>1250</v></c></row>' +
        '</sheetData></worksheet>',
    }),
  )
}

describe('artifacts:officePreview end-to-end RPC & security regression', () => {
  let root: string
  let outsideDir: string
  let cacheDir: string
  let officeKit: OfficeKitService
  let workspaceLookup: ReturnType<typeof spyOn>
  let manager: SessionManager
  let officePreviewHandler: HandlerFn
  let ctx: RequestContext
  let sessionId: string

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'office-preview-e2e-ws-')))
    outsideDir = realpathSync(mkdtempSync(join(tmpdir(), 'office-preview-e2e-out-')))
    cacheDir = realpathSync(mkdtempSync(join(tmpdir(), 'office-preview-e2e-cache-')))

    const workspace = { id: 'ws-office-preview-e2e', rootPath: root, name: 'QA Workspace' }
    workspaceLookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(workspace as never)

    officeKit = createOfficeKitService({ cacheDir })
    setOfficeKitService(officeKit)

    manager = new SessionManager()
    sessionId = 'sess-office-preview-e2e'
    const managed = createManagedSession(
      { id: sessionId, workingDirectory: root },
      workspace as never,
      { messagesLoaded: true },
    )
    ;(manager as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)

    const handlers = new Map<string, HandlerFn>()
    registerFilesHandlers(
      { handle(channel, handler) { handlers.set(channel, handler) } } as RpcServer,
      {
        sessionManager: {
          getSession: async (id: string) => (id === sessionId ? { id: sessionId, workspaceId: workspace.id } : null),
          officePreview: (op: Parameters<SessionManager['officePreview']>[0], ownerId?: string) =>
            manager.officePreview(op, ownerId),
        },
      } as unknown as HandlerDeps,
    )
    officePreviewHandler = handlers.get(RPC_CHANNELS.artifacts.OFFICE_PREVIEW)!
    ctx = { clientId: 'qa-client', workspaceId: workspace.id } as RequestContext
  })

  afterAll(async () => {
    workspaceLookup.mockRestore()
    setOfficeKitService(null)
    await officeKit.dispose()
    rmSync(root, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
    rmSync(cacheDir, { recursive: true, force: true })
  })

  test('renders real PPTX, DOCX (with missingFonts detection), and XLSX, then hits unchanged cache on matching knownSha256', async () => {
    const pptxPath = join(root, 'deck.pptx')
    const docxPath = join(root, 'report.docx')
    const xlsxPath = join(root, 'model.xlsx')
    writeMinimalPptx(pptxPath)
    writeMissingFontDocx(docxPath, 'SelectionMissingFontQA')
    writeMinimalXlsx(xlsxPath)

    // 1. PPTX first render + knownSha256 unchanged fast-path
    const pptxFirst = (await officePreviewHandler(ctx, {
      type: 'render',
      sessionId,
      path: pptxPath,
    })) as OfficePreviewResult
    expect(pptxFirst.kind).toBe('pdf')
    expect(pptxFirst.renderer).toBe('native')
    expect(pptxFirst.pageCount).toBeGreaterThan(0)
    expect(pptxFirst.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(Buffer.from(pptxFirst.pdfBase64!, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(Array.isArray(pptxFirst.missingFonts)).toBe(true)

    const pptxSecond = (await officePreviewHandler(ctx, {
      type: 'render',
      sessionId,
      path: pptxPath,
      knownSha256: pptxFirst.sha256,
    })) as OfficePreviewResult
    expect(pptxSecond.unchanged).toBe(true)
    expect(pptxSecond.sha256).toBe(pptxFirst.sha256)
    expect(pptxSecond.pdfBase64).toBeUndefined()
    expect(pptxSecond.renderer).toBe('native')

    // 2. DOCX with deliberately missing font
    const docxFirst = (await officePreviewHandler(ctx, {
      type: 'render',
      sessionId,
      path: docxPath,
    })) as OfficePreviewResult
    expect(docxFirst.kind).toBe('pdf')
    expect(docxFirst.renderer).toBe('native')
    expect(docxFirst.pageCount).toBeGreaterThan(0)
    expect(Buffer.from(docxFirst.pdfBase64!, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(docxFirst.missingFonts).toContain('SelectionMissingFontQA')

    // 3. XLSX render
    const xlsxFirst = (await officePreviewHandler(ctx, {
      type: 'render',
      sessionId,
      path: xlsxPath,
    })) as OfficePreviewResult
    expect(xlsxFirst.kind).toBe('pdf')
    expect(xlsxFirst.renderer).toBe('native')
    expect(xlsxFirst.pageCount).toBeGreaterThan(0)
    expect(Buffer.from(xlsxFirst.pdfBase64!, 'base64').subarray(0, 5).toString('ascii')).toBe('%PDF-')
  }, 30_000)

  test('allows read-only preview of user-accessible Office files outside workspace root while rejecting unauthorized paths, sensitive files, and cross-workspace sessions', async () => {
    const outsidePptx = join(outsideDir, 'desktop-output.pptx')
    writeMinimalPptx(outsidePptx)

    // User-accessible file outside workspace root (e.g. Desktop / tmpdir) is allowed for read-only preview
    const outsideResult = (await officePreviewHandler(ctx, {
      type: 'render',
      sessionId,
      path: outsidePptx,
    })) as OfficePreviewResult
    expect(outsideResult.kind).toBe('pdf')
    expect(outsideResult.pageCount).toBeGreaterThan(0)

    // System path outside all allowed directories (home, tmp, workspace) is rejected
    const systemPath = process.platform === 'win32'
      ? 'C:\\Windows\\System32\\secret.pptx'
      : '/etc/secret.pptx'
    await expect(
      officePreviewHandler(ctx, {
        type: 'render',
        sessionId,
        path: systemPath,
      }),
    ).rejects.toThrow()

    // Sensitive file pattern inside allowed directory is rejected
    const sensitiveDocx = join(root, 'secrets.docx')
    writeMissingFontDocx(sensitiveDocx, 'Arial')
    await expect(
      officePreviewHandler(ctx, {
        type: 'render',
        sessionId,
        path: sensitiveDocx,
      }),
    ).rejects.toThrow(/sensitive files/i)

    // Non-existent path traversal is rejected cleanly
    const traversalPath = join(root, '..', '..', 'outside-secret.pptx')
    await expect(
      officePreviewHandler(ctx, {
        type: 'render',
        sessionId,
        path: traversalPath,
      }),
    ).rejects.toThrow()

    // Unsupported file type is rejected
    await expect(
      officePreviewHandler(ctx, {
        type: 'render',
        sessionId,
        path: join(root, 'notes.txt'),
      }),
    ).rejects.toThrow()

    // Cross-workspace session mismatch
    await expect(
      officePreviewHandler(
        { clientId: 'qa-client', workspaceId: 'other-workspace' } as RequestContext,
        { type: 'render', sessionId, path: join(root, 'deck.pptx') },
      ),
    ).rejects.toThrow('does not belong')
  })
})
