/**
 * Deterministic, zero-LLM OOXML structural health validator for PPTX, DOCX, and XLSX.
 *
 * Reuses `ooxml-package.ts` (safe bounded ZIP parsing) and `xml-tree.ts` (XXE-safe XML AST)
 * to catch real Microsoft Office compatibility defects in milliseconds:
 * - All 3 formats: OPC archive well-formedness, `[Content_Types].xml`, relationship closure.
 * - PPTX: `notesMaster` sharing a theme with `slideMaster` (PowerPoint 0x80070570),
 *   duplicate or non-positive `p:cNvPr[@id]` within a slide,
 *   ECMA-376 `CT_ShapeProperties` (`spPr`) direct-child XSD order (`pptx-sppr-element-order`),
 *   and `<a:gradFill>/<a:gsLst>/<a:gs pos>` 0..100000 scale/range validation (`pptx-gradfill-stop-pos`).
 * - DOCX: `word/document.xml` & `word/styles.xml` presence/parseability, embedded font rels,
 *   CJK text whose `w:rFonts` omits `w:eastAsia`, TOC field with Heading1-3 lacking `w:outlineLvl`.
 * - XLSX: workbook/styles/worksheets relationship closure, full formula scan returning
 *   `sheetNames`, `formulaCount`, `uncachedFormulaCount`, and `formulaErrors`.
 */

import { readFileSync } from 'node:fs'
import { extname, posix } from 'node:path'
import { strFromU8 } from 'fflate'
import { readOoxmlPackage, type OoxmlParts } from '../office-template/ooxml-package.ts'
import {
  childrenNamed,
  descendants,
  elementChildren,
  firstChild,
  getAttr,
  named,
  parseXml,
  type XDocument,
  type XElement,
} from '../office-template/xml-tree.ts'
import type {
  OfficeFormulaError,
  OoxmlHealthIssue,
  OoxmlHealthReport,
} from './types.ts'

const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE_DOC_RELS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const THEME_REL_TYPE = `${OFFICE_DOC_RELS_NS}/theme`

const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'

const CJK_IDEOGRAPH_RE = /[\u3400-\u4DBF\u4E00-\u9FFF]/
const POSITIVE_INT_RE = /^[1-9]\d*$/
const INT_RE = /^-?\d+$/
const SPPR_CHILD_ORDER: Readonly<Record<string, number>> = {
  xfrm: 0,
  custGeom: 1,
  prstGeom: 1,
  noFill: 2,
  solidFill: 2,
  gradFill: 2,
  blipFill: 2,
  pattFill: 2,
  grpFill: 2,
  ln: 3,
  effectLst: 4,
  effectDag: 4,
  scene3d: 5,
  sp3d: 6,
  extLst: 7,
}
const MAX_PPTX_SLIDE_ISSUES = 5
const EXCEL_ERROR_VALUES = new Set([
  '#REF!',
  '#DIV/0!',
  '#VALUE!',
  '#NAME?',
  '#N/A',
  '#NUM!',
  '#NULL!',
  '#SPILL!',
  '#CALC!',
])

const MAX_CJK_WARNINGS = 10
const MAX_FORMULA_ERROR_ISSUES = 50

export interface XlsxHealthMetrics {
  sheetNames: string[]
  formulaCount: number
  uncachedFormulaCount: number
  formulaErrors: OfficeFormulaError[]
}

export interface OoxmlHealthReportWithMetrics extends OoxmlHealthReport {
  /** Populated when `format === 'xlsx'` and workbook XML is readable. */
  xlsx?: XlsxHealthMetrics
}

interface ParsedRelationship {
  id: string
  type: string
  target: string
  targetMode?: string
  resolvedTarget?: string
}

interface ContentTypesIndex {
  defaults: Set<string>
  overrides: Set<string>
}

function normalizeFormat(ext?: string): OoxmlHealthReport['format'] {
  const clean = (ext ?? '').trim().toLowerCase().replace(/^\./, '')
  if (clean === 'pptx' || clean === 'docx' || clean === 'xlsx') {
    return clean
  }
  return 'unknown'
}

function inferFormatFromParts(parts: OoxmlParts): OoxmlHealthReport['format'] {
  if (parts['ppt/presentation.xml']) return 'pptx'
  if (parts['word/document.xml']) return 'docx'
  if (parts['xl/workbook.xml']) return 'xlsx'
  return 'unknown'
}

function resolveOpcTarget(relsPartPath: string, rawTarget: string): { path: string; escaped: boolean } {
  const withoutFragment = rawTarget.split('#')[0] ?? ''
  if (!withoutFragment) return { path: '', escaped: false }

  if (withoutFragment.startsWith('/')) {
    const normalized = posix.normalize(withoutFragment.replace(/^\/+/, ''))
    const escaped = normalized === '..' || normalized.startsWith('../')
    return { path: normalized, escaped }
  }

  // `foo/bar/_rels/baz.xml.rels` -> source dir is `foo/bar`
  // `_rels/.rels` -> source dir is ``
  const relsDir = posix.dirname(relsPartPath)
  const baseDir = relsDir === '_rels'
    ? ''
    : relsDir.endsWith('/_rels')
      ? relsDir.slice(0, -'/_rels'.length)
      : relsDir

  const joined = baseDir ? `${baseDir}/${withoutFragment}` : withoutFragment
  const normalized = posix.normalize(joined)
  const escaped = normalized === '..' || normalized.startsWith('../')
  return { path: normalized, escaped }
}

function findPartKey(parts: OoxmlParts, candidatePath: string): string | undefined {
  if (parts[candidatePath]) return candidatePath
  try {
    const decoded = decodeURIComponent(candidatePath)
    if (decoded !== candidatePath && parts[decoded]) return decoded
  } catch {
    // Ignore malformed percent-encoding
  }
  return undefined
}

function parseXmlBytes(bytes: Uint8Array): XDocument {
  return parseXml(strFromU8(bytes))
}

function parseContentTypes(
  parts: OoxmlParts,
  issues: OoxmlHealthIssue[],
): ContentTypesIndex | null {
  const raw = parts['[Content_Types].xml']
  if (!raw) {
    issues.push({
      severity: 'error',
      code: 'opc_missing_content_types',
      message: 'OOXML archive is missing [Content_Types].xml.',
      part: '[Content_Types].xml',
    })
    return null
  }

  let doc: XDocument
  try {
    doc = parseXmlBytes(raw)
  } catch (error) {
    issues.push({
      severity: 'error',
      code: 'opc_malformed_content_types',
      message: `[Content_Types].xml is not valid XML: ${error instanceof Error ? error.message : String(error)}`,
      part: '[Content_Types].xml',
    })
    return null
  }

  const defaults = new Set<string>()
  const overrides = new Set<string>()
  for (const child of elementChildren(doc.root)) {
    if (named(child, CONTENT_TYPES_NS, 'Default') || child.name === 'Default') {
      const ext = getAttr(child, null, 'Extension')?.trim().toLowerCase()
      if (ext) defaults.add(ext)
    } else if (named(child, CONTENT_TYPES_NS, 'Override') || child.name === 'Override') {
      const partName = getAttr(child, null, 'PartName')?.trim().replace(/^\/+/, '').toLowerCase()
      if (partName) overrides.add(partName)
    }
  }
  return { defaults, overrides }
}

function hasContentTypeDeclaration(index: ContentTypesIndex, partPath: string): boolean {
  const lower = partPath.replace(/^\/+/, '').toLowerCase()
  if (index.overrides.has(lower)) return true
  const ext = posix.extname(lower).replace(/^\./, '')
  if (ext && index.defaults.has(ext)) return true
  return false
}

function parseAllRelationships(
  parts: OoxmlParts,
  contentTypes: ContentTypesIndex | null,
  issues: OoxmlHealthIssue[],
): Map<string, ParsedRelationship[]> {
  const relsByPart = new Map<string, ParsedRelationship[]>()
  const relsPaths = Object.keys(parts).filter(name => name.endsWith('.rels')).sort()

  for (const relsPath of relsPaths) {
    const raw = parts[relsPath]
    if (!raw) continue

    let doc: XDocument
    try {
      doc = parseXmlBytes(raw)
    } catch (error) {
      issues.push({
        severity: 'error',
        code: 'opc_malformed_rels',
        message: `Relationship part ${relsPath} is not valid XML: ${error instanceof Error ? error.message : String(error)}`,
        part: relsPath,
      })
      continue
    }

    const parsed: ParsedRelationship[] = []
    for (const child of elementChildren(doc.root)) {
      if (!named(child, RELS_NS, 'Relationship') && child.name !== 'Relationship') continue
      const id = getAttr(child, null, 'Id') ?? ''
      const type = getAttr(child, null, 'Type') ?? ''
      const target = getAttr(child, null, 'Target') ?? ''
      const targetMode = getAttr(child, null, 'TargetMode')

      if (targetMode?.toLowerCase() === 'external') {
        parsed.push({ id, type, target, targetMode })
        continue
      }

      if (!target) {
        issues.push({
          severity: 'error',
          code: 'opc_empty_rel_target',
          message: `Relationship "${id}" in ${relsPath} has an empty Target.`,
          part: relsPath,
          location: id || undefined,
        })
        continue
      }

      // Pure fragment references (e.g. `#slide1`) do not name another ZIP part.
      if (target.startsWith('#')) {
        parsed.push({ id, type, target, targetMode })
        continue
      }

      const resolved = resolveOpcTarget(relsPath, target)
      if (resolved.escaped || !resolved.path) {
        issues.push({
          severity: 'error',
          code: 'opc_broken_relationship',
          message: `Relationship "${id}" in ${relsPath} resolves outside archive bounds: "${target}".`,
          part: relsPath,
          location: id || target,
        })
        continue
      }

      const existingKey = findPartKey(parts, resolved.path)
      if (!existingKey) {
        issues.push({
          severity: 'error',
          code: 'opc_broken_relationship',
          message: `Relationship "${id}" in ${relsPath} references missing part "${resolved.path}" (Target="${target}").`,
          part: relsPath,
          location: id || resolved.path,
        })
        continue
      }

      if (contentTypes && !hasContentTypeDeclaration(contentTypes, existingKey)) {
        issues.push({
          severity: 'error',
          code: 'opc_undeclared_content_type',
          message: `Part "${existingKey}" referenced by ${relsPath} has no matching Default or Override in [Content_Types].xml.`,
          part: existingKey,
          location: relsPath,
        })
      }

      parsed.push({ id, type, target, targetMode, resolvedTarget: existingKey })
    }

    relsByPart.set(relsPath, parsed)
  }

  return relsByPart
}

function readRequiredXml(
  parts: OoxmlParts,
  partPath: string,
  missingCode: string,
  malformedCode: string,
  issues: OoxmlHealthIssue[],
): XDocument | null {
  const raw = parts[partPath]
  if (!raw) {
    issues.push({
      severity: 'error',
      code: missingCode,
      message: `Missing required OOXML part: ${partPath}.`,
      part: partPath,
    })
    return null
  }
  try {
    return parseXmlBytes(raw)
  } catch (error) {
    issues.push({
      severity: 'error',
      code: malformedCode,
      message: `Malformed XML in ${partPath}: ${error instanceof Error ? error.message : String(error)}`,
      part: partPath,
    })
    return null
  }
}

// ============================================================
// PowerPoint (.pptx) Health Checks
// ============================================================

function localName(element: XElement): string {
  const colon = element.name.indexOf(':')
  return colon < 0 ? element.name : element.name.slice(colon + 1)
}

interface SlideSpPrViolationSummary {
  slidePosition?: number
  slidePath: string
  count: number
  sampleSequence: string
  sampleDetail: string
}

interface SlideGradFillViolationSummary {
  slidePosition?: number
  slidePath: string
  count: number
  samplePositions: string
}

function formatSlideHeading(slidePosition: number | undefined, slidePath: string): string {
  return slidePosition !== undefined ? `Slide ${slidePosition}` : `Unreferenced slide part ${slidePath}`
}

function formatSlideLocation(slidePosition: number | undefined, slidePath: string, count: number, unit: string): string {
  const base = slidePosition !== undefined ? `slide ${slidePosition}` : slidePath
  return count === 1 ? base : `${base} (${count} ${unit}s)`
}

function checkPptxHealth(
  parts: OoxmlParts,
  relsByPart: Map<string, ParsedRelationship[]>,
  issues: OoxmlHealthIssue[],
): void {
  const presentationDoc = readRequiredXml(
    parts,
    'ppt/presentation.xml',
    'pptx_missing_presentation',
    'pptx_malformed_presentation',
    issues,
  )

  // Map slide ZIP part path (lowercased) -> 1-based presentation slide order from p:sldIdLst.
  const slidePositionByPart = new Map<string, number>()
  if (presentationDoc) {
    const presRels = new Map(
      (relsByPart.get('ppt/_rels/presentation.xml.rels') ?? []).map(rel => [rel.id, rel]),
    )
    const sldIdLst = firstChild(presentationDoc.root, P_NS, 'sldIdLst')
    if (sldIdLst) {
      let position = 0
      for (const sldId of childrenNamed(sldIdLst, P_NS, 'sldId')) {
        position += 1
        const rid = getAttr(sldId, OFFICE_DOC_RELS_NS, 'id')
        const target = rid ? presRels.get(rid)?.resolvedTarget : undefined
        if (target && !slidePositionByPart.has(target.toLowerCase())) {
          slidePositionByPart.set(target.toLowerCase(), position)
        }
      }
    }
  }

  // 1. notesMaster independent theme check (prevents PowerPoint HRESULT 0x80070570)
  const slideMasterThemes = new Set<string>()
  for (const [relsPath, rels] of relsByPart.entries()) {
    if (!/^ppt\/slideMasters\/_rels\/[^/]+\.rels$/i.test(relsPath)) continue
    for (const rel of rels) {
      if (!rel.resolvedTarget) continue
      if (rel.type === THEME_REL_TYPE || rel.type.endsWith('/theme')) {
        slideMasterThemes.add(rel.resolvedTarget.toLowerCase())
      }
    }
  }

  if (slideMasterThemes.size > 0) {
    for (const [relsPath, rels] of relsByPart.entries()) {
      if (!/^ppt\/notesMasters\/_rels\/[^/]+\.rels$/i.test(relsPath)) continue
      for (const rel of rels) {
        if (!rel.resolvedTarget) continue
        const isTheme = rel.type === THEME_REL_TYPE || rel.type.endsWith('/theme')
        if (isTheme && slideMasterThemes.has(rel.resolvedTarget.toLowerCase())) {
          issues.push({
            severity: 'error',
            code: 'pptx_shared_notes_master_theme',
            message:
              `notesMaster (${relsPath}) shares theme "${rel.resolvedTarget}" with slideMaster, ` +
              'which causes Microsoft PowerPoint to fail opening the deck (HRESULT 0x80070570). ' +
              'Assign a separate theme part to notesMaster (for example ppt/theme/theme2.xml).',
            part: relsPath,
            location: rel.resolvedTarget,
          })
        }
      }
    }
  }

  // 2. Per-slide checks (strictly scoped to ppt/slides/slide*.xml — never scan third-party slideMaster/slideLayout):
  //    - Unique positive integer p:cNvPr[@id]
  //    - ECMA-376 CT_ShapeProperties (spPr) child element XSD order (`pptx-sppr-element-order`)
  //    - <a:gradFill>/<a:gsLst>/<a:gs pos> 0..100000 range and scale (`pptx-gradfill-stop-pos`)
  const slideParts = Object.keys(parts)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const posA = slidePositionByPart.get(a.toLowerCase())
      const posB = slidePositionByPart.get(b.toLowerCase())
      if (posA !== undefined && posB !== undefined) return posA - posB
      if (posA !== undefined) return -1
      if (posB !== undefined) return 1
      const numA = Number.parseInt(a.match(/slide(\d+)\.xml$/i)?.[1] ?? '0', 10)
      const numB = Number.parseInt(b.match(/slide(\d+)\.xml$/i)?.[1] ?? '0', 10)
      return numA - numB
    })

  const spPrViolationsBySlide: SlideSpPrViolationSummary[] = []
  const gradFillRangeErrorsBySlide: SlideGradFillViolationSummary[] = []
  const gradFillScaleWarningsBySlide: SlideGradFillViolationSummary[] = []

  for (const slidePath of slideParts) {
    const doc = readRequiredXml(parts, slidePath, 'pptx_missing_slide', 'pptx_malformed_slide', issues)
    if (!doc) continue

    const slidePosition = slidePositionByPart.get(slidePath.toLowerCase())
    const seenIds = new Set<string>()
    let slideSpPrSummary: SlideSpPrViolationSummary | undefined
    let slideGradRangeSummary: SlideGradFillViolationSummary | undefined
    let slideGradScaleSummary: SlideGradFillViolationSummary | undefined

    for (const node of descendants(doc.root)) {
      if (named(node, P_NS, 'cNvPr')) {
        const id = getAttr(node, null, 'id')?.trim() ?? ''
        const shapeName = getAttr(node, null, 'name')
        if (!POSITIVE_INT_RE.test(id)) {
          issues.push({
            severity: 'error',
            code: 'pptx_invalid_cnvpr_id',
            message: `Invalid p:cNvPr id="${id}" in ${slidePath}${shapeName ? ` (${shapeName})` : ''}; id must be a positive integer.`,
            part: slidePath,
            location: shapeName ? `id=${id} (${shapeName})` : `id=${id}`,
          })
        } else if (seenIds.has(id)) {
          issues.push({
            severity: 'error',
            code: 'pptx_duplicate_cnvpr_id',
            message: `Duplicate p:cNvPr id="${id}" in ${slidePath}${shapeName ? ` (${shapeName})` : ''}; every shape/table/picture on a slide must have a unique positive integer id.`,
            part: slidePath,
            location: shapeName ? `id=${id} (${shapeName})` : `id=${id}`,
          })
        } else {
          seenIds.add(id)
        }
        continue
      }

      if (named(node, P_NS, 'spPr') || named(node, A_NS, 'spPr')) {
        const kids = elementChildren(node)
        let maxRank = -1
        let maxRankName = ''
        let violatingElem = ''
        let violatingPrev = ''
        const seq: string[] = []
        for (const child of kids) {
          const childLocal = localName(child)
          seq.push(childLocal)
          const rank = SPPR_CHILD_ORDER[childLocal]
          if (rank === undefined) continue
          if (rank < maxRank) {
            if (!violatingElem) {
              violatingElem = childLocal
              violatingPrev = maxRankName
            }
          } else if (rank > maxRank) {
            maxRank = rank
            maxRankName = childLocal
          }
        }
        if (violatingElem) {
          if (!slideSpPrSummary) {
            slideSpPrSummary = {
              slidePosition,
              slidePath,
              count: 1,
              sampleSequence: seq.join(' -> '),
              sampleDetail: `${violatingElem} after ${violatingPrev}`,
            }
            spPrViolationsBySlide.push(slideSpPrSummary)
          } else {
            slideSpPrSummary.count += 1
          }
        }
        continue
      }

      if (named(node, A_NS, 'gradFill')) {
        const gsLst = firstChild(node, A_NS, 'gsLst')
        if (!gsLst) continue
        const stops = childrenNamed(gsLst, A_NS, 'gs')
        if (stops.length === 0) continue

        let hasRangeIssue = false
        const validNums: number[] = []
        const rawPositions: string[] = []
        for (const stop of stops) {
          const rawPos = getAttr(stop, null, 'pos')?.trim() ?? ''
          rawPositions.push(rawPos || '(missing)')
          if (!INT_RE.test(rawPos)) {
            hasRangeIssue = true
            continue
          }
          const num = Number(rawPos)
          if (!Number.isSafeInteger(num) || num < 0 || num > 100000) {
            hasRangeIssue = true
            continue
          }
          validNums.push(num)
        }

        let hasScaleIssue = false
        if (!hasRangeIssue && stops.length >= 2) {
          const maxPos = Math.max(...validNums)
          if (maxPos > 0 && maxPos <= 1000) {
            hasScaleIssue = true
          }
        }

        if (hasRangeIssue) {
          if (!slideGradRangeSummary) {
            slideGradRangeSummary = {
              slidePosition,
              slidePath,
              count: 1,
              samplePositions: `[${rawPositions.join(', ')}]`,
            }
            gradFillRangeErrorsBySlide.push(slideGradRangeSummary)
          } else {
            slideGradRangeSummary.count += 1
          }
        } else if (hasScaleIssue) {
          if (!slideGradScaleSummary) {
            slideGradScaleSummary = {
              slidePosition,
              slidePath,
              count: 1,
              samplePositions: `[${rawPositions.join(', ')}]`,
            }
            gradFillScaleWarningsBySlide.push(slideGradScaleSummary)
          } else {
            slideGradScaleSummary.count += 1
          }
        }
      }
    }
  }

  for (const v of spPrViolationsBySlide.slice(0, MAX_PPTX_SLIDE_ISSUES)) {
    const heading = formatSlideHeading(v.slidePosition, v.slidePath)
    issues.push({
      severity: 'error',
      code: 'pptx-sppr-element-order',
      message:
        `${heading} has ${v.count} shape(s) whose spPr child order violates ECMA-376 CT_ShapeProperties ` +
        `(e.g. ${v.sampleSequence}; ${v.sampleDetail} — fill elements must precede ln/effectLst). ` +
        'Do not hand-assemble <a:gradFill> with spPr.append(); use python-pptx native shape.fill.gradient() / ' +
        'shape.fill.solid() APIs so Microsoft PowerPoint does not silently ignore the fill and fall back to theme fillRef colors.',
      part: v.slidePath,
      location: formatSlideLocation(v.slidePosition, v.slidePath, v.count, 'shape'),
    })
  }
  if (spPrViolationsBySlide.length > MAX_PPTX_SLIDE_ISSUES) {
    const remaining = spPrViolationsBySlide.slice(MAX_PPTX_SLIDE_ISSUES)
    const remainingSlides = remaining
      .map(v => (v.slidePosition !== undefined ? String(v.slidePosition) : v.slidePath))
      .join(', ')
    const remainingCount = remaining.reduce((sum, v) => sum + v.count, 0)
    issues.push({
      severity: 'error',
      code: 'pptx-sppr-element-order',
      message:
        `${remaining.length} additional slide(s) (slides ${remainingSlides}; ${remainingCount} shape(s) total) ` +
        'also have out-of-order spPr children. Do not use spPr.append() for <a:gradFill>; ' +
        'use python-pptx native shape.fill.gradient() / shape.fill.solid() APIs.',
      part: 'ppt/presentation.xml',
      location: `slides ${remainingSlides}`,
    })
  }

  for (const v of gradFillRangeErrorsBySlide.slice(0, MAX_PPTX_SLIDE_ISSUES)) {
    const heading = formatSlideHeading(v.slidePosition, v.slidePath)
    issues.push({
      severity: 'error',
      code: 'pptx-gradfill-stop-pos',
      message:
        `${heading} has ${v.count} <a:gradFill> gradient(s) with non-integer or out-of-range <a:gs pos> stop values ` +
        `(e.g. pos=${v.samplePositions}; must be integer 0..100000). OOXML gradient stop positions use 0..100000 (0%..100%); ` +
        'use python-pptx native shape.fill.gradient() with stop.position = 0.0..1.0 (or multiply percentage by 100000).',
      part: v.slidePath,
      location: formatSlideLocation(v.slidePosition, v.slidePath, v.count, 'gradient'),
    })
  }
  if (gradFillRangeErrorsBySlide.length > MAX_PPTX_SLIDE_ISSUES) {
    const remaining = gradFillRangeErrorsBySlide.slice(MAX_PPTX_SLIDE_ISSUES)
    const remainingSlides = remaining
      .map(v => (v.slidePosition !== undefined ? String(v.slidePosition) : v.slidePath))
      .join(', ')
    const remainingCount = remaining.reduce((sum, v) => sum + v.count, 0)
    issues.push({
      severity: 'error',
      code: 'pptx-gradfill-stop-pos',
      message:
        `${remaining.length} additional slide(s) (slides ${remainingSlides}; ${remainingCount} gradient(s) total) ` +
        'also have invalid/out-of-range <a:gs pos> stop values. OOXML gradient stop positions must be integer 0..100000 (0%..100%); ' +
        'use python-pptx native stop.position = 0.0..1.0 or multiply by 100000.',
      part: 'ppt/presentation.xml',
      location: `slides ${remainingSlides}`,
    })
  }

  for (const v of gradFillScaleWarningsBySlide.slice(0, MAX_PPTX_SLIDE_ISSUES)) {
    const heading = formatSlideHeading(v.slidePosition, v.slidePath)
    issues.push({
      severity: 'warning',
      code: 'pptx-gradfill-stop-pos',
      message:
        `${heading} has ${v.count} <a:gradFill> gradient(s) whose <a:gs pos> stop values all fall within 0..1000 ` +
        `(e.g. pos=${v.samplePositions}, spanning <=1% of the fill). If this is not an intentional short-span highlight, ` +
        'note that OOXML gradient stop positions use 0..100000 (0%..100%) — use python-pptx native shape.fill.gradient() ' +
        'with stop.position = 0.0..1.0 (or multiply percentage by 100000).',
      part: v.slidePath,
      location: formatSlideLocation(v.slidePosition, v.slidePath, v.count, 'gradient'),
    })
  }
  if (gradFillScaleWarningsBySlide.length > MAX_PPTX_SLIDE_ISSUES) {
    const remaining = gradFillScaleWarningsBySlide.slice(MAX_PPTX_SLIDE_ISSUES)
    const remainingSlides = remaining
      .map(v => (v.slidePosition !== undefined ? String(v.slidePosition) : v.slidePath))
      .join(', ')
    const remainingCount = remaining.reduce((sum, v) => sum + v.count, 0)
    issues.push({
      severity: 'warning',
      code: 'pptx-gradfill-stop-pos',
      message:
        `${remaining.length} additional slide(s) (slides ${remainingSlides}; ${remainingCount} gradient(s) total) ` +
        'also have <a:gs pos> stop values within 0..1000 (<=1% span). Verify whether this is intentional; ' +
        'OOXML gradient stop positions use 0..100000 (0%..100%) — use python-pptx native stop.position = 0.0..1.0 or multiply by 100000.',
      part: 'ppt/presentation.xml',
      location: `slides ${remainingSlides}`,
    })
  }
}

// ============================================================
// Word (.docx) Health Checks
// ============================================================

function extractElementText(element: XElement): string {
  let out = ''
  const stack: XElement[] = [element]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i]!
      if (child.type === 'text') {
        out += child.value
      } else if (child.type === 'element') {
        stack.push(child)
      }
    }
  }
  return out
}

function extractRunText(run: XElement): string {
  let out = ''
  for (const t of descendants(run, W_NS, 't')) {
    out += extractElementText(t)
  }
  return out
}

interface FontAttrSummary {
  hasEastAsia: boolean
  hasNonEastAsia: boolean
}

function inspectRFonts(rFonts: XElement): FontAttrSummary {
  const eastAsia = getAttr(rFonts, W_NS, 'eastAsia') ?? getAttr(rFonts, W_NS, 'eastAsiaTheme')
  const nonEastAsia =
    getAttr(rFonts, W_NS, 'ascii') ??
    getAttr(rFonts, W_NS, 'hAnsi') ??
    getAttr(rFonts, W_NS, 'cs') ??
    getAttr(rFonts, W_NS, 'asciiTheme') ??
    getAttr(rFonts, W_NS, 'hAnsiTheme')
  return {
    hasEastAsia: Boolean(eastAsia && eastAsia.trim().length > 0),
    hasNonEastAsia: Boolean(nonEastAsia && nonEastAsia.trim().length > 0),
  }
}

interface ParsedWordStyle {
  id: string
  name?: string
  basedOn?: string
  rFonts?: FontAttrSummary
  outlineLvl?: string
}

function parseWordStyles(stylesDoc: XDocument): {
  styles: Map<string, ParsedWordStyle>
  docDefaultRFonts?: FontAttrSummary
} {
  const styles = new Map<string, ParsedWordStyle>()
  let docDefaultRFonts: FontAttrSummary | undefined

  const docDefaults = firstChild(stylesDoc.root, W_NS, 'docDefaults')
  if (docDefaults) {
    const rPrDefault = firstChild(docDefaults, W_NS, 'rPrDefault')
    const rPr = rPrDefault ? firstChild(rPrDefault, W_NS, 'rPr') : undefined
    const rFonts = rPr ? firstChild(rPr, W_NS, 'rFonts') : undefined
    if (rFonts) docDefaultRFonts = inspectRFonts(rFonts)
  }

  for (const styleEl of childrenNamed(stylesDoc.root, W_NS, 'style')) {
    const id = getAttr(styleEl, W_NS, 'styleId')
    if (!id) continue
    const nameEl = firstChild(styleEl, W_NS, 'name')
    const basedOnEl = firstChild(styleEl, W_NS, 'basedOn')
    const pPr = firstChild(styleEl, W_NS, 'pPr')
    const outlineLvlEl = pPr ? firstChild(pPr, W_NS, 'outlineLvl') : undefined
    const rPr = firstChild(styleEl, W_NS, 'rPr')
    const rFontsEl = rPr ? firstChild(rPr, W_NS, 'rFonts') : undefined

    styles.set(id, {
      id,
      name: nameEl ? getAttr(nameEl, W_NS, 'val') : undefined,
      basedOn: basedOnEl ? getAttr(basedOnEl, W_NS, 'val') : undefined,
      rFonts: rFontsEl ? inspectRFonts(rFontsEl) : undefined,
      outlineLvl: outlineLvlEl ? getAttr(outlineLvlEl, W_NS, 'val') : undefined,
    })
  }

  return { styles, docDefaultRFonts }
}

function styleHasEastAsia(
  styleId: string | undefined,
  styles: Map<string, ParsedWordStyle>,
  docDefaultRFonts: FontAttrSummary | undefined,
): { hasEastAsia: boolean; hasAnyFontDeclaration: boolean } {
  const visited = new Set<string>()
  let currentId = styleId
  let hasAnyFontDeclaration = false

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const style = styles.get(currentId)
    if (!style) break
    if (style.rFonts) {
      hasAnyFontDeclaration = true
      if (style.rFonts.hasEastAsia) {
        return { hasEastAsia: true, hasAnyFontDeclaration: true }
      }
    }
    currentId = style.basedOn
  }

  if (docDefaultRFonts) {
    hasAnyFontDeclaration = true
    if (docDefaultRFonts.hasEastAsia) {
      return { hasEastAsia: true, hasAnyFontDeclaration: true }
    }
  }

  return { hasEastAsia: false, hasAnyFontDeclaration }
}

function styleHasOutlineLvl(styleId: string, styles: Map<string, ParsedWordStyle>): boolean {
  const visited = new Set<string>()
  let currentId: string | undefined = styleId
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId)
    const style = styles.get(currentId)
    if (!style) break
    if (style.outlineLvl !== undefined && style.outlineLvl.trim() !== '') return true
    currentId = style.basedOn
  }
  return false
}

function documentHasTocField(documentDoc: XDocument): boolean {
  for (const instr of descendants(documentDoc.root, W_NS, 'instrText')) {
    if (/\bTOC\b/i.test(extractElementText(instr))) return true
  }
  for (const fldSimple of descendants(documentDoc.root, W_NS, 'fldSimple')) {
    const instr = getAttr(fldSimple, W_NS, 'instr') ?? ''
    if (/\bTOC\b/i.test(instr)) return true
  }
  for (const gallery of descendants(documentDoc.root, W_NS, 'docPartGallery')) {
    const val = getAttr(gallery, W_NS, 'val') ?? ''
    if (/table of contents/i.test(val)) return true
  }
  return false
}

function checkDocxHealth(
  parts: OoxmlParts,
  relsByPart: Map<string, ParsedRelationship[]>,
  issues: OoxmlHealthIssue[],
): void {
  const documentDoc = readRequiredXml(
    parts,
    'word/document.xml',
    'docx_missing_document',
    'docx_malformed_document',
    issues,
  )
  const stylesDoc = readRequiredXml(
    parts,
    'word/styles.xml',
    'docx_missing_styles',
    'docx_malformed_styles',
    issues,
  )

  // Check embedded font relationships in word/fontTable.xml if present
  if (parts['word/fontTable.xml']) {
    const fontTableDoc = readRequiredXml(
      parts,
      'word/fontTable.xml',
      'docx_missing_font_table',
      'docx_malformed_font_table',
      issues,
    )
    if (fontTableDoc) {
      const fontRels = new Set(
        (relsByPart.get('word/_rels/fontTable.xml.rels') ?? []).map(rel => rel.id),
      )
      const embedTags = ['embedRegular', 'embedBold', 'embedItalic', 'embedBoldItalic']
      for (const tag of embedTags) {
        for (const el of descendants(fontTableDoc.root, W_NS, tag)) {
          const rid = getAttr(el, OFFICE_DOC_RELS_NS, 'id')
          if (rid && !fontRels.has(rid)) {
            issues.push({
              severity: 'error',
              code: 'docx_missing_embedded_font_rel',
              message: `Embedded font reference r:id="${rid}" in word/fontTable.xml is missing from word/_rels/fontTable.xml.rels.`,
              part: 'word/fontTable.xml',
              location: rid,
            })
          }
        }
      }
    }
  }

  if (!documentDoc || !stylesDoc) return

  const { styles, docDefaultRFonts } = parseWordStyles(stylesDoc)

  // 1. Scan body runs containing CJK ideographs whose w:rFonts omits w:eastAsia
  const body = firstChild(documentDoc.root, W_NS, 'body') ?? documentDoc.root
  const paragraphs = descendants(body, W_NS, 'p')
  let cjkMissingCount = 0
  let pIndex = 0
  for (const para of paragraphs) {
    pIndex += 1
    const pPr = firstChild(para, W_NS, 'pPr')
    const pStyleEl = pPr ? firstChild(pPr, W_NS, 'pStyle') : undefined
    const pStyleId = pStyleEl ? getAttr(pStyleEl, W_NS, 'val') : undefined
    const pRPr = pPr ? firstChild(pPr, W_NS, 'rPr') : undefined
    const pRFontsEl = pRPr ? firstChild(pRPr, W_NS, 'rFonts') : undefined
    const pRFonts = pRFontsEl ? inspectRFonts(pRFontsEl) : undefined

    const runs = childrenNamed(para, W_NS, 'r')
    let rIndex = 0
    for (const run of runs) {
      rIndex += 1
      const text = extractRunText(run)
      if (!CJK_IDEOGRAPH_RE.test(text)) continue

      const rPr = firstChild(run, W_NS, 'rPr')
      const rStyleEl = rPr ? firstChild(rPr, W_NS, 'rStyle') : undefined
      const rStyleId = rStyleEl ? getAttr(rStyleEl, W_NS, 'val') : undefined
      const rFontsEl = rPr ? firstChild(rPr, W_NS, 'rFonts') : undefined
      const rFonts = rFontsEl ? inspectRFonts(rFontsEl) : undefined

      let missingEastAsia = false
      if (rFonts) {
        // Explicit w:rFonts on run without w:eastAsia
        missingEastAsia = !rFonts.hasEastAsia
      } else if (pRFonts) {
        missingEastAsia = !pRFonts.hasEastAsia
      } else {
        const inheritedFromRunStyle = rStyleId
          ? styleHasEastAsia(rStyleId, styles, undefined)
          : { hasEastAsia: false, hasAnyFontDeclaration: false }
        if (inheritedFromRunStyle.hasEastAsia) {
          missingEastAsia = false
        } else {
          const inheritedFromPara = styleHasEastAsia(pStyleId ?? 'Normal', styles, docDefaultRFonts)
          if (inheritedFromPara.hasEastAsia) {
            missingEastAsia = false
          } else if (inheritedFromRunStyle.hasAnyFontDeclaration || inheritedFromPara.hasAnyFontDeclaration) {
            // Fonts are explicitly configured on the style/docDefaults, but w:eastAsia was omitted
            missingEastAsia = true
          }
        }
      }

      if (missingEastAsia) {
        cjkMissingCount += 1
        if (cjkMissingCount <= MAX_CJK_WARNINGS) {
          const snippet = text.trim().slice(0, 20)
          issues.push({
            severity: 'warning',
            code: 'docx_missing_east_asia_font',
            message:
              `CJK text "${snippet}" has w:rFonts without w:eastAsia; ` +
              'Word may fall back to an unintended East Asian font.',
            part: 'word/document.xml',
            location: `p${pIndex}:r${rIndex}`,
          })
        }
      }
    }
  }

  if (cjkMissingCount > MAX_CJK_WARNINGS) {
    issues.push({
      severity: 'warning',
      code: 'docx_missing_east_asia_font_summary',
      message: `${cjkMissingCount - MAX_CJK_WARNINGS} additional CJK run(s) in word/document.xml are also missing w:eastAsia in w:rFonts.`,
      part: 'word/document.xml',
    })
  }

  // 2. TOC field present while Heading1/2/3 lack w:outlineLvl
  if (documentHasTocField(documentDoc)) {
    const headingLevels = [1, 2, 3]
    const missingOutlineHeadings: string[] = []
    for (const level of headingLevels) {
      const targetId = `Heading${level}`
      const targetName = `heading ${level}`
      let matchedStyle: ParsedWordStyle | undefined
      for (const style of styles.values()) {
        if (
          style.id.toLowerCase() === targetId.toLowerCase() ||
          style.name?.toLowerCase() === targetName
        ) {
          matchedStyle = style
          break
        }
      }
      if (matchedStyle && !styleHasOutlineLvl(matchedStyle.id, styles)) {
        missingOutlineHeadings.push(matchedStyle.id)
      }
    }

    if (missingOutlineHeadings.length > 0) {
      issues.push({
        severity: 'warning',
        code: 'docx_toc_missing_outline_lvl',
        message:
          `Document contains a TOC field, but heading style(s) ${missingOutlineHeadings.join(', ')} ` +
          'are missing w:outlineLvl in word/styles.xml; Word may fail to populate the Table of Contents.',
        part: 'word/styles.xml',
        location: missingOutlineHeadings.join(', '),
      })
    }
  }
}

// ============================================================
// Excel (.xlsx) Health Checks & Formula Metrics
// ============================================================

function checkXlsxHealth(
  parts: OoxmlParts,
  relsByPart: Map<string, ParsedRelationship[]>,
  issues: OoxmlHealthIssue[],
): XlsxHealthMetrics {
  const metrics: XlsxHealthMetrics = {
    sheetNames: [],
    formulaCount: 0,
    uncachedFormulaCount: 0,
    formulaErrors: [],
  }

  const workbookDoc = readRequiredXml(
    parts,
    'xl/workbook.xml',
    'xlsx_missing_workbook',
    'xlsx_malformed_workbook',
    issues,
  )
  readRequiredXml(
    parts,
    'xl/styles.xml',
    'xlsx_missing_styles',
    'xlsx_malformed_styles',
    issues,
  )

  if (!workbookDoc) return metrics

  const wbRelsList = relsByPart.get('xl/_rels/workbook.xml.rels')
  if (!wbRelsList) {
    issues.push({
      severity: 'error',
      code: 'xlsx_missing_workbook_rels',
      message: 'Missing xl/_rels/workbook.xml.rels; cannot resolve worksheet parts.',
      part: 'xl/_rels/workbook.xml.rels',
    })
    return metrics
  }
  const wbRels = new Map(wbRelsList.map(rel => [rel.id, rel]))

  const sheetsContainer = firstChild(workbookDoc.root, S_NS, 'sheets')
  const sheetElements = sheetsContainer ? childrenNamed(sheetsContainer, S_NS, 'sheet') : []
  if (sheetElements.length === 0) {
    issues.push({
      severity: 'error',
      code: 'xlsx_no_sheets',
      message: 'xl/workbook.xml declares no worksheets.',
      part: 'xl/workbook.xml',
    })
    return metrics
  }

  for (const sheetEl of sheetElements) {
    const sheetName = getAttr(sheetEl, null, 'name') ?? '(unnamed)'
    metrics.sheetNames.push(sheetName)

    const rid = getAttr(sheetEl, OFFICE_DOC_RELS_NS, 'id')
    if (!rid) {
      issues.push({
        severity: 'error',
        code: 'xlsx_missing_sheet_rel',
        message: `Worksheet "${sheetName}" in xl/workbook.xml has no r:id attribute.`,
        part: 'xl/workbook.xml',
        location: sheetName,
      })
      continue
    }

    const rel = wbRels.get(rid)
    if (!rel?.resolvedTarget) {
      issues.push({
        severity: 'error',
        code: 'xlsx_missing_sheet_part',
        message: `Worksheet "${sheetName}" (r:id="${rid}") does not resolve to an existing part in xl/_rels/workbook.xml.rels.`,
        part: 'xl/_rels/workbook.xml.rels',
        location: sheetName,
      })
      continue
    }

    const sheetPath = rel.resolvedTarget
    const sheetDoc = readRequiredXml(
      parts,
      sheetPath,
      'xlsx_missing_sheet_part',
      'xlsx_malformed_sheet',
      issues,
    )
    if (!sheetDoc) continue

    const sheetData = firstChild(sheetDoc.root, S_NS, 'sheetData')
    if (!sheetData) continue

    const sharedFormulas = new Map<string, string>()

    for (const row of childrenNamed(sheetData, S_NS, 'row')) {
      for (const cell of childrenNamed(row, S_NS, 'c')) {
        const cellRef = getAttr(cell, null, 'r') ?? ''
        const cellType = getAttr(cell, null, 't') ?? ''
        const fEl = firstChild(cell, S_NS, 'f')
        const vEl = firstChild(cell, S_NS, 'v')
        const vText = vEl ? extractElementText(vEl) : ''

        let formulaText: string | undefined
        if (fEl) {
          metrics.formulaCount += 1
          const rawFormula = extractElementText(fEl).trim()
          const fType = getAttr(fEl, null, 't')
          const si = getAttr(fEl, null, 'si')
          if (fType === 'shared' && si !== undefined) {
            if (rawFormula) {
              sharedFormulas.set(si, rawFormula)
              formulaText = rawFormula
            } else {
              formulaText = sharedFormulas.get(si)
            }
          } else if (rawFormula) {
            formulaText = rawFormula
          }

          const hasCachedValue = vEl !== undefined && (vText.length > 0 || cellType === 'str')
          if (!hasCachedValue) {
            metrics.uncachedFormulaCount += 1
          }
        }

        const trimmedValue = vText.trim()
        const isErrorCell = cellType === 'e' || (vEl !== undefined && EXCEL_ERROR_VALUES.has(trimmedValue))
        if (isErrorCell) {
          const errorCode = trimmedValue || '#ERROR!'
          const errorEntry: OfficeFormulaError = {
            sheet: sheetName,
            cell: cellRef || '(unknown)',
            error: errorCode,
            ...(formulaText ? { formula: formulaText } : {}),
          }
          metrics.formulaErrors.push(errorEntry)

          if (metrics.formulaErrors.length <= MAX_FORMULA_ERROR_ISSUES) {
            issues.push({
              severity: 'warning',
              code: 'xlsx_formula_error',
              message:
                `Cell ${sheetName}!${errorEntry.cell} has error ${errorEntry.error}` +
                `${errorEntry.formula ? ` (formula: =${errorEntry.formula})` : ''}.`,
              part: sheetPath,
              location: `${sheetName}!${errorEntry.cell}`,
            })
          }
        }
      }
    }
  }

  if (metrics.formulaErrors.length > MAX_FORMULA_ERROR_ISSUES) {
    issues.push({
      severity: 'warning',
      code: 'xlsx_formula_error_summary',
      message: `${metrics.formulaErrors.length - MAX_FORMULA_ERROR_ISSUES} additional formula error cell(s) found in workbook.`,
      part: 'xl/workbook.xml',
    })
  }

  if (metrics.uncachedFormulaCount > 0) {
    issues.push({
      severity: 'warning',
      code: 'xlsx_uncached_formulas',
      message:
        `Workbook contains ${metrics.uncachedFormulaCount} uncached formula cell(s) out of ${metrics.formulaCount} total formulas. ` +
        'Run document_recalculate to compute and cache formula results.',
      part: 'xl/workbook.xml',
    })
  }

  return metrics
}

// ============================================================
// Public Entry Point
// ============================================================

export function validateOoxmlHealth(
  bytesOrPath: Uint8Array | string,
  ext?: string,
): OoxmlHealthReportWithMetrics {
  const start = performance.now()
  const issues: OoxmlHealthIssue[] = []
  const sourcePath = typeof bytesOrPath === 'string' ? bytesOrPath : '<memory>'
  let format = normalizeFormat(ext ?? (typeof bytesOrPath === 'string' ? extname(bytesOrPath) : undefined))

  let bytes: Uint8Array
  if (typeof bytesOrPath === 'string') {
    try {
      bytes = readFileSync(bytesOrPath)
    } catch (error) {
      issues.push({
        severity: 'error',
        code: 'ooxml_read_failed',
        message: `Failed to read file "${bytesOrPath}": ${error instanceof Error ? error.message : String(error)}`,
      })
      return finalizeReport(sourcePath, format, issues, start)
    }
  } else {
    bytes = bytesOrPath
  }

  let parts: OoxmlParts
  try {
    parts = readOoxmlPackage(bytes)
  } catch (error) {
    issues.push({
      severity: 'error',
      code: 'opc_invalid_archive',
      message: `Invalid OOXML ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
    })
    return finalizeReport(sourcePath, format, issues, start)
  }

  if (format === 'unknown') {
    format = inferFormatFromParts(parts)
  }

  const contentTypes = parseContentTypes(parts, issues)
  const relsByPart = parseAllRelationships(parts, contentTypes, issues)

  let xlsx: XlsxHealthMetrics | undefined
  if (format === 'pptx') {
    checkPptxHealth(parts, relsByPart, issues)
  } else if (format === 'docx') {
    checkDocxHealth(parts, relsByPart, issues)
  } else if (format === 'xlsx') {
    xlsx = checkXlsxHealth(parts, relsByPart, issues)
  }

  return finalizeReport(sourcePath, format, issues, start, xlsx)
}

function finalizeReport(
  path: string,
  format: OoxmlHealthReport['format'],
  issues: OoxmlHealthIssue[],
  startTime: number,
  xlsx?: XlsxHealthMetrics,
): OoxmlHealthReportWithMetrics {
  let errorCount = 0
  let warningCount = 0
  for (const issue of issues) {
    if (issue.severity === 'error') errorCount += 1
    else warningCount += 1
  }
  return {
    path,
    format,
    ok: errorCount === 0,
    errorCount,
    warningCount,
    issues,
    durationMs: Math.round((performance.now() - startTime) * 100) / 100,
    ...(xlsx ? { xlsx } : {}),
  }
}
