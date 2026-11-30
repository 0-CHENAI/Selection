import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import {
  PptG4StreamFilter,
  PptVisualTurn,
  carryUnchangedVisualVerdict,
  hasCleanSlideDigestBaseline,
  pptVisualBlock,
  readPendingPptVisualBlocks,
  readVisualVerdict,
  recordVisualVerdict,
  saveLastPptVisualBlocks,
  visualSha256,
  type PptVisualRender,
} from './ppt-visual-verdict'

const ns = 'http://schemas.openxmlformats.org'
function visualTestPptx(second = '<slide/>', master = '<master/>'): Uint8Array {
  return zipSync({
    'ppt/presentation.xml': strToU8(`<p:presentation xmlns:p="${ns}/presentationml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><p:sldIdLst><p:sldId r:id="r1"/><p:sldId r:id="r2"/></p:sldIdLst></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="r1" Target="slides/slide1.xml"/><Relationship Id="r2" Target="slides/slide2.xml"/></Relationships>`),
    'ppt/slides/slide1.xml': strToU8('<slide/>'),
    'ppt/slides/slide2.xml': strToU8(second),
    'ppt/slideMasters/slideMaster1.xml': strToU8(master),
  })
}

describe('G4 outcome bound to the final PowerPoint', () => {
  let root: string
  let path: string
  let render: PptVisualRender
  const pass = { coveredPages: [1, 2], verdict: 'pass', findings: [] } as const
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'selection-ppt-verdict-'))
    path = join(root, 'test.pptx')
    writeFileSync(path, visualTestPptx())
    const pages = [1, 2].map(page => {
      const path = join(root, `slide-${page}.png`)
      const image = strToU8(`screenshot ${page}`)
      writeFileSync(path, image)
      return { page, path, sha256: visualSha256(image) }
    })
    render = { path, sha256: visualSha256(readFileSync(path)), pages }
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('requires a real recorded result, not screenshot presence', () => {
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'missing' })
    const visual = new PptVisualTurn()
    visual.addRender(render)
    expect(visual.directReview(JSON.stringify({ path, ...pass }))).toBeUndefined()
  })

  it('accepts the structured result of the existing image reviewer', () => {
    const visual = new PptVisualTurn()
    visual.addRender(render)
    visual.beginReview('review', { pptReview: { path, pages: [1, 2] }, attachments: render.pages.map(image => image.path) })
    const result = visual.finishReview('review', JSON.stringify(pass))!
    recordVisualVerdict(root, result.render, result.verdict)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it('recognizes later reviews of the rendered slides without an explicit PPT marker', () => {
    const visual = new PptVisualTurn()
    visual.addRender(render)
    recordVisualVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!)
    const review = visual.inferReview({ attachments: [{ path: render.pages[1]!.path }] })!
    expect(review.render.pages.map(image => image.page)).toEqual([2])
    const findings = [{ page: 2, issue: 'The table header is misaligned.' }]
    const result = review.finish(JSON.stringify({ verdict: 'fail', coveredPages: [2], findings }))!
    recordVisualVerdict(root, result.render, result.verdict)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'failed', pages: [2], findings })
    writeFileSync(render.pages[1]!.path, 'unrelated image')
    expect(visual.inferReview({ attachments: [render.pages[1]!.path] })).toBeUndefined()
  })

  it.each([true, false])('binds attached pages from separate render batches (explicit: %s)', explicit => {
    const visual = new PptVisualTurn()
    for (const image of render.pages) visual.addRender({ ...render, pages: [image] })
    const attachments = render.pages.map(image => image.path)
    if (explicit) visual.beginReview('review', { pptReview: { path, pages: [1, 2] }, attachments })
    const text = JSON.stringify(pass)
    const result = explicit ? visual.finishReview('review', text) : visual.inferReview({ attachments })?.finish(text)
    expect(result).toBeDefined()
    recordVisualVerdict(root, result!.render, result!.verdict)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it('never assembles review attachments across different saved deck fingerprints', () => {
    const visual = new PptVisualTurn()
    visual.addRender({ ...render, pages: [render.pages[0]!] })
    writeFileSync(path, visualTestPptx('<slide>changed</slide>'))
    visual.addRender({ ...render, sha256: visualSha256(readFileSync(path)), pages: [render.pages[1]!] })
    const attachments = render.pages.map(image => image.path)
    visual.beginReview('review', { pptReview: { path, pages: [1, 2] }, attachments })
    expect(visual.finishReview('review', JSON.stringify(pass))).toBeUndefined()
    expect(visual.inferReview({ attachments })).toBeUndefined()
  })

  it('reports failed pages and cannot be overridden by a pass on the same bytes', () => {
    const finding = { page: 2, issue: 'The header does not align with the table.' }
    const review = readVisualVerdict(JSON.stringify({ ...pass, findings: [finding] }))!
    recordVisualVerdict(root, render, review)
    recordVisualVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'failed', pages: [2], findings: [finding] })
  })

  it('invalidates an earlier pass after the deck changes', () => {
    recordVisualVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!)
    writeFileSync(path, visualTestPptx('<slide>changed</slide>'))
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'stale' })
  })

  it('does not accept a partial review for a new deck', () => {
    recordVisualVerdict(root, { ...render, pages: [render.pages[0]!] }, { coveredPages: [1], verdict: 'pass', findings: [] })
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'coverage', pages: [2] })
  })

  it('keeps clean unchanged coverage when a local edit rewrites shared XML', () => {
    recordVisualVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!)
    writeFileSync(path, visualTestPptx('<slide>changed</slide>', '<master />'))
    const pages = render.pages.map(image => {
      const path = join(root, `revised-${image.page}.png`)
      const bytes = image.page === 1 ? readFileSync(image.path) : strToU8('updated screenshot')
      writeFileSync(path, bytes)
      return { ...image, path, sha256: visualSha256(bytes) }
    })
    const revised = { ...render, sha256: visualSha256(readFileSync(path)), pages }
    const visual = new PptVisualTurn()
    visual.addRender(render)
    for (const image of revised.pages) visual.addRender({ ...revised, pages: [image] })
    visual.recordVerdict(root, { ...revised, pages: [revised.pages[1]!] },
      { coveredPages: [2], verdict: 'pass', findings: [] }, true)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it.each(['changed', 'tampered', 'missing'] as const)('requires fresh identical screenshots before carrying coverage (%s)', scenario => {
    const visual = new PptVisualTurn()
    visual.addRender(render)
    visual.recordVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!, false)
    writeFileSync(path, visualTestPptx('<slide>changed</slide>'))
    const reviewed = render.pages[1]!
    const current = { ...render.pages[0]! }
    if (scenario !== 'missing') {
      writeFileSync(current.path, 'different rendering')
      if (scenario === 'changed') current.sha256 = visualSha256(readFileSync(current.path))
    }
    const revised = { ...render, sha256: visualSha256(readFileSync(path)), pages: [reviewed] }
    visual.addRender({ ...revised, pages: scenario === 'missing' ? [reviewed] : [current, reviewed] })
    visual.recordVerdict(root, revised, { coveredPages: [2], verdict: 'pass', findings: [] }, true)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'coverage', pages: [1] })
  })

  it('keeps only clean unchanged coverage from a failed full review', () => {
    const visual = new PptVisualTurn()
    const finding = { page: 2, issue: 'The header does not align with the table.' }
    visual.recordVerdict(root, render, { ...readVisualVerdict(JSON.stringify(pass))!, verdict: 'fail', findings: [finding] }, false)
    writeFileSync(path, visualTestPptx('<slide>repaired</slide>'))
    const revised = { ...render, sha256: visualSha256(readFileSync(path)) }
    visual.addRender(revised)
    visual.recordVerdict(root, { ...revised, pages: [render.pages[1]!] },
      { coveredPages: [2], verdict: 'pass', findings: [] }, false)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it('requires rechecking a finding even when its page bytes did not change', () => {
    const finding = { page: 1, issue: 'An unresolved overlap.' }
    recordVisualVerdict(root, render, { ...readVisualVerdict(JSON.stringify(pass))!, verdict: 'fail', findings: [finding] })
    writeFileSync(path, visualTestPptx('<slide>different</slide>'))
    const revised = { ...render, sha256: visualSha256(readFileSync(path)) }
    recordVisualVerdict(root, { ...revised, pages: [render.pages[1]!] },
      { coveredPages: [2], verdict: 'pass', findings: [] }, true, revised)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'coverage', pages: [1] })
  })

  it('supports the desktop model recording images already returned by office_render', () => {
    const visual = new PptVisualTurn()
    for (const image of render.pages) visual.addRender({ ...render, pages: [image] }, true)
    const result = visual.directReview(JSON.stringify({ path, ...pass }))!
    recordVisualVerdict(root, result.render, result.verdict)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it('accepts fenced JSON and cross-path copies after the temp render path is deleted', () => {
    const tempPath = join(root, 'outputs-copy.pptx')
    const desktopPath = join(root, 'desktop-final.pptx')
    const bytes = readFileSync(path)
    writeFileSync(tempPath, bytes)
    const visual = new PptVisualTurn()
    const tempRender: PptVisualRender = {
      path: tempPath,
      sha256: visualSha256(bytes),
      pages: render.pages,
      slideDigests: { '1': visualSha256(strToU8('s1')), '2': visualSha256(strToU8('s2')) },
    }
    visual.addRender(tempRender, true)
    writeFileSync(desktopPath, bytes)
    rmSync(tempPath)

    const fenced = '```json\n' + JSON.stringify({ path: 'desktop-final.pptx', ...pass }) + '\n```'
    const result = visual.inspectDirectReview(fenced, { sessionDir: root, baseDirs: [root] })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.reason)
    visual.recordVerdict(root, result.render, result.verdict, false, result.carriedPages)
    expect(pptVisualBlock(root, desktopPath)).toBeUndefined()
  })

  it('propagates a same-turn passing verdict to an identical-bytes copy even after the reviewed temp file is deleted', () => {
    const tempPath = join(root, 'temp-reviewed.pptx')
    const desktopPath = join(root, 'desktop-propagated.pptx')
    const bytes = readFileSync(path)
    writeFileSync(tempPath, bytes)
    const visual = new PptVisualTurn()
    const tempRender: PptVisualRender = { ...render, path: tempPath, sha256: visualSha256(bytes) }
    visual.addRender(tempRender)
    visual.beginReview('review', { pptReview: { path: tempPath, pages: [1, 2] }, attachments: render.pages.map(image => image.path) })
    const reviewed = visual.finishReview('review', JSON.stringify(pass))!
    visual.recordVerdict(root, reviewed.render, reviewed.verdict, false)
    writeFileSync(desktopPath, bytes)
    rmSync(tempPath)
    expect(pptVisualBlock(root, desktopPath)).toEqual({ reason: 'missing' })
    expect(visual.propagatePassingVerdict(root, desktopPath)).toBe(true)
    expect(pptVisualBlock(root, desktopPath)).toBeUndefined()

    // Never overwrite an existing failure report recorded for the destination's current bytes.
    const failedDest = join(root, 'failed-dest.pptx')
    writeFileSync(failedDest, bytes)
    const finding = { page: 2, issue: 'Misaligned header' }
    recordVisualVerdict(root, { ...render, path: failedDest, sha256: visualSha256(bytes) },
      { coveredPages: [1, 2], verdict: 'fail', findings: [finding] })
    expect(visual.propagatePassingVerdict(root, failedDest)).toBe(false)
    expect(pptVisualBlock(root, failedDest)).toEqual({ reason: 'failed', pages: [2], findings: [finding] })
  })

  it('pools screenshot batches across byte-identical copies for direct, delegated, and inferred reviews', () => {
    const draftPath = join(root, 'draft-split.pptx')
    const finalPath = join(root, 'final-split.pptx')
    const bytes = readFileSync(path)
    const sha = visualSha256(bytes)
    writeFileSync(draftPath, bytes)
    writeFileSync(finalPath, bytes)

    // Direct review: slide 1 rendered/read on draftPath (then deleted), slide 2 on finalPath
    const directVisual = new PptVisualTurn()
    directVisual.addRender({ path: draftPath, sha256: sha, pages: [render.pages[0]!] })
    directVisual.noteRead(render.pages[0]!.path)
    rmSync(draftPath)
    directVisual.addRender({ path: finalPath, sha256: sha, pages: [render.pages[1]!] })
    directVisual.noteRead(render.pages[1]!.path)
    const directResult = directVisual.inspectDirectReview(JSON.stringify({ path: finalPath, ...pass }), { sessionDir: root })
    expect(directResult.ok).toBe(true)
    if (!directResult.ok) throw new Error(directResult.reason)
    directVisual.recordVerdict(root, directResult.render, directResult.verdict, false, directResult.carriedPages)
    expect(pptVisualBlock(root, finalPath)).toBeUndefined()

    // Delegated + inferred reviews also pool across byte-identical copies
    const delegatedVisual = new PptVisualTurn()
    delegatedVisual.addRender({ path: draftPath, sha256: sha, pages: [render.pages[0]!] })
    delegatedVisual.addRender({ path: finalPath, sha256: sha, pages: [render.pages[1]!] })
    const attachments = render.pages.map(image => image.path)
    delegatedVisual.beginReview('split-review', { pptReview: { path: finalPath, pages: [1, 2] }, attachments })
    expect(delegatedVisual.finishReview('split-review', JSON.stringify(pass))).toBeDefined()

    const inferredVisual = new PptVisualTurn()
    inferredVisual.addRender({ path: draftPath, sha256: sha, pages: [render.pages[0]!] })
    inferredVisual.addRender({ path: finalPath, sha256: sha, pages: [render.pages[1]!] })
    const inferred = inferredVisual.inferReview({ attachments })
    expect(inferred?.finish(JSON.stringify(pass))).toBeDefined()
  })

  it('allows single-turn multi-revision desktop self-repair when unchanged pages keep identical slide digests', () => {
    const d1 = visualSha256(strToU8('slide-1-v1'))
    const d2v1 = visualSha256(strToU8('slide-2-v1'))
    const d2v2 = visualSha256(strToU8('slide-2-v2'))
    const visual = new PptVisualTurn()
    // Rev 1: inspected all pages 1 and 2 via office_render
    visual.addRender({ ...render, slideDigests: { '1': d1, '2': d2v1 } }, true)

    // Rev 2: modified slide 2 only; model inspects ONLY slide 2 via office_render
    writeFileSync(path, visualTestPptx('<slide>repaired</slide>'))
    const rev2Sha = visualSha256(readFileSync(path))
    const rev2Img2 = join(root, 'slide-2-rev2.png')
    const rev2Bytes2 = strToU8('screenshot 2 rev2')
    writeFileSync(rev2Img2, rev2Bytes2)

    // If model edited slide 2 WITHOUT inspecting slide 2 on Rev 2, directReview must reject it
    const visualUnchecked = new PptVisualTurn()
    visualUnchecked.addRender({ ...render, slideDigests: { '1': d1, '2': d2v1 } }, true)
    visualUnchecked.addRender({
      path,
      sha256: rev2Sha,
      pages: [render.pages[0]!],
      slideDigests: { '1': d1, '2': d2v2 },
    }, true)
    expect(visualUnchecked.inspectDirectReview(JSON.stringify({ path, ...pass }), { sessionDir: root }))
      .toEqual({ ok: false, reason: 'uninspected_pages:2' })

    // When model DOES inspect changed slide 2 on Rev 2, unchanged slide 1 carries forward cleanly
    visual.addRender({
      path,
      sha256: rev2Sha,
      pages: [{ page: 2, path: rev2Img2, sha256: visualSha256(rev2Bytes2) }],
      slideDigests: { '1': d1, '2': d2v2 },
    }, true)
    const outcome = visual.inspectDirectReview(JSON.stringify({ path, ...pass }), { sessionDir: root })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error(outcome.reason)
    expect(outcome.carriedPages).toEqual([1])
    visual.recordVerdict(root, outcome.render, outcome.verdict, false, outcome.carriedPages)
    expect(pptVisualBlock(root, path)).toBeUndefined()
    expect(hasCleanSlideDigestBaseline(root, path)).toBe(true)
  })

  it('never carries forward a page whose inspected slide digest had an unresolved failure', () => {
    const d1 = visualSha256(strToU8('slide-1'))
    const d2 = visualSha256(strToU8('slide-2-broken'))
    const visual = new PptVisualTurn()
    const rev1: PptVisualRender = { ...render, slideDigests: { '1': d1, '2': d2 } }
    visual.addRender(rev1, true)
    visual.recordVerdict(root, rev1, { coveredPages: [1, 2], verdict: 'fail', findings: [{ page: 2, issue: 'Overlap' }] }, false)

    writeFileSync(path, visualTestPptx('<slide>still-broken</slide>'))
    const rev2Sha = visualSha256(readFileSync(path))
    visual.addRender({
      path,
      sha256: rev2Sha,
      pages: [render.pages[0]!],
      slideDigests: { '1': d1, '2': d2 },
    }, true)
    expect(visual.inspectDirectReview(JSON.stringify({ path, ...pass }), { sessionDir: root, allowLocalScope: true }))
      .toEqual({ ok: false, reason: 'uninspected_pages:2' })
  })

  it('carries forward a clean verdict on visually identical edits (e.g. speaker notes) only when every slide digest and file hash match', () => {
    const d1 = visualSha256(strToU8('slide-1'))
    const d2 = visualSha256(strToU8('slide-2'))
    const rev1: PptVisualRender = { ...render, slideDigests: { '1': d1, '2': d2 } }
    recordVisualVerdict(root, rev1, readVisualVerdict(JSON.stringify(pass))!)
    expect(pptVisualBlock(root, path)).toBeUndefined()

    // Modify file bytes (e.g. speaker notes added) -> stale until proven identical
    writeFileSync(path, visualTestPptx('<slide/>', '<master />'))
    const rev2Sha = visualSha256(readFileSync(path))
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'stale' })

    // If the file changed again after proof capture (TOCTOU hash mismatch), carry-forward must refuse
    expect(carryUnchangedVisualVerdict(root, path, {
      sha256: visualSha256(strToU8('older-snapshot-bytes')),
      slideDigests: { '1': d1, '2': d2 },
    })).toBe(false)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'stale' })

    // If any slide digest differs, carry-forward must refuse
    expect(carryUnchangedVisualVerdict(root, path, {
      sha256: rev2Sha,
      slideDigests: { '1': d1, '2': visualSha256(strToU8('slide-2-modified')) },
    })).toBe(false)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'stale' })

    // When both the proof hash and every slide digest match 100%, carry-forward passes
    expect(carryUnchangedVisualVerdict(root, path, { sha256: rev2Sha, slideDigests: { '1': d1, '2': d2 } })).toBe(true)
    expect(pptVisualBlock(root, path)).toBeUndefined()
  })

  it('persists pending G4 delivery blockers and clears them once resolved or deleted', () => {
    const vanished = join(root, 'vanished.pptx')
    writeFileSync(vanished, readFileSync(path))
    saveLastPptVisualBlocks(root, [
      { path, reason: 'missing', detail: 'no_matching_render' },
      { path: vanished, reason: 'missing' },
    ])
    rmSync(vanished)
    expect(readPendingPptVisualBlocks(root)).toEqual([
      { path, reason: 'missing', detail: 'no_matching_render' },
    ])
    recordVisualVerdict(root, render, readVisualVerdict(JSON.stringify(pass))!)
    expect(readPendingPptVisualBlocks(root)).toEqual([])
  })

  it('auto-carries unchanged cleanly-inspected pages when a passing <ppt_g4> only lists re-inspected changed pages', () => {
    const d1 = visualSha256(strToU8('slide-1-unchanged'))
    const d2v1 = visualSha256(strToU8('slide-2-v1'))
    const d2v2 = visualSha256(strToU8('slide-2-v2'))
    const final1 = join(root, 'final.pptx')
    const final2 = join(root, 'final2.pptx')
    const desktop = join(root, 'desktop-final.pptx')
    const bytes1 = visualTestPptx('<slide>v1</slide>')
    const bytes2 = visualTestPptx('<slide>v2</slide>')
    writeFileSync(final1, bytes1)
    writeFileSync(final2, bytes2)
    writeFileSync(desktop, bytes2)
    const rev2Img2 = join(root, 'final2-slide-2.png')
    const rev2Img2Bytes = strToU8('final2 screenshot 2')
    writeFileSync(rev2Img2, rev2Img2Bytes)

    const visual = new PptVisualTurn()
    // Round 1: full inspection on final.pptx (pages 1 & 2)
    visual.addRender({
      path: final1,
      sha256: visualSha256(bytes1),
      pages: render.pages,
      slideDigests: { '1': d1, '2': d2v1 },
    }, true)
    // Round 2: only re-render changed page 2 on final2.pptx (page 1 digest unchanged)
    visual.addRender({
      path: final2,
      sha256: visualSha256(bytes2),
      pages: [{ page: 2, path: rev2Img2, sha256: visualSha256(rev2Img2Bytes) }],
      slideDigests: { '1': d1, '2': d2v2 },
    }, true)

    // directCoverageForFile sees full verified coverage on the Desktop copy (byte-identical to final2.pptx)
    const coverage = visual.directCoverageForFile(desktop, { sessionDir: root })
    expect(coverage).toMatchObject({
      boundRevision: true,
      hasDelegatedReview: false,
      directPages: [2],
      carriedPages: [1],
      verifiedPages: [1, 2],
      missingPages: [],
    })

    // Model emits <ppt_g4> listing only the re-inspected page [2] (plus angle-bracket path) -> auto-carries clean unchanged page 1
    const outcome = visual.inspectDirectReview(JSON.stringify({
      path: `<${desktop}>`,
      coveredPages: [2],
      verdict: 'pass',
      findings: [],
    }), { sessionDir: root })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error(outcome.reason)
    expect(outcome.verdict.coveredPages).toEqual([1, 2])
    expect(outcome.carriedPages).toEqual([1])
    visual.recordVerdict(root, outcome.render, outcome.verdict, false, outcome.carriedPages)
    expect(pptVisualBlock(root, desktop)).toBeUndefined()
  })

  it('never auto-carries an omitted page whose slide digest changed without re-inspection', () => {
    const d1v1 = visualSha256(strToU8('slide-1-v1'))
    const d1v2 = visualSha256(strToU8('slide-1-modified'))
    const d2v1 = visualSha256(strToU8('slide-2-v1'))
    const d2v2 = visualSha256(strToU8('slide-2-v2'))
    const bytes2 = visualTestPptx('<slide>v2</slide>')
    const final2 = join(root, 'final2-drift.pptx')
    writeFileSync(final2, bytes2)
    const rev2Img2 = join(root, 'final2-drift-2.png')
    const rev2Img2Bytes = strToU8('final2 drift screenshot 2')
    writeFileSync(rev2Img2, rev2Img2Bytes)

    const visual = new PptVisualTurn()
    visual.addRender({ ...render, slideDigests: { '1': d1v1, '2': d2v1 } }, true)
    visual.addRender({
      path: final2,
      sha256: visualSha256(bytes2),
      pages: [{ page: 2, path: rev2Img2, sha256: visualSha256(rev2Img2Bytes) }],
      slideDigests: { '1': d1v2, '2': d2v2 },
    }, true)

    const coverage = visual.directCoverageForFile(final2, { sessionDir: root })
    expect(coverage?.missingPages).toEqual([1])

    const outcome = visual.inspectDirectReview(JSON.stringify({
      path: final2,
      coveredPages: [2],
      verdict: 'pass',
      findings: [],
    }), { sessionDir: root })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error(outcome.reason)
    expect(outcome.verdict.coveredPages).toEqual([2])
    visual.recordVerdict(root, outcome.render, outcome.verdict, false, outcome.carriedPages)
    expect(pptVisualBlock(root, final2)).toEqual({ reason: 'coverage', pages: [1] })
  })

  it('never auto-carries or passes a known-failed slide on a byte-identical copy', () => {
    const working = join(root, 'working-failed.pptx')
    const desktop = join(root, 'desktop-copied-failed.pptx')
    const bytes = readFileSync(path)
    writeFileSync(working, bytes)

    const visual = new PptVisualTurn()
    const workingRender: PptVisualRender = {
      path: working,
      sha256: visualSha256(bytes),
      pages: render.pages,
      slideDigests: { '1': visualSha256(strToU8('s1')), '2': visualSha256(strToU8('s2-defect')) },
    }
    visual.addRender(workingRender, true)
    // Record a failed direct review for slide 2 on the working deck
    const failedOutcome = visual.inspectDirectReview(JSON.stringify({
      path: working,
      coveredPages: [1, 2],
      verdict: 'fail',
      findings: [{ page: 2, issue: 'Text overlaps chart.' }],
    }), { sessionDir: root })
    expect(failedOutcome.ok).toBe(true)
    if (!failedOutcome.ok) throw new Error(failedOutcome.reason)
    visual.recordVerdict(root, failedOutcome.render, failedOutcome.verdict, false, failedOutcome.carriedPages)

    // Copy unchanged bytes to Desktop and delete the working file
    writeFileSync(desktop, bytes)
    rmSync(working)

    // directCoverageForFile must mark slide 2 as missing (not clean)
    expect(visual.directCoverageForFile(desktop, { sessionDir: root })?.missingPages).toEqual([2])

    // A scoped passing packet listing only slide 1 must NOT auto-carry defective slide 2
    const scopedPass = visual.inspectDirectReview(JSON.stringify({
      path: desktop,
      coveredPages: [1],
      verdict: 'pass',
      findings: [],
    }), { sessionDir: root })
    expect(scopedPass.ok).toBe(true)
    if (!scopedPass.ok) throw new Error(scopedPass.reason)
    expect(scopedPass.verdict.coveredPages).toEqual([1])
    visual.recordVerdict(root, scopedPass.render, scopedPass.verdict, false, scopedPass.carriedPages)
    expect(pptVisualBlock(root, desktop)).toEqual({ reason: 'coverage', pages: [2] })

    // Even an explicit passing packet claiming [1, 2] on the unchanged defective bytes must be rejected
    expect(visual.inspectDirectReview(JSON.stringify({
      path: desktop,
      coveredPages: [1, 2],
      verdict: 'pass',
      findings: [],
    }), { sessionDir: root })).toEqual({ ok: false, reason: 'uninspected_pages:2' })
  })

  it('never auto-carries a failed slide on a newer revision even if its screenshot path and hash were reused', () => {
    const visual = new PptVisualTurn()
    visual.addRender(render, true)
    // Full direct review reports a defect on slide 1
    const failed = visual.inspectDirectReview(JSON.stringify({
      path,
      coveredPages: [1, 2],
      verdict: 'fail',
      findings: [{ page: 1, issue: 'Title clipped.' }],
    }), { sessionDir: root })
    expect(failed.ok).toBe(true)
    if (!failed.ok) throw new Error(failed.reason)
    visual.recordVerdict(root, failed.render, failed.verdict, false, failed.carriedPages)

    // Edit only slide 2; new revision reuses slide 1's unchanged screenshot path & hash
    writeFileSync(path, visualTestPptx('<slide>slide-2-edited</slide>'))
    const rev2Img2 = join(root, 'slide-2-edited.png')
    const rev2Bytes2 = strToU8('edited screenshot 2')
    writeFileSync(rev2Img2, rev2Bytes2)
    visual.addRender({
      path,
      sha256: visualSha256(readFileSync(path)),
      pages: [render.pages[0]!, { page: 2, path: rev2Img2, sha256: visualSha256(rev2Bytes2) }],
    }, true)

    // Passing packet listing only slide 2 must NOT auto-carry defective slide 1
    const passSlide2 = visual.inspectDirectReview(JSON.stringify({
      path,
      coveredPages: [2],
      verdict: 'pass',
      findings: [],
    }), { sessionDir: root })
    expect(passSlide2.ok).toBe(true)
    if (!passSlide2.ok) throw new Error(passSlide2.reason)
    expect(passSlide2.verdict.coveredPages).toEqual([2])
    visual.recordVerdict(root, passSlide2.render, passSlide2.verdict, false, passSlide2.carriedPages)
    expect(pptVisualBlock(root, path)).toEqual({ reason: 'coverage', pages: [1] })
  })

  it('filters <ppt_g4> blocks incrementally across arbitrary stream chunk boundaries without merging normal whitespace frames', () => {
    const streamOneByOne = (input: string) => {
      const filter = new PptG4StreamFilter()
      let out = ''
      for (const ch of input) out += filter.push(ch)
      return { out, emitted: filter.hasEmittedVisible() }
    }

    // Pure tag-only message emits nothing at all
    expect(streamOneByOne('<ppt_g4>{"path":"/a.pptx","coveredPages":[1],"verdict":"pass","findings":[]}</ppt_g4>')).toEqual({
      out: '',
      emitted: false,
    })
    // Leading whitespace chunks stay 1:1 with server frames (never merged into the next delta)
    const frameFilter = new PptG4StreamFilter()
    expect(frameFilter.push('\n\n')).toBe('\n\n')
    expect(frameFilter.push('The demo record')).toBe('The demo record')
    // Normal angle-bracket links and HTML survive intact while <ppt_g4> is stripped
    expect(streamOneByOne('完成：[汇报.pptx](<C:/a.pptx>) 与 <p>ok</p>\n<ppt_g4>{"a":"</ppt_g4"}</ppt_g4> 结束')).toEqual({
      out: '完成：[汇报.pptx](<C:/a.pptx>) 与 <p>ok</p>\n 结束',
      emitted: true,
    })
  })
})
