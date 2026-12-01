/**
 * Vite plugin that serves and bundles same-version offline PDF.js assets
 * (`pdf.worker.min.mjs`, `cmaps/`, `standard_fonts/`, `wasm/`, `iccs/`)
 * so PDF/Office previews work 100% offline in Vite dev (`http://`) and
 * packaged Electron (`file://`, `asar: false`).
 */

import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import type { Plugin, ResolvedConfig } from 'vite'

export const PDFJS_ASSET_SUBDIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const
export const PDFJS_WORKER_FILENAME = 'pdf.worker.min.mjs'
export const PDFJS_PUBLIC_PREFIX = 'pdfjs'

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.icc': 'application/vnd.iccprofile',
  '.json': 'application/json; charset=utf-8',
}

export function resolvePdfjsDistRoot(): string {
  const candidates = [
    resolve(__dirname, '../../node_modules/pdfjs-dist'),
    resolve(process.cwd(), 'node_modules/pdfjs-dist'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate
    }
  }
  const req = createRequire(import.meta.url)
  return dirname(req.resolve('pdfjs-dist/package.json'))
}

/**
 * Resolve a request subpath under `/pdfjs/` to an absolute file inside `pdfjs-dist`.
 * Returns `null` if the subpath is disallowed or traverses outside allowed roots.
 */
export function resolvePdfjsAssetFile(pdfjsRoot: string, rawSubpath: string): string | null {
  const decoded = decodeURIComponent(rawSubpath.split('?')[0] ?? '').replace(/^\/+/, '')
  if (!decoded || decoded.includes('\0')) return null

  const normalized = normalize(decoded).replace(/\\/g, '/')
  if (normalized.startsWith('..') || normalized.includes('/../')) return null

  if (normalized === PDFJS_WORKER_FILENAME) {
    const workerPath = join(pdfjsRoot, 'build', PDFJS_WORKER_FILENAME)
    return existsSync(workerPath) ? workerPath : null
  }

  const [topDir, ...rest] = normalized.split('/')
  if (!topDir || rest.length === 0) return null
  if (!(PDFJS_ASSET_SUBDIRS as readonly string[]).includes(topDir)) return null

  const allowedRoot = resolve(pdfjsRoot, topDir)
  const target = resolve(allowedRoot, rest.join('/'))
  if (!target.startsWith(allowedRoot)) return null
  if (!existsSync(target) || !statSync(target).isFile()) return null
  return target
}

/**
 * Copy all offline PDF.js static assets into `<outDir>/pdfjs/`.
 */
export function copyPdfjsAssetsToDir(pdfjsRoot: string, outDir: string): void {
  const destRoot = join(outDir, PDFJS_PUBLIC_PREFIX)
  mkdirSync(destRoot, { recursive: true })

  const workerSrc = join(pdfjsRoot, 'build', PDFJS_WORKER_FILENAME)
  if (!existsSync(workerSrc)) {
    throw new Error(`[pdfjs-assets] Missing PDF.js worker at ${workerSrc}`)
  }
  copyFileSync(workerSrc, join(destRoot, PDFJS_WORKER_FILENAME))

  for (const dir of PDFJS_ASSET_SUBDIRS) {
    const srcDir = join(pdfjsRoot, dir)
    if (!existsSync(srcDir)) continue
    cpSync(srcDir, join(destRoot, dir), { recursive: true, force: true })
  }
}

export function createPdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = resolvePdfjsDistRoot()
  let resolvedOutDir: string | null = null

  return {
    name: 'selection-pdfjs-offline-assets',

    configResolved(config: ResolvedConfig) {
      resolvedOutDir = resolve(config.root, config.build.outDir)
    },

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url
        if (!url) return next()
        const marker = `/${PDFJS_PUBLIC_PREFIX}/`
        const idx = url.indexOf(marker)
        if (idx === -1) return next()

        const subpath = url.slice(idx + marker.length)
        const filePath = resolvePdfjsAssetFile(pdfjsRoot, subpath)
        if (!filePath) return next()

        try {
          const content = readFileSync(filePath)
          const ext = extname(filePath).toLowerCase()
          res.statusCode = 200
          res.setHeader('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream')
          res.setHeader('Cache-Control', 'public, max-age=3600')
          res.end(content)
        } catch (err) {
          next(err)
        }
      })
    },

    closeBundle() {
      if (!resolvedOutDir) return
      copyPdfjsAssetsToDir(pdfjsRoot, resolvedOutDir)
    },
  }
}
