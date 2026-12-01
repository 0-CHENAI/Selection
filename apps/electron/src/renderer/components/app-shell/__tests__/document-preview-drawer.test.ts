import { describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))

import {
  computeDocumentDrawerLayout,
  DRAWER_MIN_WIDTH,
  DRAWER_DEFAULT_MAX_WIDTH,
  DRAWER_MIN_CHAT_WIDTH,
  DRAWER_OVERLAY_BREAKPOINT,
} from '../DocumentPreviewDrawer'
import {
  copyPdfjsAssetsToDir,
  resolvePdfjsAssetFile,
  resolvePdfjsDistRoot,
  PDFJS_ASSET_SUBDIRS,
  PDFJS_WORKER_FILENAME,
} from '../../../../../vite-pdfjs-assets'

describe('computeDocumentDrawerLayout', () => {
  it('opens docked side-by-side at ~48% viewport width on desktop screens', () => {
    const layout = computeDocumentDrawerLayout(1280, null, false)
    expect(layout.mode).toBe('docked')
    expect(layout.width).toBe(Math.round(1280 * 0.48))
    expect(layout.width).toBeGreaterThanOrEqual(440)
    expect(layout.width).toBeLessThanOrEqual(DRAWER_DEFAULT_MAX_WIDTH)
  })

  it('clamps user-resized width between min width and leaving >= 420px for chat', () => {
    const tooNarrow = computeDocumentDrawerLayout(1280, 120, false)
    expect(tooNarrow.mode).toBe('docked')
    expect(tooNarrow.width).toBe(DRAWER_MIN_WIDTH)

    const tooWide = computeDocumentDrawerLayout(1280, 1200, false)
    expect(tooWide.mode).toBe('docked')
    expect(tooWide.width).toBe(1280 - DRAWER_MIN_CHAT_WIDTH)
  })

  it('switches automatically to overlay mode on narrow windows or when maximized', () => {
    const narrow = computeDocumentDrawerLayout(DRAWER_OVERLAY_BREAKPOINT - 20, 500, false)
    expect(narrow.mode).toBe('overlay')
    expect(narrow.width).toBe(DRAWER_OVERLAY_BREAKPOINT - 20)

    const maximized = computeDocumentDrawerLayout(1600, 560, true)
    expect(maximized.mode).toBe('overlay')
    expect(maximized.width).toBe(1600)
  })
})

describe('vite-pdfjs-assets offline bundling', () => {
  const pdfjsRoot = resolvePdfjsDistRoot()

  it('resolves worker, cmaps, standard_fonts, and wasm files while rejecting traversal', () => {
    expect(resolvePdfjsAssetFile(pdfjsRoot, PDFJS_WORKER_FILENAME)).toBeTruthy()
    expect(resolvePdfjsAssetFile(pdfjsRoot, 'cmaps/Adobe-GB1-UCS2.bcmap')).toBeTruthy()
    expect(resolvePdfjsAssetFile(pdfjsRoot, 'standard_fonts/LiberationSans-Regular.ttf')).toBeTruthy()
    expect(resolvePdfjsAssetFile(pdfjsRoot, 'wasm/openjpeg.wasm')).toBeTruthy()
    expect(resolvePdfjsAssetFile(pdfjsRoot, '../package.json')).toBeNull()
    expect(resolvePdfjsAssetFile(pdfjsRoot, 'cmaps/../../package.json')).toBeNull()
    expect(resolvePdfjsAssetFile(pdfjsRoot, 'build/pdf.mjs')).toBeNull()
  })

  it('copies all offline PDF.js resources into <outDir>/pdfjs/', () => {
    const tempOut = mkdtempSync(join(tmpdir(), 'selection-pdfjs-bundle-'))
    try {
      copyPdfjsAssetsToDir(pdfjsRoot, tempOut)
      expect(existsSync(join(tempOut, 'pdfjs', PDFJS_WORKER_FILENAME))).toBe(true)
      for (const subdir of PDFJS_ASSET_SUBDIRS) {
        expect(existsSync(join(tempOut, 'pdfjs', subdir))).toBe(true)
      }
      expect(existsSync(join(tempOut, 'pdfjs', 'cmaps', 'Adobe-GB1-UCS2.bcmap'))).toBe(true)
      expect(existsSync(join(tempOut, 'pdfjs', 'wasm', 'openjpeg.wasm'))).toBe(true)
    } finally {
      rmSync(tempOut, { recursive: true, force: true })
    }
  })
})
