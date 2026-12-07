import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import {
  createOfficeKitService,
  getOfficeKitService,
  isBunRuntime,
  OfficeKitError,
  resolveEnginePackage,
  resolvePlatformEnginePackageName,
  setOfficeKitService,
  validateOoxmlHealth,
  type LibreOfficeAdapter,
  type OfficeKitService,
} from './index.ts'

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function hasPngMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false
  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false
  }
  return true
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 16)).toString('latin1').startsWith('%PDF-')
}

function buildZip(files: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) {
    input[name] = strToU8(content)
  }
  return zipSync(input)
}

function createSamplePptxBytes(): Uint8Array {
  return buildZip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>
  <p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
    'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    'ppt/theme/theme1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
      <a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2>
      <a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4>
      <a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6>
      <a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`,
    'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="1143000"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p><a:r><a:rPr lang="en-US" sz="3200" b="1"/><a:t>Selection OfficeKit PPTX Smoke Test</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
  })
}

function createSampleDocxBytes(missingFontName: string): Uint8Array {
  return buildZip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="${missingFontName}" w:hAnsi="${missingFontName}" w:eastAsia="${missingFontName}"/></w:rPr>
  </w:style>
</w:styles>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:rPr><w:rFonts w:ascii="${missingFontName}" w:hAnsi="${missingFontName}" w:eastAsia="${missingFontName}"/></w:rPr>
        <w:t>Selection OfficeKit DOCX Smoke Test — 端到端测试文档</w:t>
      </w:r>
    </w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`,
  })
}

function createSampleXlsxBytes(): Uint8Array {
  return buildZip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Data" sheetId="1" r:id="rId1"/>
    <sheet name="Summary" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Arial"/></font></fonts>
  <fills count="1"><fill><patternFill patternType="none"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><v>12</v></c>
      <c r="B1"><v>30</v></c>
      <c r="C1"><f>SUM(A1:B1)</f></c>
    </row>
  </sheetData>
</worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><f>Data!C1*10</f></c>
      <c r="B1"><f>1/0</f></c>
    </row>
  </sheetData>
</worksheet>`,
  })
}

async function createTwoPagePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.addPage()
  doc.addPage()
  // Both page dictionaries are compressed. A PDF comment mentioning /Page is not a page.
  return Buffer.concat([await doc.save({ useObjectStreams: true }), strToU8('\n% /Type /Page\n')])
}

const workRoot = mkdtempSync(join(tmpdir(), 'office-kit-suite-'))
const cacheRoot = join(workRoot, 'cache')
let sharedRealService: OfficeKitService | null = null

afterAll(async () => {
  setOfficeKitService(null)
  if (sharedRealService) {
    await sharedRealService.dispose()
    sharedRealService = null
  }
  rmSync(workRoot, { recursive: true, force: true })
})

describe('engine-resolver', () => {
  it('resolves the installed platform native engine package.json in dev mode', () => {
    const pkgName = resolvePlatformEnginePackageName()
    expect(pkgName).toBeDefined()
    const resolved = resolveEnginePackage(pkgName!)
    expect(resolved.endsWith('package.json')).toBe(true)
  })

  it('prefers Electron packaged resourcesPath/app/node_modules when present', () => {
    const fakeRes = join(workRoot, 'fake-electron-resources')
    const pkgDir = join(fakeRes, 'app', 'node_modules', '@deepseek-ai', 'libreoffice-kit-custom-test')
    mkdirSync(pkgDir, { recursive: true })
    const expected = join(pkgDir, 'package.json')
    writeFileSync(expected, '{"name":"@deepseek-ai/libreoffice-kit-custom-test"}')

    const resolved = resolveEnginePackage('@deepseek-ai/libreoffice-kit-custom-test', {
      resourcesPath: fakeRes,
    })
    expect(resolved).toBe(expected)
  })

  it('throws MODULE_NOT_FOUND for an absent engine package', () => {
    let caught: unknown
    try {
      resolveEnginePackage('@deepseek-ai/libreoffice-kit-does-not-exist')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as NodeJS.ErrnoException).code).toBe('MODULE_NOT_FOUND')
  })
})

describe('OfficeKitService unit behavior (queue, abort, passthrough, singleton)', () => {
  it('supports setOfficeKitService / getOfficeKitService singleton lifecycle', () => {
    expect(getOfficeKitService()).toBeNull()
    const svc = createOfficeKitService({ disableDiskCache: true })
    setOfficeKitService(svc)
    expect(getOfficeKitService()).toBe(svc)
    setOfficeKitService(null)
    expect(getOfficeKitService()).toBeNull()
  })

  it('passes PDFs through, resolves last against compressed pages, and rejects unreadable page trees', async () => {
    const pdfPath = join(workRoot, 'passthrough.pdf')
    writeFileSync(pdfPath, await createTwoPagePdf())

    let adapterCalled = false
    const mockAdapter: LibreOfficeAdapter = {
      transport: 'node-bridge',
      async discoverRuntime() {
        return { available: true, backend: 'native', transport: 'node-bridge' }
      },
      async renderPdf() {
        adapterCalled = true
        throw new Error('Should not be called for PDF passthrough')
      },
      async renderImages(request) {
        expect(request.pages).toEqual([2])
        return { backend: 'native', rasterEngine: 'pdfium', dpi: 96, pageCount: 2, images: [], missingFonts: [] }
      },
      async convert() {
        throw new Error('unused')
      },
      async recalculate() {
        throw new Error('unused')
      },
      async dispose() {},
    }

    const svc = createOfficeKitService({ adapter: mockAdapter, disableDiskCache: true })
    const first = await svc.renderPdf({ path: pdfPath })
    expect(adapterCalled).toBe(false)
    expect(first.renderer).toBe('passthrough')
    expect(first.pageCount).toBe(2)
    expect(hasPdfMagic(first.pdf)).toBe(true)

    const second = await svc.renderPdf({ path: pdfPath, knownSha256: first.sha256 })
    expect(second.unchanged).toBe(true)
    expect(second.cached).toBe(true)
    expect(second.pdf.byteLength).toBe(0)
    await svc.renderImages({ path: pdfPath, pages: 'last' })
    await svc.renderImages({ path: pdfPath, pages: '2-last' })
    writeFileSync(pdfPath, '%PDF-1.7\nnot a page tree')
    await expect(svc.renderPdf({ path: pdfPath })).rejects.toMatchObject({ code: 'invalid-document' })
    await svc.dispose()
  })

  it('enforces maxConcurrency and cancels queued requests immediately on AbortSignal', async () => {
    const doc1 = join(workRoot, 'q1.docx')
    const doc2 = join(workRoot, 'q2.docx')
    const doc3 = join(workRoot, 'q3.docx')
    writeFileSync(doc1, createSampleDocxBytes('Arial'))
    writeFileSync(doc2, createSampleDocxBytes('Calibri'))
    writeFileSync(doc3, createSampleDocxBytes('Times'))

    let active = 0
    let maxObserved = 0
    let bothOccupied = false
    const resolvers: Array<() => void> = []
    let signalBothStarted!: () => void
    const bothStarted = new Promise<void>(resolve => {
      signalBothStarted = resolve
    })

    const mockAdapter: LibreOfficeAdapter = {
      transport: 'node-bridge',
      async discoverRuntime() {
        return { available: true, backend: 'native', transport: 'node-bridge' }
      },
      async renderPdf(req) {
        active += 1
        maxObserved = Math.max(maxObserved, active)
        if (active === 2) {
          bothOccupied = true
          signalBothStarted()
        }
        await new Promise<void>(resolveWait => resolvers.push(resolveWait))
        active -= 1
        writeFileSync(req.outputPath, await createTwoPagePdf())
        return { backend: 'native', missingFonts: [], pageCount: 2 }
      },
      async renderImages() {
        throw new Error('unused')
      },
      async convert() {
        throw new Error('unused')
      },
      async recalculate() {
        throw new Error('unused')
      },
      async dispose() {},
    }

    const svc = createOfficeKitService({
      adapter: mockAdapter,
      maxConcurrency: 2,
      disableDiskCache: true,
    })

    const p1 = svc.renderPdf({ path: doc1 })
    const p2 = svc.renderPdf({ path: doc2 })
    // Wait deterministically for p1 and p2 to occupy both slots (avoid fixed-timer flakes under CI load)
    await Promise.race([
      bothStarted,
      p1.then(() => {
        if (!bothOccupied) {
          throw new Error('p1 settled before both concurrency slots were occupied')
        }
      }),
      p2.then(() => {
        if (!bothOccupied) {
          throw new Error('p2 settled before both concurrency slots were occupied')
        }
      }),
    ])
    expect(maxObserved).toBe(2)

    const ac = new AbortController()
    const p3 = svc.renderPdf({ path: doc3, signal: ac.signal })
    ac.abort()

    let p3Err: unknown
    try {
      await p3
    } catch (error) {
      p3Err = error
    }
    expect(p3Err).toBeInstanceOf(OfficeKitError)
    expect((p3Err as OfficeKitError).code).toBe('cancelled')

    // Release active tasks
    for (const r of resolvers) r()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.pageCount).toBe(2)
    expect(r2.pageCount).toBe(2)
    await svc.dispose()
  })
})

describe('OfficeKitService real E2E via NodeBridgeLibreOfficeAdapter (bun test)', () => {
  const pptxPath = join(workRoot, 'smoke.pptx')
  const docxPath = join(workRoot, 'smoke.docx')
  const xlsxPath = join(workRoot, 'smoke.xlsx')
  const missingFontName = 'SelectionNonExistentFontXYZ'

  writeFileSync(pptxPath, createSamplePptxBytes())
  writeFileSync(docxPath, createSampleDocxBytes(missingFontName))
  writeFileSync(xlsxPath, createSampleXlsxBytes())

  sharedRealService = createOfficeKitService({
    cacheDir: cacheRoot,
    maxConcurrency: 2,
  })

  it('auto-selects node-bridge under Bun and discovers native 0.2.4 engine', async () => {
    expect(isBunRuntime()).toBe(true)
    const runtime = await sharedRealService!.discoverRuntime()
    expect(runtime.available).toBe(true)
    expect(runtime.transport).toBe('node-bridge')
    expect(runtime.backend).toBe('native')
    expect(runtime.version).toBe('0.2.4')
  }, 30_000)

  it('renders PPTX to PDF (with SHA-256 disk cache hit) and PNG, and converts PPTX -> PDF', async () => {
    const pdf1 = await sharedRealService!.renderPdf({ path: pptxPath })
    expect(pdf1.cached).toBe(false)
    expect(pdf1.renderer).toBe('native')
    expect(pdf1.pageCount).toBe(1)
    expect(hasPdfMagic(pdf1.pdf)).toBe(true)

    // Second renderPdf call hits disk LRU cache
    const pdf2 = await sharedRealService!.renderPdf({ path: pptxPath })
    expect(pdf2.cached).toBe(true)
    expect(pdf2.sha256).toBe(pdf1.sha256)
    expect(hasPdfMagic(pdf2.pdf)).toBe(true)

    // knownSha256 fast-path
    const pdf3 = await sharedRealService!.renderPdf({ path: pptxPath, knownSha256: pdf1.sha256 })
    expect(pdf3.unchanged).toBe(true)
    expect(pdf3.cached).toBe(true)

    // PNG render + cache hit
    const imgs1 = await sharedRealService!.renderImages({ path: pptxPath, dpi: 144 })
    expect(imgs1.renderer).toBe('native')
    expect(imgs1.pageCount).toBe(1)
    expect(imgs1.images).toHaveLength(1)
    expect(hasPngMagic(imgs1.images[0]!.png)).toBe(true)
    expect(imgs1.images[0]!.width).toBeGreaterThan(0)
    expect(imgs1.images[0]!.height).toBeGreaterThan(0)

    const imgs2 = await sharedRealService!.renderImages({ path: pptxPath, dpi: 144 })
    expect(imgs2.images).toHaveLength(1)
    expect(imgs2.images[0]!.bytes).toBe(imgs1.images[0]!.bytes)

    // Convert PPTX -> PDF on disk (plus overwrite guard)
    const outPdf = join(workRoot, 'converted-deck.pdf')
    const conv = await sharedRealService!.convert({ inputPath: pptxPath, outputPath: outPdf })
    expect(conv.renderer).toBe('native')
    expect(conv.pageCount).toBe(1)
    expect(conv.bytes).toBeGreaterThan(100)
    expect(hasPdfMagic(readFileSync(outPdf))).toBe(true)

    // Refuses overwrite when overwrite=false
    let overwriteErr: unknown
    try {
      await sharedRealService!.convert({ inputPath: pptxPath, outputPath: outPdf })
    } catch (error) {
      overwriteErr = error
    }
    expect(overwriteErr).toBeInstanceOf(OfficeKitError)
    expect((overwriteErr as OfficeKitError).code).toBe('invalid-request')
  }, 60_000)

  it('renders DOCX to PDF and PNG and reports missingFonts accurately', async () => {
    const pdf = await sharedRealService!.renderPdf({ path: docxPath })
    expect(hasPdfMagic(pdf.pdf)).toBe(true)
    expect(pdf.pageCount).toBeGreaterThanOrEqual(1)
    expect(pdf.missingFonts).toContain(missingFontName)

    const imgs = await sharedRealService!.renderImages({ path: docxPath, pages: '1', dpi: 96 })
    expect(imgs.images).toHaveLength(1)
    expect(hasPngMagic(imgs.images[0]!.png)).toBe(true)
    expect(imgs.missingFonts).toContain(missingFontName)

    const outTxt = join(workRoot, 'converted-doc.txt')
    const txtConv = await sharedRealService!.convert({ inputPath: docxPath, outputPath: outTxt })
    expect(txtConv.bytes).toBeGreaterThan(0)
    expect(readFileSync(outTxt, 'utf8')).toContain('Selection OfficeKit DOCX Smoke Test')
  }, 60_000)

  it('recalculates XLSX formulas with real LibreOffice Calc, renders sheet range PNG, handles output-too-large, and exports CSV', async () => {
    const beforeHealth = validateOoxmlHealth(xlsxPath, '.xlsx')
    expect(beforeHealth.xlsx?.uncachedFormulaCount).toBe(3)

    const recalc = await sharedRealService!.recalculate({ path: xlsxPath })
    expect(recalc.backend).toBe('native')
    expect(recalc.sheetNames).toEqual(['Data', 'Summary'])
    expect(recalc.formulaCount).toBe(3)
    expect(recalc.uncachedFormulaCount).toBe(0)
    expect(recalc.formulaErrors?.some(e => e.sheet === 'Summary' && e.cell === 'B1' && e.error === '#DIV/0!')).toBe(true)

    const ods = await sharedRealService!.recalculate({ path: xlsxPath, outputPath: join(workRoot, 'formulas.ods') })
    expect(ods.sheetNames).toBeNull()
    expect(ods.formulaCount).toBeNull()
    expect(ods.uncachedFormulaCount).toBeNull()
    expect(ods.formulaErrors).toBeNull()

    // Verify exact evaluated cached values written into OOXML by LibreOffice Calc
    const recalcParts = unzipSync(readFileSync(xlsxPath))
    const sheet1Xml = strFromU8(recalcParts['xl/worksheets/sheet1.xml']!)
    const sheet2Xml = strFromU8(recalcParts['xl/worksheets/sheet2.xml']!)
    expect(sheet1Xml).toContain('<v>42</v>')
    expect(sheet2Xml).toContain('<v>420</v>')

    // Render specific sheet + A1 range to PNG
    const sheetImg = await sharedRealService!.renderImages({
      path: xlsxPath,
      sheet: 'Data',
      range: 'A1:C2',
      dpi: 96,
    })
    expect(sheetImg.sheets).toEqual(['Data', 'Summary'])
    expect(sheetImg.images.length).toBeGreaterThanOrEqual(1)
    expect(sheetImg.images[0]!.sheet).toBe('Data')
    expect(hasPngMagic(sheetImg.images[0]!.png)).toBe(true)

    // Verify engine `output-too-large` mapping when 2-sheet workbook exceeds maxImages: 1
    let tooLargeErr: unknown
    try {
      await sharedRealService!.renderImages({ path: xlsxPath, maxImages: 1 })
    } catch (error) {
      tooLargeErr = error
    }
    expect(tooLargeErr).toBeInstanceOf(OfficeKitError)
    expect((tooLargeErr as OfficeKitError).code).toBe('output-too-large')
    expect((tooLargeErr as OfficeKitError).message).toContain('sheet')
    expect((tooLargeErr as OfficeKitError).message).toContain('range')

    // Multi-sheet CSV without sheet throws actionable error listing sheet names
    let csvNoSheetErr: unknown
    try {
      await sharedRealService!.convert({ inputPath: xlsxPath, outputPath: join(workRoot, 'no-sheet.csv') })
    } catch (error) {
      csvNoSheetErr = error
    }
    expect(csvNoSheetErr).toBeInstanceOf(OfficeKitError)
    expect((csvNoSheetErr as OfficeKitError).message).toContain('Data')
    expect((csvNoSheetErr as OfficeKitError).message).toContain('Summary')

    // CSV export with explicit sheet succeeds with recalculated value 42
    const outCsv = join(workRoot, 'data-sheet.csv')
    const csvConv = await sharedRealService!.convert({
      inputPath: xlsxPath,
      outputPath: outCsv,
      sheet: 'Data',
    })
    expect(csvConv.bytes).toBeGreaterThan(0)
    expect(readFileSync(outCsv, 'utf8')).toContain('42')
  }, 60_000)

  it('disposes cleanly without hanging', async () => {
    const disposable = createOfficeKitService({ disableDiskCache: true })
    const info = await disposable.discoverRuntime()
    expect(info.available).toBe(true)
    await disposable.dispose()
    // Subsequent calls reject with unavailable
    let postDisposeErr: unknown
    try {
      await disposable.renderPdf({ path: pptxPath })
    } catch (error) {
      postDisposeErr = error
    }
    expect(postDisposeErr).toBeInstanceOf(OfficeKitError)
    expect((postDisposeErr as OfficeKitError).code).toBe('unavailable')
  }, 30_000)
})
