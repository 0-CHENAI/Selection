#!/usr/bin/env bun
/**
 * Regenerate SHA-256 hash-locked Python 3.12 requirements files for all 4
 * desktop target platforms using `uv pip compile --only-binary :all:`.
 *
 * Usage:
 *   bun scripts/build/office-python/regenerate-locks.ts
 *   bun scripts/build/office-python/regenerate-locks.ts --platform win32-x64
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const OFFICE_PYTHON_VERSION = '3.12'

export const OFFICE_PYTHON_TARGETS: Readonly<Record<string, string>> = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
}

const SCRIPT_DIR = import.meta.dir
const REPO_ROOT = join(SCRIPT_DIR, '../../..')
const REQUIREMENTS_IN = join(SCRIPT_DIR, 'requirements.in')

export function resolveUvExecutable(): string {
  const fromEnv = process.env.UV_BIN || process.env.CRAFT_UV
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const onPath = Bun.which('uv')
  if (onPath) return onPath

  const hostKey = `${process.platform}-${process.arch}`
  const binaryName = process.platform === 'win32' ? 'uv.exe' : 'uv'
  const bundled = join(REPO_ROOT, 'apps', 'electron', 'resources', 'bin', hostKey, binaryName)
  if (existsSync(bundled)) return bundled

  throw new Error(
    'Unable to locate `uv`. Install uv on PATH, set UV_BIN, or run host build asset download first.',
  )
}

export function lockfilePathForPlatform(platformKey: string): string {
  return join(SCRIPT_DIR, `requirements.${platformKey}.lock`)
}

export function buildUvCompileArgs(platformKey: string, triple: string): string[] {
  return [
    'pip',
    'compile',
    REQUIREMENTS_IN,
    '--generate-hashes',
    '--python-version',
    OFFICE_PYTHON_VERSION,
    '--python-platform',
    triple,
    '--only-binary',
    ':all:',
    '--custom-compile-command',
    'bun scripts/build/office-python/regenerate-locks.ts',
    '-o',
    lockfilePathForPlatform(platformKey),
  ]
}

async function compileTarget(uv: string, platformKey: string, triple: string): Promise<void> {
  const outPath = lockfilePathForPlatform(platformKey)
  const args = buildUvCompileArgs(platformKey, triple)

  console.log(`Compiling ${platformKey} (${triple})...`)
  const proc = Bun.spawn([uv, ...args], {
    cwd: REPO_ROOT,
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const exitCode = await proc.exited
  if (exitCode !== 0) {
    throw new Error(`uv pip compile failed for ${platformKey} (${triple}) with exit code ${exitCode}`)
  }

  // Normalize CRLF -> LF so lockfile SHA-256 hashes are identical across OSes.
  const normalized = readFileSync(outPath, 'utf8').replace(/\r\n/g, '\n')
  writeFileSync(outPath, normalized, 'utf8')
  console.log(`  Wrote ${outPath} ✓`)
}

async function main(): Promise<void> {
  const uv = resolveUvExecutable()
  const platformArgIdx = process.argv.indexOf('--platform')
  const requestedPlatform = platformArgIdx >= 0 ? process.argv[platformArgIdx + 1] : undefined

  const entries = requestedPlatform
    ? [[requestedPlatform, OFFICE_PYTHON_TARGETS[requestedPlatform]] as const]
    : Object.entries(OFFICE_PYTHON_TARGETS)

  for (const [platformKey, triple] of entries) {
    if (!triple) {
      throw new Error(
        `Unknown platform "${platformKey}". Expected one of: ${Object.keys(OFFICE_PYTHON_TARGETS).join(', ')}`,
      )
    }
    await compileTarget(uv, platformKey, triple)
  }

  console.log('\nAll requested Office Python lockfiles regenerated successfully.')
}

if (import.meta.main) {
  await main()
}
