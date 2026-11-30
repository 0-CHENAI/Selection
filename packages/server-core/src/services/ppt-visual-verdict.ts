import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strFromU8 } from 'fflate'
import { z } from 'zod'
import { readOoxmlPackage } from './office-template/ooxml-package'
import { childrenNamed, firstChild, parseXml } from './office-template/xml-tree'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const page = z.number().int().positive()
const renderSchema = z.object({
  path: z.string(),
  sha256: digest,
  pages: z.array(z.object({ page, path: z.string(), sha256: digest })).nonempty(),
  slideDigests: z.record(z.string(), digest).optional(),
})
const verdictSchema = z.object({
  coveredPages: z.array(page).nonempty(),
  verdict: z.enum(['pass', 'fail']),
  findings: z.array(z.object({ page, issue: z.string().trim().min(1).max(500) })).max(200),
})
const reportSchema = verdictSchema.extend({
  sha256: digest,
  pageCount: page,
  screenshotDigests: z.record(z.string(), digest).optional(),
  slideDigests: z.record(z.string(), digest).optional(),
})
const lastBlockSchema = z.object({
  at: z.string(),
  items: z.array(z.object({
    path: z.string(),
    reason: z.enum(['missing', 'stale', 'coverage', 'failed']),
    pages: z.array(page).optional(),
    findings: z.array(z.object({ page, issue: z.string() })).optional(),
    detail: z.string().optional(),
  })),
})
export type PptVisualRender = z.infer<typeof renderSchema>
type Verdict = z.infer<typeof verdictSchema>
type Report = z.infer<typeof reportSchema>
const attachmentSchema = z.array(z.union([z.string(), z.object({ path: z.string() })])).nonempty()

export function visualSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function json(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function parseJsonBlock(text: string): unknown {
  return json(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'))
}

function normalizedPath(path: string): string {
  const canonical = realpathSync(path)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

function safeNormalizedPath(path: string): string {
  try { return normalizedPath(path) } catch { return process.platform === 'win32' ? path.toLowerCase() : path }
}

function resolveCandidatePath(rawPath: string, baseDirs: readonly string[] = []): string | undefined {
  let trimmed = rawPath.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length > 2) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  if (/^file:\/\//i.test(trimmed)) {
    try { trimmed = fileURLToPath(trimmed) } catch { /* Fall back to raw path resolution. */ }
  }
  if (!trimmed) return undefined
  const candidates = isAbsolute(trimmed)
    ? [trimmed]
    : [...baseDirs.map(base => resolve(base, trimmed)), trimmed]
  for (const candidate of candidates) {
    try { return normalizedPath(candidate) } catch { /* Try the next candidate root. */ }
  }
  return undefined
}

function samePages(left: number[], right: number[]): boolean {
  return left.length === right.length && new Set(left).size === right.length && left.every(page => right.includes(page))
}

export function readVisualRender(result: string): PptVisualRender | undefined {
  for (const line of result.split(/\r?\n/).reverse()) {
    if (!line.includes('"pptVisualRender"')) continue
    const parsed = renderSchema.safeParse((json(line) as { pptVisualRender?: unknown } | undefined)?.pptVisualRender)
    if (parsed.success) return parsed.data
  }
}

export function takeHeadlessVisualRenders(sessionDir: string): PptVisualRender[] {
  const dir = join(sessionDir, 'data', 'ppt-visual-renders')
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^\d+-[a-f0-9-]{36}\.json$/.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap(({ name }) => {
        const path = join(dir, name)
        try {
          const value = json(readFileSync(path, 'utf8'))
          unlinkSync(path)
          const parsed = renderSchema.safeParse(value)
          return parsed.success ? [parsed.data] : []
        } catch { return [] }
      })
  } catch { return [] }
}

function renderRevisions(renders: PptVisualRender[]): PptVisualRender[] {
  const revisions = new Map<string, PptVisualRender>()
  for (const render of [...renders].reverse()) {
    const path = safeNormalizedPath(render.path)
    const key = `${path}\0${render.sha256}`
    const revision = revisions.get(key)
    if (revision) {
      revision.pages.push(...render.pages)
      if (render.slideDigests) revision.slideDigests = { ...render.slideDigests, ...revision.slideDigests }
    } else {
      revisions.set(key, {
        ...render,
        path,
        pages: [...render.pages],
        ...(render.slideDigests ? { slideDigests: { ...render.slideDigests } } : {}),
      })
    }
  }
  return [...revisions.values()]
}

function poolRevisionForSha(renders: PptVisualRender[], canonicalPath: string, targetSha: string): PptVisualRender | undefined {
  let pooled: PptVisualRender | undefined
  for (const render of [...renders].reverse()) {
    if (render.sha256 !== targetSha) continue
    if (pooled) {
      pooled.pages.push(...render.pages)
      if (render.slideDigests) pooled.slideDigests = { ...render.slideDigests, ...pooled.slideDigests }
    } else {
      pooled = {
        ...render,
        path: canonicalPath,
        pages: [...render.pages],
        ...(render.slideDigests ? { slideDigests: { ...render.slideDigests } } : {}),
      }
    }
  }
  return pooled
}

function matchesScreenshot(image: PptVisualRender['pages'][number], attachment: string): boolean {
  try {
    return normalizedPath(image.path) === normalizedPath(attachment) && visualSha256(readFileSync(image.path)) === image.sha256
  } catch { return false }
}

function reviewRender(
  renders: PptVisualRender[], path: string, pages: number[], attachments?: string[], baseDirs: readonly string[] = [],
): PptVisualRender | undefined {
  try {
    const canonical = resolveCandidatePath(path, baseDirs)
    if (!canonical || new Set(pages).size !== pages.length || (attachments && attachments.length !== pages.length)) return
    const revisions = renderRevisions(renders)
    const selectFrom = (candidate: PptVisualRender, boundPath: string): PptVisualRender | undefined => {
      const selected = pages.map((page, index) => candidate.pages.find(image => image.page === page
        && (!attachments || matchesScreenshot(image, attachments[index]!))))
      if (!selected.every(image => image !== undefined)) return undefined
      return { ...candidate, path: boundPath, pages: selected }
    }
    for (const render of revisions) {
      if (render.path !== canonical) continue
      const matched = selectFrom(render, canonical)
      if (matched) return matched
    }
    // Pool batches across byte-identical copies (e.g. slides 1-6 on draft.pptx,
    // slides 7-11 on Desktop/final.pptx) while strictly requiring the exact file hash.
    const actualSha = visualSha256(readFileSync(canonical))
    const pooled = poolRevisionForSha(renders, canonical, actualSha)
    if (pooled) {
      const matched = selectFrom(pooled, canonical)
      if (matched) return matched
    }
  } catch { /* Missing render evidence cannot pass. */ }
}

function presentationPageCount(bytes: Uint8Array): number {
  const parts = readOoxmlPackage(bytes)
  const root = parseXml(strFromU8(parts['ppt/presentation.xml']!)).root
  for (const ns of ['http://schemas.openxmlformats.org/presentationml/2006/main', 'http://purl.oclc.org/ooxml/presentationml/main']) {
    const list = firstChild(root, ns, 'sldIdLst')
    if (list) return childrenNamed(list, ns, 'sldId').length
  }
  return 0
}

function reportFileForCanonical(sessionDir: string, canonicalPath: string): string {
  return join(sessionDir, 'data', 'ppt-visual-verdicts', createHash('sha256').update(canonicalPath).digest('hex') + '.json')
}

function reportFile(sessionDir: string, path: string): string {
  return reportFileForCanonical(sessionDir, normalizedPath(path))
}

function lastBlockFile(sessionDir: string): string {
  return join(sessionDir, 'data', 'ppt-visual-verdicts', 'last-block.json')
}

export function markVisualDeliveryBlocked(sessionDir: string, path: string): void {
  const file = reportFile(sessionDir, path)
  mkdirSync(join(sessionDir, 'data', 'ppt-visual-verdicts'), { recursive: true })
  writeFileSync(file + '.delivery', '')
}

export function hasVisualDeliveryBlock(sessionDir: string, path: string): boolean {
  try {
    readFileSync(reportFile(sessionDir, path) + '.delivery')
    return !!pptVisualBlock(sessionDir, path)
  } catch { return false }
}

export type PendingPptVisualBlock = {
  path: string
  reason: PptVisualBlock['reason']
  pages?: number[]
  findings?: Verdict['findings']
  detail?: string
}

export function saveLastPptVisualBlocks(sessionDir: string, items: readonly PendingPptVisualBlock[]): void {
  const file = lastBlockFile(sessionDir)
  if (!items.length) {
    try { rmSync(file, { force: true }) } catch { /* Best-effort cleanup. */ }
    return
  }
  mkdirSync(join(sessionDir, 'data', 'ppt-visual-verdicts'), { recursive: true })
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), items }))
}

export function readPendingPptVisualBlocks(sessionDir: string): PendingPptVisualBlock[] {
  const file = lastBlockFile(sessionDir)
  let parsed: z.infer<typeof lastBlockSchema> | undefined
  try {
    const checked = lastBlockSchema.safeParse(json(readFileSync(file, 'utf8')))
    if (checked.success) parsed = checked.data
  } catch { return [] }
  if (!parsed?.items.length) return []
  const stillBlocked: PendingPptVisualBlock[] = []
  for (const item of parsed.items) {
    try {
      // If the previously blocked file was removed from disk, stop reminding about it.
      normalizedPath(item.path)
      const current = pptVisualBlock(sessionDir, item.path)
      if (current) {
        stillBlocked.push({
          path: item.path,
          reason: current.reason,
          ...(current.pages?.length ? { pages: current.pages } : {}),
          ...(current.findings?.length ? { findings: current.findings } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
        })
      }
    } catch { /* File disappeared; no longer an active delivery blocker. */ }
  }
  if (!stillBlocked.length) {
    try { rmSync(file, { force: true }) } catch { /* Best-effort cleanup. */ }
  }
  return stillBlocked
}

function previousReport(file: string): Report | undefined {
  try {
    const parsed = reportSchema.safeParse(json(readFileSync(file, 'utf8')))
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}

export function hasCleanSlideDigestBaseline(sessionDir: string, path: string): boolean {
  try {
    const report = previousReport(reportFile(sessionDir, path))
    if (!report || report.verdict !== 'pass' || report.findings.length > 0) return false
    if (report.coveredPages.length !== report.pageCount || !report.slideDigests) return false
    for (let p = 1; p <= report.pageCount; p++) {
      if (!report.slideDigests[String(p)]) return false
    }
    return true
  } catch { return false }
}

/**
 * Carry forward an already-passing full-coverage verdict when a saved revision
 * has provably identical rendered output on every slide (for example, after a
 * speaker-notes-only edit). Any visual change on even one slide returns false.
 */
export function carryUnchangedVisualVerdict(
  sessionDir: string,
  path: string,
  proof: {
    sha256: string
    screenshotPages?: PptVisualRender['pages']
    slideDigests?: Record<string, string>
  },
): boolean {
  try {
    const canonical = normalizedPath(path)
    const file = reportFileForCanonical(sessionDir, canonical)
    const prior = previousReport(file)
    if (!prior || prior.verdict !== 'pass' || prior.findings.length > 0) return false
    const bytes = readFileSync(canonical)
    const actualSha = visualSha256(bytes)
    if (prior.sha256 === actualSha) return true
    // Proof must bind cryptographically to the exact bytes we are approving now;
    // never stamp an approval onto a newer file modified during async rendering.
    if (proof.sha256 !== actualSha) return false
    const pageCount = presentationPageCount(bytes)
    if (!pageCount || pageCount !== prior.pageCount || prior.coveredPages.length !== pageCount) return false
    for (let p = 1; p <= pageCount; p++) {
      if (!prior.coveredPages.includes(p)) return false
      const key = String(p)
      const img = proof.screenshotPages?.find(candidate => candidate.page === p)
      const sameScreenshot = Boolean(
        img
        && prior.screenshotDigests?.[key]
        && img.sha256 === prior.screenshotDigests[key]
        && matchesScreenshot(img, img.path),
      )
      const sameSlideDigest = Boolean(
        proof.slideDigests?.[key]
        && prior.slideDigests?.[key]
        && proof.slideDigests[key] === prior.slideDigests[key],
      )
      if (!sameScreenshot && !sameSlideDigest) return false
    }
    const updated: Report = {
      ...prior,
      sha256: actualSha,
      ...(proof.slideDigests ? { slideDigests: { ...prior.slideDigests, ...proof.slideDigests } } : {}),
    }
    mkdirSync(join(sessionDir, 'data', 'ppt-visual-verdicts'), { recursive: true })
    writeFileSync(file, JSON.stringify(updated))
    return true
  } catch { return false }
}

export function readVisualVerdict(text: string): Verdict | undefined {
  const parsed = verdictSchema.safeParse(parseJsonBlock(text))
  if (!parsed.success) return undefined
  const verdict = parsed.data
  if (verdict.findings.some(finding => !verdict.coveredPages.includes(finding.page))) return undefined
  if (verdict.verdict === 'fail' && !verdict.findings.length) return undefined
  return { ...verdict, verdict: verdict.findings.length ? 'fail' : verdict.verdict }
}

export type PptVisualVerdictRender = Omit<PptVisualRender, 'pages'> & {
  pages: PptVisualRender['pages'][number][]
}

export function recordVisualVerdict(
  sessionDir: string,
  render: PptVisualVerdictRender,
  verdict: Verdict,
  allowLocalScope = false,
  capture: PptVisualVerdictRender = render,
  carriedPages: readonly number[] = [],
): boolean | undefined {
  const renderedPages = render.pages.map(image => image.page)
  const expectedPages = [...new Set([...renderedPages, ...carriedPages])]
  if (!samePages(verdict.coveredPages, expectedPages) || !render.pages.every(image => matchesScreenshot(image, image.path))) return
  const bytes = readFileSync(render.path)
  if (visualSha256(bytes) !== render.sha256) return
  const pageCount = presentationPageCount(bytes)
  if (!pageCount || expectedPages.some(page => page > pageCount)) return
  const file = reportFile(sessionDir, render.path)
  const prior = previousReport(file)
  const sameRevision = prior?.sha256 === render.sha256
  const findings = sameRevision ? [...prior.findings, ...verdict.findings].slice(0, 200) : verdict.findings
  const inherited = sameRevision ? prior.coveredPages.slice() : []
  if (!sameRevision && allowLocalScope && prior?.coveredPages.length === pageCount && prior.pageCount === pageCount
    && capture.sha256 === render.sha256 && safeNormalizedPath(capture.path) === normalizedPath(render.path)) {
    for (const page of prior.coveredPages) {
      if (expectedPages.includes(page) || prior.findings.some(finding => finding.page === page)) continue
      const key = String(page)
      const image = capture.pages.find(image => image.page === page)
      const sameScreenshot = Boolean(image && image.sha256 === prior.screenshotDigests?.[key] && matchesScreenshot(image, image.path))
      const sameSlideDigest = Boolean(capture.slideDigests?.[key] && prior.slideDigests?.[key] && capture.slideDigests[key] === prior.slideDigests[key])
      if (sameScreenshot || sameSlideDigest) inherited.push(page)
    }
  }
  const coveredPages = [...new Set([...inherited, ...expectedPages])].sort((a, b) => a - b)
  const screenshotDigests = Object.fromEntries([
    ...inherited.flatMap(page => {
      const sha256 = prior?.screenshotDigests?.[String(page)]
      return sha256 ? [[String(page), sha256] as const] : []
    }),
    ...render.pages.map(image => [String(image.page), image.sha256] as const),
  ])
  const currentSlideDigests = { ...(render.slideDigests ?? {}), ...(capture.slideDigests ?? {}) }
  const inheritedSet = new Set(inherited)
  const slideDigestEntries = coveredPages.flatMap(page => {
    const key = String(page)
    const sha256 = currentSlideDigests[key] ?? (inheritedSet.has(page) ? prior?.slideDigests?.[key] : undefined)
    return sha256 ? [[key, sha256] as const] : []
  })
  const slideDigests = slideDigestEntries.length ? Object.fromEntries(slideDigestEntries) : undefined
  const record: Report = {
    sha256: render.sha256,
    pageCount,
    screenshotDigests,
    ...(slideDigests ? { slideDigests } : {}),
    coveredPages,
    verdict: findings.length ? 'fail' : verdict.verdict,
    findings,
  }
  mkdirSync(join(sessionDir, 'data', 'ppt-visual-verdicts'), { recursive: true })
  writeFileSync(file, JSON.stringify(record))
  return coveredPages.length === pageCount
}

export type PptVisualBlock = {
  reason: 'missing' | 'stale' | 'coverage' | 'failed'
  pages?: number[]
  findings?: Verdict['findings']
}

export function pptVisualBlock(sessionDir: string, path: string): PptVisualBlock | undefined {
  try {
    const report = previousReport(reportFile(sessionDir, path))
    if (!report) return { reason: 'missing' }
    if (report.sha256 !== visualSha256(readFileSync(path))) return { reason: 'stale' }
    if (report.verdict === 'fail' || report.findings.length) {
      return { reason: 'failed', pages: [...new Set(report.findings.map(finding => finding.page))], findings: report.findings }
    }
    const missing = Array.from({ length: report.pageCount }, (_, index) => index + 1).filter(page => !report.coveredPages.includes(page))
    if (missing.length) return { reason: 'coverage', pages: missing }
  } catch { return { reason: 'missing' } }
}

export type DirectReviewOptions = {
  sessionDir?: string
  baseDirs?: readonly string[]
  allowLocalScope?: boolean | ((canonicalPath: string) => boolean)
}

export type DirectReviewOutcome = {
  render: PptVisualVerdictRender
  verdict: Verdict
  carriedPages?: number[]
}

export type DirectReviewDiagnostic =
  | ({ ok: true } & DirectReviewOutcome)
  | { ok: false; reason: string }

export type DirectCoverageStatus = {
  canonicalPath: string
  pageCount: number
  boundRevision: boolean
  hasDelegatedReview: boolean
  /** Pages with direct visual inspection on the exact current file bytes (office_render / Read). */
  directPages: number[]
  /** Unchanged pages cleanly verified earlier in this turn or a prior clean pass. */
  carriedPages: number[]
  /** Union of directPages + carriedPages, sorted ascending. */
  verifiedPages: number[]
  /** Remaining pages in 1..pageCount lacking verified visual inspection. */
  missingPages: number[]
  /** Current, hash-verified screenshots the model can open for missing pages. */
  readableScreenshots: { page: number; path: string }[]
}

export class PptVisualTurn {
  private renders: PptVisualRender[] = []
  private inspected = new Map<string, string>()
  private inspectedScreenshotDigests = new Map<number, Set<string>>()
  private inspectedSlideDigests = new Map<number, Set<string>>()
  private failedScreenshotDigests = new Map<number, Set<string>>()
  private failedSlideDigests = new Map<number, Set<string>>()
  private failedPagesBySha = new Map<string, Set<number>>()
  private pending = new Map<string, { render: PptVisualRender; attachments: string[] }>()
  private delegated = new Set<string>()
  private fullyReviewed = new Set<string>()
  private passedBySha = new Map<string, { canonicalPath: string; reportPath: string }>()
  private pendingDeliveryPaths: string[] = []

  setPendingDeliveryTargets(paths: readonly string[]): void {
    this.pendingDeliveryPaths = [...new Set(paths)]
  }

  pendingDeliveryTargets(): readonly string[] {
    return this.pendingDeliveryPaths
  }

  private noteInspectedPage(page: number, screenshotSha?: string, slideDigest?: string): void {
    if (screenshotSha) {
      let set = this.inspectedScreenshotDigests.get(page)
      if (!set) { set = new Set(); this.inspectedScreenshotDigests.set(page, set) }
      set.add(screenshotSha)
    }
    if (slideDigest) {
      let set = this.inspectedSlideDigests.get(page)
      if (!set) { set = new Set(); this.inspectedSlideDigests.set(page, set) }
      set.add(slideDigest)
    }
  }

  private noteFailedPages(render: PptVisualRender, verdict: Verdict): void {
    let shaPages = this.failedPagesBySha.get(render.sha256)
    if (!shaPages) { shaPages = new Set(); this.failedPagesBySha.set(render.sha256, shaPages) }
    for (const finding of verdict.findings) {
      shaPages.add(finding.page)
      const img = render.pages.find(item => item.page === finding.page)
      if (img) {
        let set = this.failedScreenshotDigests.get(finding.page)
        if (!set) { set = new Set(); this.failedScreenshotDigests.set(finding.page, set) }
        set.add(img.sha256)
      }
      const sd = render.slideDigests?.[String(finding.page)]
      if (sd) {
        let set = this.failedSlideDigests.get(finding.page)
        if (!set) { set = new Set(); this.failedSlideDigests.set(finding.page, set) }
        set.add(sd)
      }
    }
  }

  recordVerdict(
    sessionDir: string,
    render: PptVisualVerdictRender,
    verdict: Verdict,
    allowLocalScope: boolean,
    carriedPages: readonly number[] = [],
  ): void {
    const path = normalizedPath(render.path)
    const local = allowLocalScope || this.fullyReviewed.has(path)
    const fresh = poolRevisionForSha(this.renders, path, render.sha256)
    const capture = fresh ?? render
    if (verdict.findings.length > 0) this.noteFailedPages(capture, verdict)
    const failedPages = new Set(verdict.findings.map(finding => finding.page))
    for (const pageNum of verdict.coveredPages) {
      if (failedPages.has(pageNum)) continue
      const img = capture.pages.find(item => item.page === pageNum)
      this.noteInspectedPage(pageNum, img?.sha256, capture.slideDigests?.[String(pageNum)])
    }
    if (recordVisualVerdict(sessionDir, render, verdict, local, capture, carriedPages)) {
      this.fullyReviewed.add(path)
      if (verdict.verdict === 'pass' && verdict.findings.length === 0) {
        const reportPath = reportFileForCanonical(sessionDir, path)
        const stored = previousReport(reportPath)
        if (stored?.verdict === 'pass' && stored.findings.length === 0 && stored.coveredPages.length === stored.pageCount) {
          this.passedBySha.set(render.sha256, { canonicalPath: path, reportPath })
        }
      }
    }
  }

  /**
   * Propagate a verified passing full-coverage verdict recorded earlier in this
   * turn onto an identical-bytes copy saved at another path (e.g. outputs/ -> Desktop/),
   * even if the temporary source file was already deleted after copying.
   */
  propagatePassingVerdict(sessionDir: string, targetPath: string): boolean {
    try {
      const canonical = normalizedPath(targetPath)
      const bytes = readFileSync(canonical)
      const actualSha = visualSha256(bytes)
      const source = this.passedBySha.get(actualSha)
      if (!source || source.canonicalPath === canonical) return false
      const sourceReport = previousReport(source.reportPath)
      if (!sourceReport || sourceReport.sha256 !== actualSha || sourceReport.verdict !== 'pass'
        || sourceReport.findings.length > 0 || sourceReport.coveredPages.length !== sourceReport.pageCount) return false
      if (presentationPageCount(bytes) !== sourceReport.pageCount) return false
      const dest = reportFileForCanonical(sessionDir, canonical)
      const existingDest = previousReport(dest)
      // Preserve an existing failure report recorded for the destination's current bytes.
      if (existingDest && existingDest.sha256 === actualSha && (existingDest.verdict === 'fail' || existingDest.findings.length > 0)) {
        return false
      }
      mkdirSync(join(sessionDir, 'data', 'ppt-visual-verdicts'), { recursive: true })
      writeFileSync(dest, JSON.stringify(sourceReport))
      this.fullyReviewed.add(canonical)
      return true
    } catch { return false }
  }

  /** Find in-memory fresh render proof (screenshots / slide digests) for the current bytes on disk. */
  freshProofForFile(path: string): { sha256: string; screenshotPages?: PptVisualRender['pages']; slideDigests?: Record<string, string> } | undefined {
    try {
      const canonical = normalizedPath(path)
      const actualSha = visualSha256(readFileSync(canonical))
      const matched = poolRevisionForSha(this.renders, canonical, actualSha)
      if (!matched) return undefined
      return {
        sha256: actualSha,
        screenshotPages: matched.pages,
        ...(matched.slideDigests ? { slideDigests: matched.slideDigests } : {}),
      }
    } catch { return undefined }
  }

  addRender(render: PptVisualRender, shown = false): void {
    this.renders.push(render)
    if (shown) {
      for (const page of render.pages) {
        this.inspected.set(safeNormalizedPath(page.path), page.sha256)
        this.noteInspectedPage(page.page, page.sha256, render.slideDigests?.[String(page.page)])
      }
    }
  }

  noteRead(path: string, baseDirs: readonly string[] = []): void {
    const file = resolveCandidatePath(path, baseDirs)
    if (!file) return
    try {
      const actual = visualSha256(readFileSync(file))
      for (const render of this.renders) {
        const image = render.pages.find(candidate => safeNormalizedPath(candidate.path) === file && candidate.sha256 === actual)
        if (!image) continue
        this.inspected.set(file, image.sha256)
        this.noteInspectedPage(image.page, image.sha256, render.slideDigests?.[String(image.page)])
      }
    } catch { /* Cannot bind the Read result to a known render. */ }
  }

  beginReview(id: string, input: Record<string, unknown>, baseDirs: readonly string[] = []): void {
    const request = z.object({ path: z.string(), pages: z.array(page).nonempty() }).safeParse(input.pptReview)
    const attachments = attachmentSchema.safeParse(input.attachments)
    if (!request.success || !attachments.success) return
    const paths = attachments.data.map(item => typeof item === 'string' ? item : item.path)
    const render = reviewRender(this.renders, request.data.path, request.data.pages, paths, baseDirs)
    if (render) {
      this.delegated.add(render.sha256)
      this.pending.set(id, { render, attachments: paths })
    }
  }

  inferReview(input: Record<string, unknown>): {
    render: PptVisualRender
    finish: (text: string) => { render: PptVisualRender; verdict: Verdict } | undefined
  } | undefined {
    const attachments = attachmentSchema.safeParse(input.attachments)
    if (!attachments.success) return
    try {
      const paths = attachments.data.map(item => normalizedPath(typeof item === 'string' ? item : item.path))
      const seenShas = new Set<string>()
      for (const candidate of renderRevisions(this.renders)) {
        if (seenShas.has(candidate.sha256)) continue
        let livePath: string | undefined
        try {
          const canonical = normalizedPath(candidate.path)
          if (visualSha256(readFileSync(canonical)) === candidate.sha256) livePath = canonical
        } catch { /* Look for another live copy sharing this exact file hash. */ }
        if (!livePath) continue
        seenShas.add(candidate.sha256)
        const pooled = poolRevisionForSha(this.renders, livePath, candidate.sha256)
        if (!pooled) continue
        const pages = paths.map(path => pooled.pages.find(image => matchesScreenshot(image, path))?.page)
        if (!pages.every(page => page !== undefined)) continue
        const render = reviewRender([pooled], livePath, pages, paths)
        if (!render || visualSha256(readFileSync(render.path)) !== render.sha256) continue
        this.delegated.add(render.sha256)
        return {
          render,
          finish: text => {
            const verdict = readVisualVerdict(text)
            if (verdict && reviewRender([render], render.path, pages, paths)) return { render, verdict }
          },
        }
      }
    } catch { /* Attachments not bound to a current render remain generic queries. */ }
  }

  finishReview(id: string, text: string): { render: PptVisualRender; verdict: Verdict } | undefined {
    const pending = this.pending.get(id)
    this.pending.delete(id)
    const verdict = readVisualVerdict(text)
    if (!pending || !verdict) return
    const { render, attachments } = pending
    if (reviewRender([render], render.path, render.pages.map(image => image.page), attachments)) return { render, verdict }
  }

  private isKnownFailedPage(
    pageNum: number,
    boundSha256: string,
    img?: PptVisualRender['pages'][number],
    slideDigest?: string,
    priorReport?: Report,
  ): boolean {
    if (this.failedPagesBySha.get(boundSha256)?.has(pageNum)) return true
    if (img && this.failedScreenshotDigests.get(pageNum)?.has(img.sha256)) return true
    if (slideDigest && this.failedSlideDigests.get(pageNum)?.has(slideDigest)) return true
    if (priorReport?.findings.some(finding => finding.page === pageNum)) {
      const key = String(pageNum)
      const priorShot = priorReport.screenshotDigests?.[key]
      const priorSlide = priorReport.slideDigests?.[key]
      const shotUnchanged = Boolean(img && priorShot && priorShot === img.sha256)
      const slideUnchanged = Boolean(slideDigest && priorSlide && priorSlide === slideDigest)
      const cannotProveChanged = (!priorShot || !img) && (!priorSlide || !slideDigest)
      if (shotUnchanged || slideUnchanged || cannotProveChanged) return true
    }
    return false
  }

  private evaluateDirectPage(
    pageNum: number,
    boundLatest: PptVisualRender,
    priorClean: Report | undefined,
    options: { requireClean?: boolean; priorReport?: Report } = {},
  ): { kind: 'direct'; image: PptVisualRender['pages'][number] } | { kind: 'carried' } | { kind: 'uninspected'; image?: PptVisualRender['pages'][number] } {
    const key = String(pageNum)
    const directImg = boundLatest.pages.find(image =>
      image.page === pageNum
      && this.inspected.get(safeNormalizedPath(image.path)) === image.sha256
      && matchesScreenshot(image, image.path))
    const freshImg = directImg ?? boundLatest.pages.find(image => image.page === pageNum && matchesScreenshot(image, image.path))
    const freshSlideDigest = boundLatest.slideDigests?.[key]
    if (options.requireClean && this.isKnownFailedPage(pageNum, boundLatest.sha256, freshImg, freshSlideDigest, options.priorReport)) {
      return { kind: 'uninspected', image: freshImg }
    }
    if (directImg) return { kind: 'direct', image: directImg }
    // Carry forward unchanged pages when the latest revision provides fresh
    // verified proof (either a fresh identical PNG on disk or an identical
    // rendered slide DOM digest from office_render) matching an already
    // inspected clean page from earlier in this turn or a prior clean pass.
    const inspectedSameShot = Boolean(
      freshImg
      && this.inspectedScreenshotDigests.get(pageNum)?.has(freshImg.sha256)
      && !this.failedScreenshotDigests.get(pageNum)?.has(freshImg.sha256),
    )
    const inspectedSameSlide = Boolean(
      freshSlideDigest
      && this.inspectedSlideDigests.get(pageNum)?.has(freshSlideDigest)
      && !this.failedSlideDigests.get(pageNum)?.has(freshSlideDigest),
    )
    const priorHasCleanPage = Boolean(priorClean && !priorClean.findings.some(finding => finding.page === pageNum))
    const priorSameShot = Boolean(
      priorHasCleanPage && freshImg && priorClean?.screenshotDigests?.[key] === freshImg.sha256,
    )
    const priorSameSlide = Boolean(
      priorHasCleanPage && freshSlideDigest && priorClean?.slideDigests?.[key] === freshSlideDigest,
    )
    if (inspectedSameShot || priorSameShot) return { kind: 'direct', image: freshImg! }
    if (inspectedSameSlide || priorSameSlide) return { kind: 'carried' }
    return { kind: 'uninspected', image: freshImg }
  }

  private resolvePriorReports(canonical: string, pageCount: number, options: DirectReviewOptions): { priorRaw?: Report; priorClean?: Report } {
    const priorRaw = options.sessionDir ? previousReport(reportFileForCanonical(options.sessionDir, canonical)) : undefined
    const allowLocal = typeof options.allowLocalScope === 'function'
      ? options.allowLocalScope(canonical)
      : Boolean(options.allowLocalScope)
    const priorClean = (allowLocal || this.fullyReviewed.has(canonical))
      && priorRaw && priorRaw.coveredPages.length === pageCount && priorRaw.pageCount === pageCount
      ? priorRaw
      : undefined
    return { priorRaw, priorClean }
  }

  /**
   * Inspect how much verified direct visual coverage this turn already holds
   * for the exact bytes currently saved at `path`, without mutating any verdicts.
   */
  directCoverageForFile(path: string, options: DirectReviewOptions = {}): DirectCoverageStatus | undefined {
    const canonical = resolveCandidatePath(path, options.baseDirs)
    if (!canonical) return undefined
    try {
      const bytes = readFileSync(canonical)
      const actualSha = visualSha256(bytes)
      const pageCount = presentationPageCount(bytes)
      if (!pageCount) return undefined
      const boundLatest = poolRevisionForSha(this.renders, canonical, actualSha)
      if (!boundLatest) {
        return {
          canonicalPath: canonical,
          pageCount,
          boundRevision: false,
          hasDelegatedReview: false,
          directPages: [],
          carriedPages: [],
          verifiedPages: [],
          missingPages: Array.from({ length: pageCount }, (_, i) => i + 1),
          readableScreenshots: [],
        }
      }
      const { priorRaw, priorClean } = this.resolvePriorReports(canonical, pageCount, options)
      const directPages: number[] = []
      const carriedPages: number[] = []
      const missingPages: number[] = []
      const readableScreenshots: DirectCoverageStatus['readableScreenshots'] = []
      for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
        const state = this.evaluateDirectPage(pageNum, boundLatest, priorClean, { requireClean: true, priorReport: priorRaw })
        if (state.kind === 'direct') directPages.push(pageNum)
        else if (state.kind === 'carried') carriedPages.push(pageNum)
        else {
          missingPages.push(pageNum)
          if (state.image) readableScreenshots.push({ page: pageNum, path: state.image.path })
        }
      }
      const verifiedPages = [...new Set([...directPages, ...carriedPages])].sort((a, b) => a - b)
      return {
        canonicalPath: canonical,
        pageCount,
        boundRevision: true,
        hasDelegatedReview: this.delegated.has(boundLatest.sha256),
        directPages,
        carriedPages,
        verifiedPages,
        missingPages,
        readableScreenshots,
      }
    } catch { return undefined }
  }

  inspectDirectReview(text: string, options: DirectReviewOptions = {}): DirectReviewDiagnostic {
    const packet = parseJsonBlock(text) as { path?: string } | undefined
    const verdict = readVisualVerdict(text)
    if (!verdict || typeof packet?.path !== 'string') return { ok: false, reason: 'invalid_packet' }
    const canonical = resolveCandidatePath(packet.path, options.baseDirs)
    if (!canonical) return { ok: false, reason: 'path_not_found' }
    try {
      const bytes = readFileSync(canonical)
      const actualSha = visualSha256(bytes)
      const pageCount = presentationPageCount(bytes)
      if (!pageCount) return { ok: false, reason: 'invalid_pptx' }
      const boundLatest = poolRevisionForSha(this.renders, canonical, actualSha)
      if (!boundLatest) {
        const hasOlder = renderRevisions(this.renders).some(render => render.path === canonical)
        return { ok: false, reason: hasOlder ? 'stale_render' : 'no_matching_render' }
      }
      if (this.delegated.has(boundLatest.sha256)) return { ok: false, reason: 'delegated_review_exists' }
      const { priorRaw, priorClean } = this.resolvePriorReports(canonical, pageCount, options)
      const isCleanPass = verdict.verdict === 'pass' && verdict.findings.length === 0
      const directPages: PptVisualRender['pages'][number][] = []
      const carriedPages: number[] = []
      const uninspected: number[] = []
      for (const pageNum of verdict.coveredPages) {
        const state = this.evaluateDirectPage(pageNum, boundLatest, priorClean, {
          requireClean: isCleanPass,
          priorReport: priorRaw,
        })
        if (state.kind === 'direct') directPages.push(state.image)
        else if (state.kind === 'carried') carriedPages.push(pageNum)
        else uninspected.push(pageNum)
      }
      if (uninspected.length > 0) return { ok: false, reason: `uninspected_pages:${uninspected.join(',')}` }
      const effectiveCovered = new Set(verdict.coveredPages)
      // When a passing direct review lists only the re-inspected changed pages
      // (e.g. pages [8, 11, 12] after fixing defects from an earlier full pass),
      // automatically carry forward remaining slides that have fresh verified
      // clean proof (excluding any page with known unresolved defects).
      if (isCleanPass) {
        for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
          if (effectiveCovered.has(pageNum)) continue
          const state = this.evaluateDirectPage(pageNum, boundLatest, priorClean, {
            requireClean: true,
            priorReport: priorRaw,
          })
          if (state.kind === 'direct') {
            directPages.push(state.image)
            effectiveCovered.add(pageNum)
          } else if (state.kind === 'carried') {
            carriedPages.push(pageNum)
            effectiveCovered.add(pageNum)
          }
        }
      }
      const coveredPages = [...effectiveCovered].sort((a, b) => a - b)
      return {
        ok: true,
        render: { ...boundLatest, pages: directPages },
        verdict: { ...verdict, coveredPages },
        ...(carriedPages.length ? { carriedPages } : {}),
      }
    } catch { return { ok: false, reason: 'read_error' } }
  }

  directReview(text: string, options: DirectReviewOptions = {}): DirectReviewOutcome | undefined {
    const outcome = this.inspectDirectReview(text, options)
    return outcome.ok ? { render: outcome.render, verdict: outcome.verdict, carriedPages: outcome.carriedPages } : undefined
  }
}

const PPT_G4_OPEN_TAG = '<ppt_g4>'
const PPT_G4_CLOSE_TAG = '</ppt_g4>'

/**
 * Incrementally strips `<ppt_g4>...</ppt_g4>` blocks from streamed `text_delta`
 * chunks before forwarding to the renderer, so hidden G4 JSON packets never
 * flash in the live stream or leave orphaned streaming bubbles on tag-only turns.
 */
export class PptG4StreamFilter {
  private insideTag = false
  private pending = ''
  private emittedVisible = false

  push(chunk: string): string {
    if (!chunk) return ''
    let out = ''
    let data = this.pending + chunk
    this.pending = ''

    while (data.length > 0) {
      if (this.insideTag) {
        const closeIdx = data.indexOf(PPT_G4_CLOSE_TAG)
        if (closeIdx !== -1) {
          data = data.slice(closeIdx + PPT_G4_CLOSE_TAG.length)
          this.insideTag = false
          continue
        }
        // Keep only the longest suffix that could start `</ppt_g4>`.
        this.pending = trailingPrefix(data, PPT_G4_CLOSE_TAG)
        break
      }

      const openIdx = data.indexOf(PPT_G4_OPEN_TAG)
      if (openIdx !== -1) {
        if (openIdx > 0) {
          out += data.slice(0, openIdx)
          this.emittedVisible = true
        }
        data = data.slice(openIdx + PPT_G4_OPEN_TAG.length)
        this.insideTag = true
        continue
      }

      const partial = trailingPrefix(data, PPT_G4_OPEN_TAG)
      const safeLen = data.length - partial.length
      if (safeLen > 0) {
        out += data.slice(0, safeLen)
        this.emittedVisible = true
      }
      this.pending = partial
      break
    }

    return out
  }

  hasEmittedVisible(): boolean {
    return this.emittedVisible
  }
}

function trailingPrefix(text: string, needle: string): string {
  const maxCheck = Math.min(text.length, needle.length - 1)
  for (let len = maxCheck; len > 0; len--) {
    if (text.endsWith(needle.slice(0, len))) return text.slice(text.length - len)
  }
  return ''
}
