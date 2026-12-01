/**
 * Synchronous engine package resolver for `@deepseek-ai/libreoffice-kit`.
 *
 * Supports:
 * 1. Explicit search roots (options / tests)
 * 2. Electron packaged layout (`process.resourcesPath/app.asar.unpacked/node_modules/...`,
 *    `process.resourcesPath/app/node_modules/...`, `process.resourcesPath/node_modules/...`)
 * 3. Dev / monorepo layout (walking upward from module directory & `process.cwd()`)
 * 4. Standard Node `createRequire` fallback with `.asar` -> `.asar.unpacked` normalization
 *
 * Strictly obeys `@deepseek-ai/libreoffice-kit`'s `EnginePackageResolver` contract:
 * synchronous, returns absolute path to existing `package.json`, throws an Error with
 * `code = 'MODULE_NOT_FOUND'` when the requested package is not installed.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export interface EngineResolverOptions {
  /** Override `process.resourcesPath` (Electron packaged app resources dir). */
  resourcesPath?: string
  /** Additional root directories whose `node_modules/` should be searched first. */
  extraSearchRoots?: string[]
  /** Override starting directory for upward `node_modules` walk (defaults to this file's dir). */
  baseDir?: string
}

const PLATFORM_ENGINE_PACKAGES: Readonly<Record<string, string>> = {
  'win32-x64': '@deepseek-ai/libreoffice-kit-win32-x64',
  'win32-arm64': '@deepseek-ai/libreoffice-kit-win32-arm64',
  'darwin-arm64': '@deepseek-ai/libreoffice-kit-darwin-arm64',
  'darwin-x64': '@deepseek-ai/libreoffice-kit-darwin-x64',
  'linux-x64': '@deepseek-ai/libreoffice-kit-linux-x64-glibc',
  'linux-arm64': '@deepseek-ai/libreoffice-kit-linux-arm64-glibc',
}

export function resolvePlatformEnginePackageName(
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  return PLATFORM_ENGINE_PACKAGES[`${platform}-${arch}`]
}

/**
 * Normalize an `.asar` path to its `.asar.unpacked` counterpart when unpacked exists.
 */
export function preferUnpackedAsarPath(candidatePath: string): string {
  const unpacked = candidatePath.replace(/([\\/])app\.asar([\\/])/i, '$1app.asar.unpacked$2')
  if (unpacked !== candidatePath && existsSync(unpacked)) {
    return unpacked
  }
  return candidatePath
}

function getProcessResourcesPath(override?: string): string | undefined {
  if (override) return override
  const proc = process as NodeJS.Process & { resourcesPath?: string }
  return typeof proc.resourcesPath === 'string' && proc.resourcesPath.length > 0
    ? proc.resourcesPath
    : undefined
}

function splitPackageName(name: string): string[] {
  return name.split('/').filter(Boolean)
}

function collectCandidatePackageJsonPaths(name: string, options: EngineResolverOptions = {}): string[] {
  const segments = splitPackageName(name)
  const candidates: string[] = []
  const seen = new Set<string>()

  const pushCandidate = (p: string) => {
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

  // 1. Explicit search roots
  for (const root of options.extraSearchRoots ?? []) {
    if (!root) continue
    pushCandidate(join(root, 'node_modules', ...segments, 'package.json'))
    pushCandidate(join(root, ...segments, 'package.json'))
  }

  // 2. Electron packaged layout (asar.unpacked, asar: false app/node_modules, resources/node_modules)
  const resourcesPath = getProcessResourcesPath(options.resourcesPath)
  if (resourcesPath) {
    pushCandidate(join(resourcesPath, 'app.asar.unpacked', 'node_modules', ...segments, 'package.json'))
    pushCandidate(join(resourcesPath, 'app', 'node_modules', ...segments, 'package.json'))
    pushCandidate(join(resourcesPath, 'node_modules', ...segments, 'package.json'))
  }

  // 3. Upward walk from module dir and process.cwd()
  const startDirs: string[] = []
  if (options.baseDir) {
    startDirs.push(resolve(options.baseDir))
  } else if (typeof __dirname === 'string' && __dirname.length > 0) {
    startDirs.push(__dirname)
  }
  try {
    startDirs.push(process.cwd())
  } catch {
    // Ignore
  }

  for (const startDir of startDirs) {
    let current = startDir
    for (let depth = 0; depth < 16; depth += 1) {
      pushCandidate(join(current, 'node_modules', ...segments, 'package.json'))
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  return candidates
}

function createModuleNotFoundError(name: string): NodeJS.ErrnoException {
  const err = new Error(`Cannot find engine package '${name}'`) as NodeJS.ErrnoException
  err.code = 'MODULE_NOT_FOUND'
  return err
}

/**
 * Synchronously resolve the absolute `package.json` path of an `@deepseek-ai/libreoffice-kit*`
 * engine package. Throws an Error with `code = 'MODULE_NOT_FOUND'` if not installed.
 */
export function resolveEnginePackage(name: string, options: EngineResolverOptions = {}): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw createModuleNotFoundError(String(name))
  }

  const candidates = collectCandidatePackageJsonPaths(name, options)
  for (const candidate of candidates) {
    if (isAbsolute(candidate) && existsSync(candidate)) {
      return preferUnpackedAsarPath(candidate)
    }
  }

  // Fallback to Node module resolution from this file
  try {
    const requireBase =
      typeof __filename === 'string' && __filename.length > 0
        ? __filename
        : join(process.cwd(), 'package.json')
    const req = createRequire(requireBase)
    const resolved = req.resolve(`${name}/package.json`)
    const preferred = preferUnpackedAsarPath(resolved)
    if (isAbsolute(preferred) && existsSync(preferred)) {
      return preferred
    }
  } catch {
    // Fall through to MODULE_NOT_FOUND
  }

  throw createModuleNotFoundError(name)
}

/**
 * Create a bound synchronous `EnginePackageResolver` callback suitable for
 * `@deepseek-ai/libreoffice-kit`'s `createConverterFactory({ resolveEnginePackage })`.
 */
export function createEnginePackageResolver(
  options: EngineResolverOptions = {},
): (name: string) => string {
  return (name: string) => resolveEnginePackage(name, options)
}

/**
 * Resolve the ESM entry file (`lib/index.js`) of `@deepseek-ai/libreoffice-kit`
 * when running in packaged Electron or custom search roots. Returns `undefined`
 * if standard bare-specifier import should be used instead.
 */
export function resolveLibreOfficeKitEntry(options: EngineResolverOptions = {}): string | undefined {
  try {
    const pkgJsonPath = resolveEnginePackage('@deepseek-ai/libreoffice-kit', options)
    const entryPath = join(dirname(pkgJsonPath), 'lib', 'index.js')
    if (existsSync(entryPath)) {
      return entryPath
    }
  } catch {
    // Fall back to bare specifier
  }
  return undefined
}
