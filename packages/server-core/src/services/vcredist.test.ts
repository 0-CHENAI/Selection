import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkVCRedistInstalled } from './vcredist.ts'

let originalPlatform: PropertyDescriptor | undefined
let originalArch: PropertyDescriptor | undefined
let tempDirs: string[] = []

function makeTempSysRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vcredist-test-'))
  tempDirs.push(dir)
  return dir
}

function setPlatform(value: string) {
  Object.defineProperty(process, 'platform', { value, configurable: true })
}

function setArch(value: string) {
  Object.defineProperty(process, 'arch', { value, configurable: true })
}

describe('checkVCRedistInstalled', () => {
  beforeEach(() => {
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    originalArch = Object.getOwnPropertyDescriptor(process, 'arch')
  })

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
    if (originalArch) Object.defineProperty(process, 'arch', originalArch)
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs = []
  })

  it('returns installed=true on non-Windows platforms', () => {
    setPlatform('darwin')
    const result = checkVCRedistInstalled()
    expect(result.installed).toBe(true)
    expect(result.message).toContain('Not applicable')
    expect(result.downloadUrl).toBeUndefined()
  })

  it('returns installed=true when both vcruntime140.dll and msvcp140.dll exist in System32', () => {
    const fakeRoot = makeTempSysRoot()
    const sys32 = join(fakeRoot, 'System32')
    mkdirSync(sys32, { recursive: true })
    writeFileSync(join(sys32, 'vcruntime140.dll'), 'stub')
    writeFileSync(join(sys32, 'msvcp140.dll'), 'stub')

    const result = checkVCRedistInstalled({
      platform: 'win32',
      arch: 'x64',
      systemRoot: fakeRoot,
    })

    expect(result.installed).toBe(true)
    expect(result.message).toContain('vcruntime140.dll')
    expect(result.message).toContain('msvcp140.dll')
    expect(result.downloadUrl).toBeUndefined()
  })

  it('does NOT treat 32-bit SysWOW64 DLLs as installed on Windows x64', () => {
    const fakeRoot = makeTempSysRoot()
    const wow64 = join(fakeRoot, 'SysWOW64')
    mkdirSync(wow64, { recursive: true })
    writeFileSync(join(wow64, 'vcruntime140.dll'), '32-bit stub')
    writeFileSync(join(wow64, 'msvcp140.dll'), '32-bit stub')

    const result = checkVCRedistInstalled({
      platform: 'win32',
      arch: 'x64',
      systemRoot: fakeRoot,
    })

    expect(result.installed).toBe(false)
    expect(result.missingDlls).toEqual(['vcruntime140.dll', 'msvcp140.dll'])
    expect(result.downloadUrl).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe')
    expect(result.message).toContain('not installed')
    expect(result.message).toContain('System32')
  })

  it('returns installed=false when System32 has vcruntime140.dll but is missing msvcp140.dll', () => {
    const fakeRoot = makeTempSysRoot()
    const sys32 = join(fakeRoot, 'System32')
    mkdirSync(sys32, { recursive: true })
    writeFileSync(join(sys32, 'vcruntime140.dll'), 'stub')

    const result = checkVCRedistInstalled({
      platform: 'win32',
      arch: 'x64',
      systemRoot: fakeRoot,
    })

    expect(result.installed).toBe(false)
    expect(result.missingDlls).toEqual(['msvcp140.dll'])
    expect(result.message).toContain('msvcp140.dll')
    expect(result.downloadUrl).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe')
  })

  it('returns installed=true on the real Windows host when System32 has both DLLs', () => {
    if (process.platform !== 'win32') return

    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const hasBoth =
      existsSync(join(sysRoot, 'System32', 'vcruntime140.dll')) &&
      existsSync(join(sysRoot, 'System32', 'msvcp140.dll'))

    const result = checkVCRedistInstalled()
    expect(result.installed).toBe(hasBoth)
    if (hasBoth) {
      expect(result.message).toContain('vcruntime140.dll')
      expect(result.message).toContain('msvcp140.dll')
    }
  })

  it('returns correct x64 download URL when DLLs are missing via SystemRoot env', () => {
    if (process.platform !== 'win32') return

    const origSystemRoot = process.env.SystemRoot
    process.env.SystemRoot = join(process.cwd(), '__nonexistent_sysroot__')
    setArch('x64')

    try {
      const result = checkVCRedistInstalled()
      expect(result.installed).toBe(false)
      expect(result.downloadUrl).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe')
      expect(result.message).toContain('not installed')
    } finally {
      if (origSystemRoot !== undefined) {
        process.env.SystemRoot = origSystemRoot
      } else {
        delete process.env.SystemRoot
      }
    }
  })

  it('returns correct ARM64 download URL on ARM64 architecture', () => {
    const fakeRoot = makeTempSysRoot()
    const result = checkVCRedistInstalled({
      platform: 'win32',
      arch: 'arm64',
      systemRoot: fakeRoot,
    })

    expect(result.installed).toBe(false)
    expect(result.downloadUrl).toBe('https://aka.ms/vs/17/release/vc_redist.arm64.exe')
    expect(result.message).toContain('arm64')
  })
})
