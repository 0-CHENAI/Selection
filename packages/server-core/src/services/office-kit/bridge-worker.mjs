/**
 * Lightweight resident ESM Node (>=22.19) JSON-RPC bridge worker for Bun hosts
 * (`packages/server` and `bun test`).
 *
 * Protocol: newline-delimited JSON over stdin/stdout.
 * stdout is strictly reserved for JSON-RPC response frames; diagnostics go to stderr.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLATFORM_ENGINE_PACKAGES = {
  'win32-x64': '@deepseek-ai/libreoffice-kit-win32-x64',
  'win32-arm64': '@deepseek-ai/libreoffice-kit-win32-arm64',
  'darwin-arm64': '@deepseek-ai/libreoffice-kit-darwin-arm64',
  'darwin-x64': '@deepseek-ai/libreoffice-kit-darwin-x64',
  'linux-x64': '@deepseek-ai/libreoffice-kit-linux-x64-glibc',
  'linux-arm64': '@deepseek-ai/libreoffice-kit-linux-arm64-glibc',
}

let initConfig = {}
let lokModulePromise = null
let factoryPromise = null
const idleConverters = []
const allConverters = new Set()
const inFlight = new Map()
let disposed = false

function preferUnpackedAsar(candidatePath) {
  const unpacked = candidatePath.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
  if (unpacked !== candidatePath && existsSync(unpacked)) {
    return unpacked
  }
  return candidatePath
}

function resolveEnginePackageSync(name) {
  const segments = String(name).split('/').filter(Boolean)
  const candidates = []
  const seen = new Set()

  const add = p => {
    const abs = resolve(p)
    const unpacked = abs.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
    if (unpacked !== abs && !seen.has(unpacked)) {
      seen.add(unpacked)
      candidates.push(unpacked)
    }
    if (!seen.has(abs)) {
      seen.add(abs)
      candidates.push(abs)
    }
  }

  for (const root of initConfig.extraSearchRoots ?? []) {
    if (!root) continue
    add(join(root, 'node_modules', ...segments, 'package.json'))
    add(join(root, ...segments, 'package.json'))
  }

  const resourcesPath = initConfig.resourcesPath
  if (resourcesPath) {
    add(join(resourcesPath, 'app.asar.unpacked', 'node_modules', ...segments, 'package.json'))
    add(join(resourcesPath, 'app', 'node_modules', ...segments, 'package.json'))
    add(join(resourcesPath, 'node_modules', ...segments, 'package.json'))
  }

  const startDirs = [dirname(fileURLToPath(import.meta.url))]
  try {
    startDirs.push(process.cwd())
  } catch {
    // ignore
  }

  for (const startDir of startDirs) {
    let current = startDir
    for (let depth = 0; depth < 16; depth += 1) {
      add(join(current, 'node_modules', ...segments, 'package.json'))
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  for (const candidate of candidates) {
    if (isAbsolute(candidate) && existsSync(candidate)) {
      return preferUnpackedAsar(candidate)
    }
  }

  try {
    const req = createRequire(import.meta.url)
    const resolved = req.resolve(`${name}/package.json`)
    const preferred = preferUnpackedAsar(resolved)
    if (isAbsolute(preferred) && existsSync(preferred)) {
      return preferred
    }
  } catch {
    // fall through
  }

  const err = new Error(`Cannot find engine package '${name}'`)
  err.code = 'MODULE_NOT_FOUND'
  throw err
}

function buildConverterOptions() {
  const opts = {
    resolveEnginePackage: resolveEnginePackageSync,
  }
  const copyKeys = [
    'timeoutMs',
    'maxInputBytes',
    'maxOutputBytes',
    'maxArchiveEntries',
    'maxUncompressedBytes',
    'fontMetadataCacheDirectory',
    'maxFontMetadataCacheBytes',
    'maxFontResolutionEntries',
    'fontFallbacks',
  ]
  for (const key of copyKeys) {
    if (initConfig[key] !== undefined) {
      opts[key] = initConfig[key]
    }
  }
  return opts
}

async function loadLokModule() {
  if (!lokModulePromise) {
    lokModulePromise = (async () => {
      try {
        const pkgJson = resolveEnginePackageSync('@deepseek-ai/libreoffice-kit')
        const entry = join(dirname(pkgJson), 'lib', 'index.js')
        if (existsSync(entry)) {
          return await import(pathToFileURL(entry).href)
        }
      } catch {
        // fallback to bare specifier
      }
      return await import('@deepseek-ai/libreoffice-kit')
    })().catch(error => {
      lokModulePromise = null
      throw error
    })
  }
  return lokModulePromise
}

async function getFactory() {
  if (disposed) {
    const err = new Error('Bridge worker has been disposed')
    err.code = 'unavailable'
    throw err
  }
  if (!factoryPromise) {
    factoryPromise = (async () => {
      const mod = await loadLokModule()
      return await mod.createConverterFactory(buildConverterOptions())
    })().catch(error => {
      factoryPromise = null
      throw error
    })
  }
  return factoryPromise
}

async function withConverter(signal, fn) {
  const factory = await getFactory()
  if (signal?.aborted) {
    const err = new Error('Operation cancelled')
    err.name = 'AbortError'
    throw err
  }
  let converter = idleConverters.pop()
  if (!converter) {
    converter = await factory.create()
    allConverters.add(converter)
  }
  try {
    return await fn(converter)
  } finally {
    if (!disposed && allConverters.has(converter)) {
      idleConverters.push(converter)
    }
  }
}

function writeFrame(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

function serializeError(error) {
  const obj = error && typeof error === 'object' ? error : null
  return {
    name: typeof obj?.name === 'string' ? obj.name : 'Error',
    code: typeof obj?.code === 'string' ? obj.code : 'failed',
    message: error instanceof Error ? error.message : String(error),
  }
}

async function handleRequest(req) {
  const { id, method, params = {} } = req

  if (method === 'cancel') {
    const target = inFlight.get(params.targetId)
    if (target) target.abort()
    return
  }

  if (method === 'init') {
    initConfig = params ?? {}
    writeFrame({ id, ok: true, result: { nodeVersion: process.versions.node } })
    return
  }

  if (method === 'dispose') {
    await shutdown()
    writeFrame({ id, ok: true, result: null })
    setImmediate(() => process.exit(0))
    return
  }

  const controller = new AbortController()
  inFlight.set(id, controller)

  try {
    let result
    if (method === 'discoverRuntime') {
      const enginePackage = PLATFORM_ENGINE_PACKAGES[`${process.platform}-${process.arch}`]
      let enginePath
      if (enginePackage) {
        try {
          enginePath = resolveEnginePackageSync(enginePackage)
        } catch {
          // ignore
        }
      }
      try {
        const mod = await loadLokModule()
        const info = await mod.discoverRuntime(buildConverterOptions())
        result = {
          available: true,
          backend: info.backend,
          transport: 'node-bridge',
          enginePackage,
          enginePath,
          version: info.version,
        }
      } catch (error) {
        result = {
          available: false,
          backend: null,
          transport: 'node-bridge',
          enginePackage,
          enginePath,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    } else if (method === 'renderPdf') {
      result = await withConverter(controller.signal, async converter => {
        const res = await converter.render(
          { inputPath: params.inputPath, outputPath: params.outputPath },
          controller.signal,
        )
        return {
          backend: res.backend,
          missingFonts: [...res.missingFonts],
          pageCount: res.pageCount ?? 1,
        }
      })
    } else if (method === 'renderImages') {
      result = await withConverter(controller.signal, async converter => {
        const res = await converter.renderImages(
          {
            inputPath: params.inputPath,
            outputDir: params.outputDir,
            ...(params.pages !== undefined ? { pages: params.pages } : {}),
            ...(params.sheet !== undefined ? { sheet: params.sheet } : {}),
            ...(params.range !== undefined ? { range: params.range } : {}),
            ...(params.dpi !== undefined ? { dpi: params.dpi } : {}),
            ...(params.maxPages !== undefined ? { maxPages: params.maxPages } : {}),
          },
          controller.signal,
        )
        return {
          backend: res.backend,
          rasterEngine: res.rasterEngine,
          dpi: res.dpi,
          pageCount: res.pageCount,
          images: res.images.map(img => ({
            index: img.index,
            ...(img.page !== undefined ? { page: img.page } : {}),
            ...(img.sheet !== undefined ? { sheet: img.sheet } : {}),
            ...(img.range !== undefined ? { range: img.range } : {}),
            ...(img.rtl !== undefined ? { rtl: img.rtl } : {}),
            path: img.path,
            width: img.width,
            height: img.height,
            byteLength: img.byteLength,
          })),
          missingFonts: [...res.missingFonts],
        }
      })
    } else if (method === 'convert') {
      result = await withConverter(controller.signal, async converter => {
        const res = await converter.convert(
          {
            inputPath: params.inputPath,
            outputPath: params.outputPath,
            ...(params.sheet !== undefined ? { sheet: params.sheet } : {}),
          },
          controller.signal,
        )
        return {
          backend: res.backend,
          missingFonts: [...res.missingFonts],
          ...(res.pageCount !== undefined ? { pageCount: res.pageCount } : {}),
        }
      })
    } else if (method === 'recalculate') {
      result = await withConverter(controller.signal, async converter => {
        const res = await converter.recalculate(
          { inputPath: params.inputPath, outputPath: params.outputPath },
          controller.signal,
        )
        return {
          backend: res.backend,
          missingFonts: [...res.missingFonts],
        }
      })
    } else {
      const err = new Error(`Unknown bridge method: ${method}`)
      err.code = 'invalid-request'
      throw err
    }

    writeFrame({ id, ok: true, result })
  } catch (error) {
    writeFrame({ id, ok: false, error: serializeError(error) })
  } finally {
    inFlight.delete(id)
  }
}

async function shutdown() {
  if (disposed) return
  disposed = true
  for (const controller of inFlight.values()) {
    controller.abort()
  }
  inFlight.clear()
  idleConverters.length = 0
  allConverters.clear()
  const fp = factoryPromise
  factoryPromise = null
  if (fp) {
    try {
      const factory = await fp
      await factory.dispose()
    } catch {
      // ignore
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch (error) {
    process.stderr.write(`[office-kit-bridge] invalid JSON frame: ${error}\n`)
    return
  }
  void handleRequest(req)
})

rl.on('close', () => {
  void shutdown().finally(() => process.exit(0))
})
