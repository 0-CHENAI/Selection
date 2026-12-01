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
