import { describe, it, expect } from 'bun:test'
import { strToU8, zipSync } from 'fflate'
import { validateOoxmlHealth } from './ooxml-health.ts'

function buildZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {}
  for (const [name, content] of Object.entries(files)) {
    input[name] = typeof content === 'string' ? strToU8(content) : content
  }
  return zipSync(input)
}

const MINIMAL_THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">
  <a:themeElements/>
</a:theme>`

function buildValidPptx(overrides: Record<string, string | null> = {}): Uint8Array {
  const base: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="notesMasters/notesMaster1.xml"/>
</Relationships>`,
    'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
    'ppt/notesMasters/notesMaster1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notesMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
    'ppt/notesMasters/_rels/notesMaster1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme2.xml"/>
</Relationships>`,
    'ppt/theme/theme1.xml': MINIMAL_THEME,
    'ppt/theme/theme2.xml': MINIMAL_THEME,
    'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr></p:sp>
      <p:sp><p:nvSpPr><p:cNvPr id="3" name="Body 2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr></p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
  }

  for (const [key, val] of Object.entries(overrides)) {
    if (val === null) delete base[key]
    else base[key] = val
  }
  return buildZip(base)
}

function buildValidDocx(overrides: Record<string, string | null> = {}): Uint8Array {
  const base: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
</Relationships>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:pPr><w:outlineLvl w:val="1"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:pPr><w:outlineLvl w:val="2"/></w:pPr>
  </w:style>
</w:styles>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="SimSun"/></w:rPr>
        <w:t>中文测试段落</w:t>
      </w:r>
    </w:p>
  </w:body>
</w:document>`,
  }

  for (const [key, val] of Object.entries(overrides)) {
    if (val === null) delete base[key]
    else base[key] = val
  }
  return buildZip(base)
}

function buildValidXlsx(overrides: Record<string, string | null> = {}): Uint8Array {
  const base: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="总览" sheetId="1" r:id="rId1"/>
    <sheet name="明细" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><v>10</v></c>
      <c r="B1"><v>20</v></c>
      <c r="C1"><f>A1+B1</f><v>30</v></c>
    </row>
  </sheetData>
</worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><f>'总览'!C1*2</f><v>60</v></c>
    </row>
  </sheetData>
</worksheet>`,
  }

  for (const [key, val] of Object.entries(overrides)) {
    if (val === null) delete base[key]
    else base[key] = val
  }
  return buildZip(base)
}

describe('validateOoxmlHealth', () => {
  describe('OPC archive & relationship integrity', () => {
    it('fails with error on corrupt/non-ZIP bytes', () => {
      const report = validateOoxmlHealth(strToU8('not a zip file'), '.pptx')
      expect(report.ok).toBe(false)
      expect(report.errorCount).toBeGreaterThan(0)
      expect(report.issues.some(i => i.code === 'opc_invalid_archive')).toBe(true)
    })

    it('rejects broken internal relationships while allowing TargetMode="External"', () => {
      const broken = buildValidDocx({
        'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/missing.png"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>
</Relationships>`,
      })
      const report = validateOoxmlHealth(broken, '.docx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'opc_broken_relationship' && i.message.includes('word/media/missing.png'))).toBe(true)
      expect(report.issues.some(i => i.message.includes('example.com'))).toBe(false)
    })

    it('fails when [Content_Types].xml is missing', () => {
      const missingCt = buildValidPptx({ '[Content_Types].xml': null })
      const report = validateOoxmlHealth(missingCt, '.pptx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'opc_missing_content_types')).toBe(true)
    })
  })

  describe('PowerPoint (.pptx)', () => {
    it('passes cleanly on a well-formed PPTX with independent notesMaster theme and unique cNvPr ids', () => {
      const report = validateOoxmlHealth(buildValidPptx(), '.pptx')
      expect(report.format).toBe('pptx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(0)
      expect(report.durationMs).toBeLessThan(50)
    })

    it('detects slideMaster and notesMaster sharing ppt/theme/theme1.xml (PowerPoint 0x80070570)', () => {
      const sharedThemePptx = buildValidPptx({
        'ppt/notesMasters/_rels/notesMaster1.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`,
      })
      const report = validateOoxmlHealth(sharedThemePptx, '.pptx')
      expect(report.ok).toBe(false)
      expect(report.errorCount).toBe(1)
      const issue = report.issues.find(i => i.code === 'pptx_shared_notes_master_theme')
      expect(issue).toBeDefined()
      expect(issue?.severity).toBe('error')
      expect(issue?.message).toContain('0x80070570')
      expect(issue?.location).toBe('ppt/theme/theme1.xml')
    })

    it('detects duplicate and non-positive p:cNvPr[@id] on a slide', () => {
      const dupIdPptx = buildValidPptx({
        'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape A"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr></p:sp>
      <p:sp><p:nvSpPr><p:cNvPr id="2" name="Shape B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr></p:sp>
      <p:sp><p:nvSpPr><p:cNvPr id="0" name="Bad Zero"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr></p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
      })
      const report = validateOoxmlHealth(dupIdPptx, '.pptx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'pptx_duplicate_cnvpr_id' && i.part === 'ppt/slides/slide1.xml')).toBe(true)
      expect(report.issues.some(i => i.code === 'pptx_invalid_cnvpr_id' && i.part === 'ppt/slides/slide1.xml')).toBe(true)
    })

    it('detects pptx-sppr-element-order (error) and pptx-gradfill-stop-pos (advisory warning) on raw lxml xfrm->prstGeom->ln->effectLst->gradFill(0/550/1000)', () => {
      const brokenGradPptx = buildValidPptx({
        'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Hero Banner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm>
          <a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>
          <a:ln><a:noFill/></a:ln>
          <a:effectLst/>
          <a:gradFill>
            <a:gsLst>
              <a:gs pos="0"><a:srgbClr val="002F63"/></a:gs>
              <a:gs pos="550"><a:srgbClr val="064E8C"/></a:gs>
              <a:gs pos="1000"><a:srgbClr val="0A6BB4"/></a:gs>
            </a:gsLst>
            <a:lin ang="2700000" scaled="1"/>
          </a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
      })
      const report = validateOoxmlHealth(brokenGradPptx, '.pptx')
      expect(report.ok).toBe(false)
      expect(report.errorCount).toBe(1)
      expect(report.warningCount).toBe(1)
      expect(report.durationMs).toBeLessThan(50)

      const orderIssue = report.issues.find(i => i.code === 'pptx-sppr-element-order')
      expect(orderIssue).toBeDefined()
      expect(orderIssue?.severity).toBe('error')
      expect(orderIssue?.part).toBe('ppt/slides/slide1.xml')
      expect(orderIssue?.message).toContain('Slide 1')
      expect(orderIssue?.message).toContain('xfrm -> prstGeom -> ln -> effectLst -> gradFill')
      expect(orderIssue?.message).toContain('shape.fill.gradient()')
      expect(orderIssue?.message).toContain('fillRef')

      const posIssue = report.issues.find(i => i.code === 'pptx-gradfill-stop-pos')
      expect(posIssue).toBeDefined()
      expect(posIssue?.severity).toBe('warning')
      expect(posIssue?.part).toBe('ppt/slides/slide1.xml')
      expect(posIssue?.message).toContain('Slide 1')
      expect(posIssue?.message).toContain('0..100000')
      expect(posIssue?.message).toContain('stop.position')
    })

    it('keeps ok=true with an advisory warning on a valid short-span gradient (pos=0, 1000)', () => {
      const shortSpanPptx = buildValidPptx({
        'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Edge Highlight"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
          <a:gradFill>
            <a:gsLst>
              <a:gs pos="0"><a:srgbClr val="FFFFFF"/></a:gs>
              <a:gs pos="1000"><a:srgbClr val="002F63"/></a:gs>
            </a:gsLst>
            <a:lin ang="0" scaled="1"/>
          </a:gradFill>
          <a:ln><a:noFill/></a:ln>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
      })
      const report = validateOoxmlHealth(shortSpanPptx, '.pptx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(1)
      expect(report.issues[0]?.code).toBe('pptx-gradfill-stop-pos')
      expect(report.issues[0]?.severity).toBe('warning')
      expect(report.issues[0]?.message).toContain('0..100000')
    })

    it('passes cleanly on valid python-pptx native fill.gradient() (xfrm->prstGeom->gradFill(0/100000)->ln->effectLst)', () => {
      const validGradPptx = buildValidPptx({
        'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Native Gradient"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm>
          <a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>
          <a:gradFill>
            <a:gsLst>
              <a:gs pos="0"><a:srgbClr val="002F63"/></a:gs>
              <a:gs pos="100000"><a:srgbClr val="0A6BB4"/></a:gs>
            </a:gsLst>
            <a:lin ang="2700000" scaled="1"/>
          </a:gradFill>
          <a:ln><a:noFill/></a:ln>
          <a:effectLst/>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
      })
      const report = validateOoxmlHealth(validGradPptx, '.pptx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(0)
      expect(report.durationMs).toBeLessThan(50)
    })

    it('detects non-integer, negative, and >100000 gradFill stop pos values and a:spPr order violations', () => {
      const invalidRangePptx = buildValidPptx({
        'ppt/slides/slide1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Range Bad"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <a:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>
          <a:ln><a:noFill/></a:ln>
          <a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>
        </a:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Stop Out Of Range"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:gradFill>
            <a:gsLst>
              <a:gs pos="-100"><a:srgbClr val="000000"/></a:gs>
              <a:gs pos="120000"><a:srgbClr val="FFFFFF"/></a:gs>
            </a:gsLst>
          </a:gradFill>
        </p:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="4" name="Stop Float"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:gradFill>
            <a:gsLst>
              <a:gs pos="0.5"><a:srgbClr val="000000"/></a:gs>
              <a:gs pos="100000"><a:srgbClr val="FFFFFF"/></a:gs>
            </a:gsLst>
          </a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
      })
      const report = validateOoxmlHealth(invalidRangePptx, '.pptx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'pptx-sppr-element-order' && i.message.includes('solidFill after ln'))).toBe(true)
      const gradIssue = report.issues.find(i => i.code === 'pptx-gradfill-stop-pos')
      expect(gradIssue).toBeDefined()
      expect(gradIssue?.severity).toBe('error')
      expect(gradIssue?.message).toContain('2 <a:gradFill>')
      expect(gradIssue?.message).toContain('non-integer or out-of-range')
    })

    it('does not scan slideMaster or slideLayout so third-party templates never trigger false positives', () => {
      const weirdMasterPptx = buildValidPptx({
        'ppt/slideMasters/slideMaster1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:spPr>
          <a:ln><a:noFill/></a:ln>
          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldMaster>`,
        'ppt/slideLayouts/slideLayout1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:spPr>
          <a:effectLst/>
          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="500"/></a:gsLst></a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sldLayout>`,
      })
      const report = validateOoxmlHealth(weirdMasterPptx, '.pptx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(0)
    })

    it('aggregates multi-slide spPr and gradFill violations and caps output with remaining slide summary', () => {
      const badSlideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Card 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>
          <a:ln><a:noFill/></a:ln>
          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>
        </p:spPr>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Card 2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>
          <a:ln><a:noFill/></a:ln>
          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`
      const overrides: Record<string, string> = {}
      const sldIds: string[] = []
      const rels: string[] = [
        '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
        '<Relationship Id="rId11" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="notesMasters/notesMaster1.xml"/>',
      ]
      for (let i = 1; i <= 7; i += 1) {
        overrides[`ppt/slides/slide${i}.xml`] = badSlideXml
        sldIds.push(`<p:sldId id="${255 + i}" r:id="rId${i}"/>`)
        rels.push(`<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`)
      }
      overrides['ppt/presentation.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>${sldIds.join('')}</p:sldIdLst>
</p:presentation>`
      overrides['ppt/_rels/presentation.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`

      const report = validateOoxmlHealth(buildValidPptx(overrides), '.pptx')
      expect(report.ok).toBe(false)
      const orderIssues = report.issues.filter(i => i.code === 'pptx-sppr-element-order')
      const posIssues = report.issues.filter(i => i.code === 'pptx-gradfill-stop-pos')
      // 5 per-slide issues + 1 summary issue covering slides 6 and 7
      expect(orderIssues).toHaveLength(6)
      expect(posIssues).toHaveLength(6)
      expect(orderIssues.every(i => i.severity === 'error')).toBe(true)
      expect(posIssues.every(i => i.severity === 'warning')).toBe(true)
      expect(orderIssues[5]?.message).toContain('slides 6, 7')
      expect(orderIssues[5]?.message).toContain('4 shape(s) total')
      expect(posIssues[5]?.message).toContain('slides 6, 7')
      expect(posIssues[5]?.message).toContain('4 gradient(s) total')

      // When only valid short-span gradients (pos=0..1000) appear across >5 slides, overflow stays advisory (ok=true)
      const shortSpanSlideXml = badSlideXml.replaceAll(
        '<a:ln><a:noFill/></a:ln>\n          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>',
        '<a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>\n          <a:ln><a:noFill/></a:ln>',
      )
      const shortSpanOverrides: Record<string, string> = { ...overrides }
      for (let i = 1; i <= 7; i += 1) {
        shortSpanOverrides[`ppt/slides/slide${i}.xml`] = shortSpanSlideXml
      }
      const shortReport = validateOoxmlHealth(buildValidPptx(shortSpanOverrides), '.pptx')
      expect(shortReport.ok).toBe(true)
      expect(shortReport.errorCount).toBe(0)
      expect(shortReport.warningCount).toBe(6)
      expect(shortReport.issues.every(i => i.severity === 'warning' && i.code === 'pptx-gradfill-stop-pos')).toBe(true)
      expect(shortReport.issues[5]?.message).toContain('slides 6, 7')
    })

    it('reports p:sldIdLst presentation slide order rather than internal filename suffix on reordered decks', () => {
      const cleanSlide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr></p:spTree></p:cSld>
</p:sld>`
      const badSlide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Moved Slide Card"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm>
          <a:ln><a:noFill/></a:ln>
          <a:gradFill><a:gsLst><a:gs pos="0"/><a:gs pos="1000"/></a:gsLst></a:gradFill>
        </p:spPr>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`
      const reorderedPptx = buildValidPptx({
        'ppt/presentation.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId5"/>
  </p:sldIdLst>
</p:presentation>`,
        'ppt/_rels/presentation.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide5.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="notesMasters/notesMaster1.xml"/>
</Relationships>`,
        'ppt/slides/slide1.xml': cleanSlide,
        'ppt/slides/slide5.xml': badSlide,
        'ppt/slides/slide99.xml': badSlide,
      })

      const report = validateOoxmlHealth(reorderedPptx, '.pptx')
      expect(report.ok).toBe(false)
      const orderIssues = report.issues.filter(i => i.code === 'pptx-sppr-element-order')
      expect(orderIssues).toHaveLength(2)
      // slide5.xml is 2nd in p:sldIdLst -> must report Slide 2, NOT Slide 5
      expect(orderIssues[0]?.part).toBe('ppt/slides/slide5.xml')
      expect(orderIssues[0]?.location).toBe('slide 2')
      expect(orderIssues[0]?.message).toContain('Slide 2')
      expect(orderIssues[0]?.message).not.toContain('Slide 5')
      // unreferenced slide99.xml -> must identify by part path rather than invented slide number
      expect(orderIssues[1]?.part).toBe('ppt/slides/slide99.xml')
      expect(orderIssues[1]?.location).toBe('ppt/slides/slide99.xml')
      expect(orderIssues[1]?.message).toContain('Unreferenced slide part ppt/slides/slide99.xml')
    })
  })

  describe('Word (.docx)', () => {
    it('passes cleanly on a valid DOCX with CJK w:eastAsia and Heading outlineLvl', () => {
      const report = validateOoxmlHealth(buildValidDocx(), '.docx')
      expect(report.format).toBe('docx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(0)
    })

    it('reports warning when CJK text run specifies w:rFonts without w:eastAsia', () => {
      const missingEastAsia = buildValidDocx({
        'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/></w:rPr>
        <w:t>国网变电设备运维报告</w:t>
      </w:r>
    </w:p>
  </w:body>
</w:document>`,
      })
      const report = validateOoxmlHealth(missingEastAsia, '.docx')
      expect(report.ok).toBe(true) // warnings alone keep ok=true
      expect(report.warningCount).toBe(1)
      expect(report.issues[0]?.code).toBe('docx_missing_east_asia_font')
      expect(report.issues[0]?.severity).toBe('warning')
    })

    it('reports warning when TOC field is present and Heading1/2/3 lack w:outlineLvl', () => {
      const brokenToc = buildValidDocx({
        'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/></w:style>
</w:styles>`,
        'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r></w:p>
  </w:body>
</w:document>`,
      })
      const report = validateOoxmlHealth(brokenToc, '.docx')
      expect(report.ok).toBe(true)
      const issue = report.issues.find(i => i.code === 'docx_toc_missing_outline_lvl')
      expect(issue).toBeDefined()
      expect(issue?.severity).toBe('warning')
      expect(issue?.message).toContain('Heading1')
      expect(issue?.message).toContain('Heading3')
      expect(issue?.message).not.toContain('Heading2')
    })

    it('reports error when word/styles.xml is missing', () => {
      const noStyles = buildValidDocx({
        'word/styles.xml': null,
        'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
      })
      const report = validateOoxmlHealth(noStyles, '.docx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'docx_missing_styles')).toBe(true)
    })
  })

  describe('Excel (.xlsx)', () => {
    it('passes cleanly on a valid multi-sheet XLSX with cached formulas and no errors', () => {
      const report = validateOoxmlHealth(buildValidXlsx(), '.xlsx')
      expect(report.format).toBe('xlsx')
      expect(report.ok).toBe(true)
      expect(report.errorCount).toBe(0)
      expect(report.warningCount).toBe(0)
      expect(report.xlsx).toEqual({
        sheetNames: ['总览', '明细'],
        formulaCount: 2,
        uncachedFormulaCount: 0,
        formulaErrors: [],
      })
    })

    it('reports #DIV/0!, #REF!, and uncached formulas as warnings with exact metrics', () => {
      const faultyXlsx = buildValidXlsx({
        'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1"><v>10</v></c>
      <c r="B1"><v>0</v></c>
      <c r="C1" t="e"><f>A1/B1</f><v>#DIV/0!</v></c>
      <c r="D1"><f>SUM(A1:B1)</f></c>
    </row>
    <row r="2">
      <c r="A2" t="e"><f>#REF!+1</f><v>#REF!</v></c>
    </row>
  </sheetData>
</worksheet>`,
      })
      const report = validateOoxmlHealth(faultyXlsx, '.xlsx')
      expect(report.ok).toBe(true) // formula errors / uncached formulas are warnings
      expect(report.errorCount).toBe(0)
      expect(report.xlsx?.sheetNames).toEqual(['总览', '明细'])
      expect(report.xlsx?.formulaCount).toBe(4) // 3 on sheet1 + 1 on sheet2
      expect(report.xlsx?.uncachedFormulaCount).toBe(1)
      expect(report.xlsx?.formulaErrors).toEqual([
        { sheet: '总览', cell: 'C1', error: '#DIV/0!', formula: 'A1/B1' },
        { sheet: '总览', cell: 'A2', error: '#REF!', formula: '#REF!+1' },
      ])
      expect(report.issues.some(i => i.code === 'xlsx_formula_error' && i.location === '总览!C1')).toBe(true)
      expect(report.issues.some(i => i.code === 'xlsx_uncached_formulas')).toBe(true)
    })

    it('reports error when worksheet part referenced by workbook.xml is missing', () => {
      const brokenSheet = buildValidXlsx({
        'xl/worksheets/sheet2.xml': null,
      })
      const report = validateOoxmlHealth(brokenSheet, '.xlsx')
      expect(report.ok).toBe(false)
      expect(report.issues.some(i => i.code === 'opc_broken_relationship')).toBe(true)
      expect(report.issues.some(i => i.code === 'xlsx_missing_sheet_part')).toBe(true)
    })
  })
})
