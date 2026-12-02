import * as React from 'react'
import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import {
  MotionConfig,
  MotionGlobalConfig,
  frameData,
  frameSteps,
  isMotionValue,
  type MotionValue,
} from 'motion/react'
import testI18n from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import en from '../../../../../shared/src/i18n/locales/en.json'
import zh from '../../../../../shared/src/i18n/locales/zh-Hans.json'
import { TodoList, taskRailDepths } from '../TodoList'
import type { TodoItem } from '../TurnCard'
import {
  RailToc,
  buildRailPath,
  railForwardHeading,
  railSolidTween,
  railTocActiveIndex,
  sampleRailPlanePose,
  type RailPathSample,
  type RailTocItem,
  type RailTocPoint,
} from '../../ui/rail-toc'

await testI18n.use(initReactI18next).init({
  lng: 'zh-Hans',
  fallbackLng: 'en',
  keySeparator: false,
  resources: {
    en: { translation: en },
    'zh-Hans': { translation: zh },
  },
  interpolation: { escapeValue: false },
})

async function renderList(items: TodoItem[], language: 'zh-Hans' | 'en' = 'zh-Hans') {
  await testI18n.changeLanguage(language)
  return renderToStaticMarkup(
    <I18nextProvider i18n={testI18n}>
      <TodoList todos={items} />
    </I18nextProvider>,
  )
}

function row(html: string, status: string): string {
  return html.split(`data-task-status="${status}"`)[1]?.split('</li>')[0] ?? ''
}

const mixed: TodoItem[] = [
  { id: 'facts', content: '确认事实', status: 'completed' },
  { id: 'sources', content: '核对出处', status: 'interrupted' },
  { id: 'summary', content: '撰写摘要', status: 'in_progress', activeForm: '正在撰写摘要' },
  { id: 'appendix', content: '整理附录', status: 'pending' },
]

describe('task step from status', () => {
  test('highlights the in-progress step, or the last step when everything is done', () => {
    expect(railTocActiveIndex([
      { status: 'completed' },
      { status: 'interrupted' },
      { status: 'in_progress' },
      { status: 'pending' },
    ])).toBe(2)
    expect(railTocActiveIndex([{ status: 'completed' }, { status: 'completed' }])).toBe(1)
    expect(railTocActiveIndex([{ status: 'completed' }, { status: 'interrupted' }, { status: 'pending' }])).toBe(-1)
    expect(railTocActiveIndex([{ status: 'pending' }, { status: 'pending' }])).toBe(-1)
    expect(railTocActiveIndex([])).toBe(-1)
  })

  test('crossfades the rail only when a mounted list becomes complete', () => {
    const edge = { mounted: true, previousComplete: false, allComplete: true, reduceMotion: false as boolean | null }
    expect(railSolidTween(edge)).toBe(true)
    expect(railSolidTween({ ...edge, reduceMotion: null })).toBe(true)
    expect(railSolidTween({ ...edge, reduceMotion: true })).toBe(false)
    expect(railSolidTween({ ...edge, mounted: false })).toBe(false)
    expect(railSolidTween({ ...edge, previousComplete: true })).toBe(false)
    expect(railSolidTween({ ...edge, allComplete: false })).toBe(false)
    expect(railSolidTween({
      mounted: true,
      previousComplete: true,
      allComplete: false,
      reduceMotion: false,
    })).toBe(false)
  })
})

describe('read-only task rail', () => {
  test('shows every status in Chinese without a control', async () => {
    const html = await renderList(mixed)
    expect(html).toContain(zh['taskList.title'])
    expect(html).toContain('确认事实')
    expect(html).toContain('正在撰写摘要')
    expect(html).toContain('核对出处')
    expect(html).toContain('整理附录')
    expect(html).toContain(zh['taskList.status.completed'])
    expect(html).toContain(zh['taskList.status.in_progress'])
    expect(html).toContain(zh['taskList.status.pending'])
    expect(html).toContain(zh['taskList.status.interrupted'])
    expect(html).toContain('1 进行中 · 1 待处理 · 1 已完成 · 1 已中断')
    expect(html).toContain('aria-current="step"')
    expect(html).toContain('data-task-status="in_progress"')
    expect(html).toContain('data-task-status="interrupted"')
    expect(html).toContain('data-task-status="completed"')
    expect(html).toContain('data-task-status="pending"')
    expect(html).toContain('line-through')
    expect(html).toContain('text-destructive/70')
    expect(html).toContain('text-foreground/50')
    expect(html).toContain('data-readonly="true"')
    expect(html).toContain('data-slot="rail-toc"')
    expect(html).toContain('data-rail-complete="false"')
    expect(html.includes('<button')).toBe(false)
    expect(html.includes('hover:')).toBe(false)
    expect(html.includes('aria-expanded')).toBe(false)
    expect(html.match(/aria-current="step"/g)).toHaveLength(1)
    const current = row(html, 'in_progress')
    expect(current).toContain('aria-current="step"')
    expect(current).toContain('正在撰写摘要')
    expect(current).toContain('font-medium text-foreground')
    expect(row(html, 'interrupted')).not.toContain('aria-current')
    expect(row(html, 'completed')).not.toContain('aria-current')
    expect(row(html, 'pending')).toContain('text-foreground/50')
  })

  test('parks a finished list on the last step and uses the English title', async () => {
    const done: TodoItem[] = mixed.map(item => ({ ...item, status: 'completed' as const, activeForm: undefined }))
    const html = await renderList(done)
    expect(html).toContain('data-rail-complete="true"')
    expect(html).toContain('data-rail-solid-motion="instant"')
    expect(html).toContain(zh['taskList.allCompleted'])
    expect(html).toContain('撰写摘要')
    expect(html).toContain('整理附录')
    expect(html.includes('<button')).toBe(false)
    const rows = html.split('<li ').slice(1)
    const last = rows[rows.length - 1] ?? ''
    expect(last).toContain('aria-current="step"')
    expect(last).toContain('整理附录')
    expect(last).toContain('font-medium text-foreground')
    expect(rows[0]).not.toContain('aria-current')
    expect(await renderList([{ id: 'a', content: 'Confirm', status: 'pending' }], 'en')).toContain(en['taskList.title'])
    expect(await renderList([])).toBe('')
  })

  test('does not mark a current step when nothing is in progress and the list is unfinished', async () => {
    const html = await renderList([
      { id: 'facts', content: '确认事实', status: 'completed' },
      { id: 'sources', content: '核对出处', status: 'interrupted' },
      { id: 'appendix', content: '整理附录', status: 'pending' },
    ])
    expect(html).toContain('data-rail-complete="false"')
    expect(html.includes('aria-current')).toBe(false)
    expect(html).toContain('line-through')
    expect(html).toContain('text-foreground/50')
  })

  test('bends about one later step in four and keeps earlier nodes still', async () => {
    const depths = taskRailDepths(mixed)
    expect(depths[0]).toBe(0)
    for (let index = 1; index < depths.length; index++) {
      expect(Math.abs((depths[index] ?? 0) - (depths[index - 1] ?? 0))).toBeLessThanOrEqual(1)
      expect(depths[index]).toBeGreaterThanOrEqual(0)
      expect(depths[index]).toBeLessThanOrEqual(2)
    }
    const finished = mixed.map(item => ({ ...item, status: 'completed' as const, activeForm: '忽略' }))
    expect(taskRailDepths(finished)).toEqual(depths)
    const extra: TodoItem = { id: 'extra', content: '补充说明', status: 'pending' }
    expect(taskRailDepths([...mixed, extra]).slice(0, mixed.length)).toEqual(depths)
    expect(taskRailDepths(mixed.map(({ id, ...item }) => item))[0]).toBe(0)

    // At either edge the only feasible step is back toward the middle.
    let climbed = false
    let returnedFromTop = false
    let returnedToZero = false
    let sawConsecutive = false
    for (let n = 0; n < 400; n++) {
      const probed = taskRailDepths(
        ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, content: id })),
        `edge-${n}`,
      )
      for (let index = 1; index < probed.length; index++) {
        const previous = probed[index - 1] ?? 0
        const current = probed[index] ?? 0
        expect(current).toBeGreaterThanOrEqual(0)
        expect(current).toBeLessThanOrEqual(2)
        expect(Math.abs(current - previous)).toBeLessThanOrEqual(1)
        if (previous === 0 && current === 1) climbed = true
        if (previous === 2 && current === 1) returnedFromTop = true
        if (previous === 1 && current === 0) returnedToZero = true
        if (index > 1 && current !== previous && previous !== (probed[index - 2] ?? 0)) sawConsecutive = true
      }
    }
    expect(climbed).toBe(true)
    expect(returnedFromTop).toBe(true)
    expect(returnedToZero).toBe(true)
    expect(sawConsecutive).toBe(true)

    const many = Array.from({ length: 96 }, (_, index) => ({
      id: `step-${index}-${(index * 17).toString(36)}`,
      content: `步骤 ${index}`,
    }))
    const manyDepths = taskRailDepths(many)
    let bends = 0
    let consecutive = 0
    let previousBent = false
    for (let index = 1; index < manyDepths.length; index++) {
      const bent = manyDepths[index] !== manyDepths[index - 1]
      if (bent) {
        bends += 1
        if (previousBent) consecutive += 1
      }
      previousBent = bent
      expect(Math.abs((manyDepths[index] ?? 0) - (manyDepths[index - 1] ?? 0))).toBeLessThanOrEqual(1)
    }
    const rate = bends / (manyDepths.length - 1)
    expect(rate).toBeGreaterThan(0.12)
    expect(rate).toBeLessThan(0.4)
    expect(consecutive).toBeGreaterThan(0)

    const numbered = Array.from({ length: 6 }, (_, index) => ({
      id: String(index + 1),
      content: `任务 ${index + 1}`,
    }))
    const shapes = new Set<string>()
    let straight = 0
    for (let n = 0; n < 100; n++) {
      const seed = `list-${n}`
      const depthsForSeed = taskRailDepths(numbered, seed)
      expect(taskRailDepths(numbered, seed)).toEqual(depthsForSeed)
      expect(taskRailDepths(numbered.map(item => ({ ...item, content: `${item.content} 改` })), seed)).toEqual(depthsForSeed)
      expect(taskRailDepths(numbered.slice(0, 4), seed)).toEqual(depthsForSeed.slice(0, 4))
      expect(taskRailDepths([...numbered, { id: '7', content: '补充' }], seed).slice(0, 6)).toEqual(depthsForSeed)
      shapes.add(depthsForSeed.join(','))
      if (depthsForSeed.every(depth => depth === 0)) straight += 1
      expect(depthsForSeed[0]).toBe(0)
      for (let index = 1; index < depthsForSeed.length; index++) {
        expect(Math.abs((depthsForSeed[index] ?? 0) - (depthsForSeed[index - 1] ?? 0))).toBeLessThanOrEqual(1)
        expect(depthsForSeed[index]).toBeGreaterThanOrEqual(0)
        expect(depthsForSeed[index]).toBeLessThanOrEqual(2)
      }
    }
    expect(shapes.size).toBeGreaterThanOrEqual(15)
    expect(straight).toBe(0)
    expect(taskRailDepths(numbered, 'alpha')).not.toEqual(taskRailDepths(numbered, 'beta'))

    const html = await renderList(mixed)
    const rows = html.split('<li ').slice(1)
    expect(rows.map(entry => entry.match(/data-task-depth="(\d+)"/)?.[1])).toEqual(depths.map(String))
    const padding = [19, 33, 47]
    rows.forEach((entry, index) => {
      expect(entry).toContain(`padding-left:${padding[depths[index] ?? 0]}px`)
    })
  })

  test('keeps the native rail drawing and drops click, hover, and scroll', () => {
    const source = readFileSync(new URL('../../ui/rail-toc.tsx', import.meta.url), 'utf8')
    const list = readFileSync(new URL('../TodoList.tsx', import.meta.url), 'utf8')
    expect(source).toContain('from.x === to.x')
    expect(source).toContain('(to.y - from.y) * 0.5')
    expect(source).toContain('fill-transparent')
    expect(source).toContain('r={3.25}')
    expect(source).toContain('stroke-foreground/30')
    expect(source).toContain('indent = 14')
    expect(source).toContain('paddingLeft: RAIL_X + (item.depth ?? 0) * indent + LABEL_GAP')
    expect(source).toContain('strokeWidth="1.25"')
    expect(source).toContain('strokeDasharray="2 5"')
    expect(source).toContain('items.every((item) => item.status === "completed")')
    expect(source).toContain('data-rail-solid=""')
    expect(source).toContain('className="stroke-foreground/25"')
    expect(source).toContain('className="stroke-success"')
    expect(source).toContain('opacity={dashOpacity.get()}')
    expect(source).toContain('opacity={solidOpacity.get()}')
    expect(source).toContain('const RAIL_FADE_S = 0.25')
    expect(source).toContain('duration: RAIL_FADE_S')
    expect(source).toContain('allComplete ? "text-success" : "text-foreground"')
    expect(source).toContain('duration-[250ms]')
    expect(source).toContain('transition-[stroke]')
    expect(source).not.toContain('allComplete ? "stroke-success"')
    expect(source).not.toMatch(/strokeDasharray=\{/)
    expect(source).not.toContain('fill-success')
    expect(source).not.toContain('stroke-[5px]')
    expect(source).toContain('M12 2 20.5 21 12 17.5 3.5 21z')
    expect(source).toContain('stiffness: 140, damping: 26, mass: 0.6')
    expect(source).toContain('stiffness: 260, damping: 30')
    expect(source).toContain('data-slot="rail-toc-plane"')
    expect(source).toContain('pathLength: filled')
    expect(source).toContain('useReducedMotion')
    expect(source).toContain('reduceMotion ? target : travel')
    expect(source).toContain('reduceMotion ? heading : turn')
    expect(source).toContain('motion-reduce:transition-none')
    expect(source).toContain('[--rail:color-mix(in_oklab,var(--foreground)_45%,var(--background))]')
    expect(source).not.toMatch(/onClick|onMouse|onPointer|onKey|hover:|<button|addEventListener|scroll/)
    expect(list).not.toMatch(/onClick|onMouse|onPointer|onKey|hover:|<button|addEventListener|scroll/)
  })
})

/**
 * Dense arc-length evaluator for SVG paths built with M / L / C commands,
 * matching browser SVGPathElement.getTotalLength / getPointAtLength clamping.
 */
function createSvgPathSampler(d: string): RailPathSample & { getTotalLength(): number } {
  const tokens = d.match(/[MLC]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi) ?? []
  const pts: RailTocPoint[] = []
  let i = 0
  let cx = 0
  let cy = 0
  while (i < tokens.length) {
    const cmd = tokens[i++]
    if (cmd === 'M') {
      cx = Number(tokens[i++])
      cy = Number(tokens[i++])
      pts.push({ x: cx, y: cy })
    } else if (cmd === 'L') {
      const x = Number(tokens[i++])
      const y = Number(tokens[i++])
      pts.push({ x, y })
      cx = x
      cy = y
    } else if (cmd === 'C') {
      const x1 = Number(tokens[i++])
      const y1 = Number(tokens[i++])
      const x2 = Number(tokens[i++])
      const y2 = Number(tokens[i++])
      const x3 = Number(tokens[i++])
      const y3 = Number(tokens[i++])
      const steps = 64
      for (let s = 1; s <= steps; s++) {
        const t = s / steps
        const u = 1 - t
        const x = u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3
        const y = u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
        pts.push({ x, y })
      }
      cx = x3
      cy = y3
    }
  }
  const cum: number[] = [0]
  for (let k = 1; k < pts.length; k++) {
    const prev = pts[k - 1]!
    const curr = pts[k]!
    cum.push(cum[k - 1]! + Math.hypot(curr.x - prev.x, curr.y - prev.y))
  }
  const totalLength = cum[cum.length - 1] ?? 0
  return {
    getTotalLength: () => totalLength,
    getPointAtLength: (raw: number) => {
      if (pts.length === 0) return { x: 0, y: 0 }
      if (raw <= 0 || totalLength <= 0) return { ...pts[0]! }
      if (raw >= totalLength) return { ...pts[pts.length - 1]! }
      let lo = 0
      let hi = cum.length - 1
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1
        if (cum[mid]! <= raw) lo = mid
        else hi = mid
      }
      const segLen = cum[hi]! - cum[lo]!
      const ratio = segLen > 0 ? (raw - cum[lo]!) / segLen : 0
      const a = pts[lo]!
      const b = pts[hi]!
      return {
        x: a.x + (b.x - a.x) * ratio,
        y: a.y + (b.y - a.y) * ratio,
      }
    },
  }
}

function assertPointingDownward(angle: number, tolerance = 5) {
  expect(Number.isFinite(angle)).toBe(true)
  expect(angle).toBeGreaterThanOrEqual(180 - tolerance)
  expect(angle).toBeLessThanOrEqual(180 + tolerance)
}

function assertInDownwardHemisphere(angle: number) {
  expect(Number.isFinite(angle)).toBe(true)
  expect(angle).toBeGreaterThanOrEqual(89.5)
  expect(angle).toBeLessThanOrEqual(270.5)
}

describe('rail plane forward heading and pose sampling', () => {
  test('keeps forward downward heading across 1, 2, 3 (screenshot 3/3), and N curved items', () => {
    const cases: { name: string; depths: number[] }[] = [
      { name: '1/1 single item', depths: [0] },
      { name: '2/2 straight', depths: [0, 0] },
      { name: '2/2 curved right', depths: [0, 1] },
      { name: '3/3 screenshot S-curve [0,1,0]', depths: [0, 1, 0] },
      { name: '7/7 multi-bend', depths: [0, 1, 2, 1, 0, 1, 1] },
    ]
    for (const { depths } of cases) {
      const nodes: RailTocPoint[] = depths.map((depth, i) => ({
        x: 5 + depth * 14,
        y: 16 + i * 32,
      }))
      const d = buildRailPath(nodes)
      const path = createSvgPathSampler(d)
      const length = path.getTotalLength()
      expect(length).toBeGreaterThan(0)

      // Every sampled animation frame from start to end stays in the downward hemisphere [90, 270].
      for (let step = 0; step <= 40; step++) {
        const pose = sampleRailPlanePose(path, length, (length * step) / 40)
        expect(pose).not.toBeNull()
        assertInDownwardHemisphere(pose!.heading)
      }

      // Start (l=0) and terminal node (l=length, e.g. 3/3 completed) point cleanly downward (~180 deg).
      const startPose = sampleRailPlanePose(path, length, 0)!
      const endPose = sampleRailPlanePose(path, length, length)!
      assertPointingDownward(startPose.heading)
      assertPointingDownward(endPose.heading)
      expect(endPose.x).toBeCloseTo(nodes[nodes.length - 1]!.x, 3)
      expect(endPose.y).toBeCloseTo(nodes[nodes.length - 1]!.y, 3)
      expect(endPose.filled).toBe(1)
    }

    // Verify the screenshot [0, 1, 0] curve tilts down-right on the first bend and down-left on the second bend.
    const screenshotPath = createSvgPathSampler(buildRailPath([
      { x: 5, y: 16 },
      { x: 19, y: 48 },
      { x: 5, y: 80 },
    ]))
    const totalLen = screenshotPath.getTotalLength()
    const bendRight = sampleRailPlanePose(screenshotPath, totalLen, 16 + 18)!
    const bendLeft = sampleRailPlanePose(screenshotPath, totalLen, totalLen - 18)!
    expect(bendRight.heading).toBeLessThan(175)
    expect(bendRight.heading).toBeGreaterThan(90)
    expect(bendLeft.heading).toBeGreaterThan(185)
    expect(bendLeft.heading).toBeLessThan(270)
  })

  test('clamps out-of-range distances and guards degenerate or non-downward tangents', () => {
    const path = createSvgPathSampler(buildRailPath([
      { x: 5, y: 16 },
      { x: 19, y: 48 },
      { x: 5, y: 80 },
    ]))
    const length = path.getTotalLength()

    // Regression: when geometry shrinks while spring l > length + 1, unclamped sampling made behind===ahead -> 90 deg.
    const oversized = sampleRailPlanePose(path, length, length + 25)!
    assertPointingDownward(oversized.heading)
    expect(oversized.filled).toBe(1)
    expect(oversized.x).toBeCloseTo(5, 3)
    expect(oversized.y).toBeCloseTo(80, 3)

    const negative = sampleRailPlanePose(path, length, -12)!
    assertPointingDownward(negative.heading)
    expect(negative.filled).toBe(0)

    const nanDistance = sampleRailPlanePose(path, length, Number.NaN)!
    assertPointingDownward(nanDistance.heading)
    expect(nanDistance.filled).toBe(0)

    // Zero / invalid length returns null safely.
    expect(sampleRailPlanePose(path, 0, 0)).toBeNull()
    expect(sampleRailPlanePose(path, -5, 0)).toBeNull()
    expect(sampleRailPlanePose(path, Number.NaN, 0)).toBeNull()

    // Very short path (< 1px) still produces a valid downward tangent.
    const tiny = createSvgPathSampler('M5 0 L5 0.25')
    const tinyPose = sampleRailPlanePose(tiny, tiny.getTotalLength(), 0.25)!
    assertPointingDownward(tinyPose.heading, 0.1)

    // Degenerate zero-vector tangent defaults to straight down (180), not 90 (right).
    expect(railForwardHeading({ x: 5, y: 80 }, { x: 5, y: 80 })).toBe(180)
    // Negative dy and IEEE-754 -0 never flip upward or wrap to -90.
    expect(railForwardHeading({ x: 5, y: 80 }, { x: 5, y: 70 })).toBe(180)
    expect(railForwardHeading({ x: 10, y: 20 }, { x: 5, y: 20 })).toBe(270)
    expect(railForwardHeading({ x: 10, y: 20 }, { x: 5, y: 20 - 0 })).toBe(270)
    expect(railForwardHeading({ x: 5, y: 20 }, { x: 10, y: 20 })).toBe(90)
  })
})

describe('RailToc live arrow orientation regressions', () => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalHTMLElement = globalThis.HTMLElement
  const originalUseManualTiming = MotionGlobalConfig.useManualTiming
  const stepOrder = ['setup', 'read', 'resolveKeyframes', 'preUpdate', 'update', 'preRender', 'render', 'postRender'] as const
  let activeRenderer: ReactTestRenderer | null = null
  let frameClock = 0

  function advanceMotionFrames(count: number, onFrame?: () => void) {
    MotionGlobalConfig.useManualTiming = true
    for (let i = 0; i < count; i++) {
      frameClock += 16
      frameData.delta = 16
      frameData.timestamp = frameClock
      frameData.isProcessing = true
      for (const step of stepOrder) {
        frameSteps[step].process(frameData)
      }
      frameData.isProcessing = false
      onFrame?.()
    }
  }

  function mountHarness(initialItems: RailTocItem[], initialHeights: number[], reducedMotion: 'never' | 'always' = 'never') {
    let rowHeights = [...initialHeights]
    let listWidth = 360
    const roCallbacks = new Set<() => void>()

    class FakeResizeObserver {
      private cb: () => void
      constructor(cb: () => void) {
        this.cb = cb
      }
      observe() {
        roCallbacks.add(this.cb)
      }
      disconnect() {
        roCallbacks.delete(this.cb)
      }
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    if (typeof globalThis.HTMLElement === 'undefined') {
      globalThis.HTMLElement = class {} as unknown as typeof HTMLElement
    }

    let currentItems = initialItems
    let initialTrackD = ''
    const pathAttrs = new Map<string, string>()
    const holeAttrs: Array<Record<string, string>> = []

    const getLatestTrackD = () => {
      const track = activeRenderer?.root.findAll(
        node => node.type === 'path' && node.props['data-rail-track'] === '',
      )[0]
      return track ? String(track.props.d ?? '') : initialTrackD
    }

    const extractRowLabel = (element: React.ReactElement): string => {
      const span = (element.props as { children?: React.ReactElement }).children
      const spanChildren = (span?.props as { children?: unknown } | undefined)?.children
      if (Array.isArray(spanChildren)) return String(spanChildren[spanChildren.length - 1] ?? '')
      return String(spanChildren ?? '')
    }

    const createNodeMock = (element: React.ReactElement) => {
      const props = element.props as Record<string, unknown>
      if (element.type === 'ul') {
        return {
          get offsetWidth() { return listWidth },
          get offsetHeight() { return rowHeights.reduce((sum, h) => sum + h, 0) },
        }
      }
      if (element.type === 'li') {
        const label = extractRowLabel(element)
        const boundId = currentItems.find(item => item.label === label)?.id ?? ''
        return {
          get offsetTop() {
            const idx = currentItems.findIndex(item => item.id === boundId)
            const safeIdx = idx >= 0 ? idx : 0
            return rowHeights.slice(0, safeIdx).reduce((sum, h) => sum + h, 0)
          },
          get offsetHeight() {
            const idx = currentItems.findIndex(item => item.id === boundId)
            const safeIdx = idx >= 0 ? idx : 0
            return rowHeights[safeIdx] ?? 0
          },
        }
      }
      if (element.type === 'path' && props['data-rail-track'] === '') {
        initialTrackD = String(props.d ?? '')
        return {
          getTotalLength: () => createSvgPathSampler(getLatestTrackD()).getTotalLength(),
          getPointAtLength: (d: number) => createSvgPathSampler(getLatestTrackD()).getPointAtLength(d),
          setAttribute: (k: string, v: string) => pathAttrs.set(k, v),
        }
      }
      if (element.type === 'circle' && props.fill === 'black') {
        const record: Record<string, string> = {}
        holeAttrs.push(record)
        return { setAttribute: (k: string, v: string) => { record[k] = v } }
      }
      return { setAttribute: () => {} }
    }

    const renderElement = (items: RailTocItem[]) => (
      <MotionConfig reducedMotion={reducedMotion}>
        <RailToc items={items} title="任务" showTitle={false} />
      </MotionConfig>
    )

    act(() => {
      activeRenderer = create(renderElement(currentItems), { createNodeMock })
    })

    const readMotionNumber = (value: unknown): number => {
      if (isMotionValue(value)) return Number((value as MotionValue<number>).get())
      return Number(value)
    }

    const getPlaneState = () => {
      const plane = activeRenderer!.root.findByProps({ 'data-slot': 'rail-toc-plane' })
      const style = plane.props.style as Record<string, unknown>
      const progressGroup = activeRenderer!.root.findByProps({ 'data-rail-progress': '' })
      const progressPath = progressGroup.children[0] as { props: { style: Record<string, unknown> } }
      return {
        x: readMotionNumber(style.x),
        y: readMotionNumber(style.y),
        rotate: readMotionNumber(style.rotate),
        filled: readMotionNumber(progressPath.props.style.pathLength),
      }
    }

    const update = (nextItems: RailTocItem[], nextHeights: number[], nextWidth = listWidth) => {
      currentItems = nextItems
      rowHeights = [...nextHeights]
      listWidth = nextWidth
      act(() => {
        activeRenderer!.update(renderElement(nextItems))
      })
    }

    const triggerResize = (nextHeights: number[], nextWidth = listWidth) => {
      rowHeights = [...nextHeights]
      listWidth = nextWidth
      act(() => {
        roCallbacks.forEach(cb => cb())
      })
    }

    return { getPlaneState, update, triggerResize, holeAttrs }
  }

  afterEach(() => {
    if (activeRenderer) {
      act(() => {
        activeRenderer!.unmount()
      })
      activeRenderer = null
    }
    globalThis.ResizeObserver = originalResizeObserver
    globalThis.HTMLElement = originalHTMLElement
    MotionGlobalConfig.useManualTiming = originalUseManualTiming
  })

  test('reproduces screenshot 3/3: completing wrapped activeForm into 1-line content keeps green arrow pointing down', () => {
    const step1: RailTocItem[] = [
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'in_progress' },
      { id: '2', label: '制作独立的竞赛 PPT', depth: 1, status: 'pending' },
      { id: '3', label: '检查原件保护、内容与渲染效果', depth: 0, status: 'pending' },
    ]
    const harness = mountHarness(step1, [32, 32, 32])
    assertPointingDownward(harness.getPlaneState().rotate)

    // Advance to step 2.
    harness.update([
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'completed' },
      { id: '2', label: '正在制作独立的竞赛 PPT', depth: 1, status: 'in_progress' },
      { id: '3', label: '检查原件保护、内容与渲染效果', depth: 0, status: 'pending' },
    ], [32, 32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    assertPointingDownward(harness.getPlaneState().rotate)

    // Advance to step 3 where activeForm wraps to 2 lines (height 52px instead of 32px).
    harness.update([
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'completed' },
      { id: '2', label: '制作独立的竞赛 PPT', depth: 1, status: 'completed' },
      { id: '3', label: '正在检查原件保护、内容完整性、页眉页脚与渲染效果', depth: 0, status: 'in_progress' },
    ], [32, 32, 52])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    assertPointingDownward(harness.getPlaneState().rotate)
    expect(harness.getPlaneState().y).toBeCloseTo(90, 0)

    // Complete 3/3: label reverts from 2-line activeForm to 1-line content -> path length shrinks by ~10px (> TURN_SLACK).
    // Previously, this flipped facing to -1 and parked the green arrow upside down (360 deg / up).
    harness.update([
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'completed' },
      { id: '2', label: '制作独立的竞赛 PPT', depth: 1, status: 'completed' },
      { id: '3', label: '检查原件保护、内容与渲染效果', depth: 0, status: 'completed' },
    ], [32, 32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))

    const finalState = harness.getPlaneState()
    expect(finalState.x).toBeCloseTo(5, 1)
    expect(finalState.y).toBeCloseTo(80, 1)
    expect(finalState.filled).toBeCloseTo(1, 3)
    assertPointingDownward(finalState.rotate)
  })

  test('keeps arrow pointing down across window resize wrap/unwrap and transient zero-height collapse', () => {
    const done3: RailTocItem[] = [
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'completed' },
      { id: '2', label: '制作独立的竞赛 PPT', depth: 1, status: 'completed' },
      { id: '3', label: '检查原件保护、内容与渲染效果', depth: 0, status: 'completed' },
    ]
    const harness = mountHarness(done3, [32, 32, 32])
    assertPointingDownward(harness.getPlaneState().rotate)

    // Narrow panel (e.g., side drawer opens): rows 2 and 3 wrap onto 2 lines.
    harness.triggerResize([32, 52, 52], 220)
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    expect(harness.getPlaneState().y).toBeCloseTo(110, 0)
    assertPointingDownward(harness.getPlaneState().rotate)

    // Transient collapsed/hidden layout (offsetHeight = 0) must not corrupt pose or invert heading.
    harness.triggerResize([0, 0, 0], 0)
    assertPointingDownward(harness.getPlaneState().rotate)

    // Widen panel back: rows unwrap to 1 line, shrinking total length by ~30px.
    harness.triggerResize([32, 32, 32], 420)
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    const settled = harness.getPlaneState()
    expect(settled.y).toBeCloseTo(80, 1)
    expect(settled.filled).toBeCloseTo(1, 3)
    assertPointingDownward(settled.rotate)
  })

  test('never flips upward on step regression, activeIndex -1 gaps, list shortening, or appended steps', () => {
    const fiveDone: RailTocItem[] = [
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'completed' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'completed' },
      { id: 'd', label: '步骤 4', depth: 1, status: 'completed' },
      { id: 'e', label: '步骤 5', depth: 0, status: 'completed' },
    ]
    const harness = mountHarness(fiveDone, [32, 32, 32, 32, 32])
    assertPointingDownward(harness.getPlaneState().rotate)

    // Re-open an earlier step (index 4 -> index 1).
    harness.update([
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'in_progress' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'pending' },
      { id: 'd', label: '步骤 4', depth: 1, status: 'pending' },
      { id: 'e', label: '步骤 5', depth: 0, status: 'pending' },
    ], [32, 32, 32, 32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    assertPointingDownward(harness.getPlaneState().rotate)
    expect(harness.getPlaneState().y).toBeCloseTo(48, 1)

    // Append a 6th step below active step 2: filled ratio must resync even though target distance did not change.
    const filledBeforeAppend = harness.getPlaneState().filled
    harness.update([
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'in_progress' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'pending' },
      { id: 'd', label: '步骤 4', depth: 1, status: 'pending' },
      { id: 'e', label: '步骤 5', depth: 0, status: 'pending' },
      { id: 'f', label: '步骤 6', depth: 0, status: 'pending' },
    ], [32, 32, 32, 32, 32, 32])
    expect(harness.getPlaneState().filled).toBeLessThan(filledBeforeAppend)
    assertPointingDownward(harness.getPlaneState().rotate)

    // Transient interrupted / no-in-progress gap (activeIndex = -1 -> next = 0).
    harness.update([
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'interrupted' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'pending' },
    ], [32, 32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    assertPointingDownward(harness.getPlaneState().rotate)
    expect(harness.getPlaneState().y).toBeCloseTo(0, 1)

    // Replace with shorter 3/3 completed list, then 1/1 completed list in the same mounted rail.
    harness.update([
      { id: 'x', label: '新任务 1', depth: 0, status: 'completed' },
      { id: 'y', label: '新任务 2', depth: 1, status: 'completed' },
      { id: 'z', label: '新任务 3', depth: 0, status: 'completed' },
    ], [32, 32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    assertPointingDownward(harness.getPlaneState().rotate)
    expect(harness.getPlaneState().y).toBeCloseTo(80, 1)

    harness.update([
      { id: 'only', label: '唯一任务', depth: 0, status: 'completed' },
    ], [32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    const single = harness.getPlaneState()
    expect(single.x).toBeCloseTo(5, 1)
    expect(single.y).toBeCloseTo(16, 1)
    expect(single.filled).toBeCloseTo(1, 3)
    assertPointingDownward(single.rotate)
  })

  test('snaps immediately downward when reduced motion is enabled', () => {
    const done3: RailTocItem[] = [
      { id: '1', label: '任务 1', depth: 0, status: 'completed' },
      { id: '2', label: '任务 2', depth: 1, status: 'completed' },
      { id: '3', label: '任务 3', depth: 0, status: 'completed' },
    ]
    const harness = mountHarness(done3, [32, 32, 52], 'always')
    assertPointingDownward(harness.getPlaneState().rotate)
    expect(harness.getPlaneState().y).toBeCloseTo(90, 1)

    harness.triggerResize([32, 32, 32])
    const snapped = harness.getPlaneState()
    expect(snapped.y).toBeCloseTo(80, 1)
    expect(snapped.filled).toBeCloseTo(1, 3)
    assertPointingDownward(snapped.rotate)
  })

  test('stays downward on 2/2 bent rail and after collapse/re-expand remount at 3/3', () => {
    const twoItems: RailTocItem[] = [
      { id: '1', label: '核对模板', depth: 0, status: 'completed' },
      { id: '2', label: '正在导出最终文稿并校验字体渲染', depth: 1, status: 'in_progress' },
    ]
    const twoHarness = mountHarness(twoItems, [32, 52])
    assertPointingDownward(twoHarness.getPlaneState().rotate)

    twoHarness.update([
      { id: '1', label: '核对模板', depth: 0, status: 'completed' },
      { id: '2', label: '导出文稿', depth: 1, status: 'completed' },
    ], [32, 32])
    advanceMotionFrames(120, () => assertInDownwardHemisphere(twoHarness.getPlaneState().rotate))
    const twoFinal = twoHarness.getPlaneState()
    expect(twoFinal.x).toBeCloseTo(19, 1)
    expect(twoFinal.y).toBeCloseTo(48, 1)
    expect(twoFinal.filled).toBeCloseTo(1, 3)
    assertPointingDownward(twoFinal.rotate)

    // Unmount (collapse) and remount (expand) directly on a finished 3/3 rail:
    // frame 0 must already park cleanly at node 3 pointing downward with no spring flip.
    act(() => {
      activeRenderer!.unmount()
    })
    activeRenderer = null

    const remounted = mountHarness([
      { id: '1', label: '核对编制想法与原模板', depth: 0, status: 'completed' },
      { id: '2', label: '制作独立的竞赛 PPT', depth: 1, status: 'completed' },
      { id: '3', label: '检查原件保护、内容与渲染效果', depth: 0, status: 'completed' },
    ], [32, 32, 32])
    const frameZero = remounted.getPlaneState()
    expect(frameZero.x).toBeCloseTo(5, 1)
    expect(frameZero.y).toBeCloseTo(80, 1)
    expect(frameZero.filled).toBeCloseTo(1, 3)
    assertPointingDownward(frameZero.rotate)
  })

  test('resumes an in-flight return to an unchanged target when the rail shrinks mid-animation', () => {
    const fiveDone: RailTocItem[] = [
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'completed' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'completed' },
      { id: 'd', label: '步骤 4', depth: 1, status: 'completed' },
      { id: 'e', label: '步骤 5', depth: 0, status: 'completed' },
    ]
    const harness = mountHarness(fiveDone, [32, 32, 32, 32, 32])
    expect(harness.getPlaneState().y).toBeCloseTo(144, 1)

    // Interrupting sets target to 0 and starts the travel spring back toward the top.
    harness.update([
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'interrupted' },
      { id: 'c', label: '步骤 3', depth: 2, status: 'pending' },
      { id: 'd', label: '步骤 4', depth: 1, status: 'pending' },
      { id: 'e', label: '步骤 5', depth: 0, status: 'pending' },
    ], [32, 32, 32, 32, 32])
    // Advance only a few frames so travel is still mid-flight above the upcoming 3-item length (~84px).
    advanceMotionFrames(3, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))
    expect(harness.getPlaneState().y).toBeGreaterThan(95)

    // Shrink the list while target remains 0: clamping travel must not strand the plane at the 3-item endpoint.
    harness.update([
      { id: 'a', label: '步骤 1', depth: 0, status: 'completed' },
      { id: 'b', label: '步骤 2', depth: 1, status: 'interrupted' },
      { id: 'c', label: '步骤 3', depth: 0, status: 'pending' },
    ], [32, 32, 32])
    advanceMotionFrames(140, () => assertInDownwardHemisphere(harness.getPlaneState().rotate))

    const returned = harness.getPlaneState()
    expect(returned.y).toBeCloseTo(0, 1)
    expect(returned.filled).toBeCloseTo(0, 3)
    assertPointingDownward(returned.rotate)
  })
})
