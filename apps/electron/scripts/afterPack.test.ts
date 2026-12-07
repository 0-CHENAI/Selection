import { describe, expect, it } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { pruneForeignPlatformRuntimes, resolvePackagedResourcesRoot } = require('./afterPack.cjs') as {
  pruneForeignPlatformRuntimes: (
    context: { arch: string | number; electronPlatformName: string },
    resourcesRoot: string,
  ) => void
  resolvePackagedResourcesRoot: (context: {
    electronPlatformName: string
    appOutDir: string
    packager: { appInfo: { productFilename: string } }
  }) => string
}

const { copySharpRuntime } = require('./afterPack.cjs') as {
  copySharpRuntime: (context: { arch: string; electronPlatformName: string; packager: { projectDir: string } }, resourcesRoot: string) => void
}

const { copyAgentRuntimes } = require('./afterPack.cjs') as {
  copyAgentRuntimes: (context: { electronPlatformName: string; packager: { projectDir: string } }, resourcesRoot: string) => void
}

const { copyLibreOfficeKitRuntime } = require('./afterPack.cjs') as {
  copyLibreOfficeKitRuntime: (
    context: { arch: string | number; electronPlatformName: string; packager: { projectDir: string } },
    resourcesRoot: string,
  ) => void
}

describe('afterPack runtime packaging and pruning', () => {
  it('ships the subprocesses and Bun even when the builder filtered native dependencies', () => {
    const root = mkdtempSync(join(tmpdir(), 'selection-agent-package-'))
    try {
      const projectDir = join(root, 'project')
      const resourcesRoot = join(root, 'packed')
      const context = { electronPlatformName: 'darwin', packager: { projectDir } }
      expect(() => copyAgentRuntimes(context, resourcesRoot)).toThrow('Required agent runtime')
      const files = ['resources/session-mcp-server/index.js', 'resources/pi-agent-server/index.js',
        'resources/pi-agent-server/image-resize-worker.js', 'resources/pi-agent-server/read-image-resize-worker.js', 'resources/pi-agent-server/photon_rs_bg.wasm',
        'resources/pi-agent-server/node_modules/koffi/native.node', 'vendor/bun/bun',
        'node_modules/@vscode/ripgrep/bin/rg']
      for (const file of files) {
        mkdirSync(join(projectDir, file, '..'), { recursive: true })
        writeFileSync(join(projectDir, file), file)
      }
      copyAgentRuntimes(context, resourcesRoot)
      for (const file of files) expect(readFileSync(join(resourcesRoot, 'app', file), 'utf8')).toBe(file)
      rmSync(join(projectDir, 'resources/pi-agent-server/photon_rs_bg.wasm'))
      expect(() => copyAgentRuntimes(context, resourcesRoot)).toThrow('Packaged agent runtime is missing')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('copies the target sharp binding into the packaged app and rejects missing bindings', () => {
    const root = mkdtempSync(join(tmpdir(), 'selection-sharp-package-'))
    try {
      const projectDir = join(root, 'apps', 'electron')
      const resourcesRoot = join(root, 'packed', 'resources')
      const source = join(root, 'node_modules', '@img')
      mkdirSync(join(root, 'node_modules', 'sharp'), { recursive: true })
      writeFileSync(join(root, 'node_modules', 'sharp', 'package.json'), JSON.stringify({ optionalDependencies: {
        '@img/sharp-win32-x64': '0.34.5',
      } }))
      mkdirSync(join(source, 'sharp-win32-x64', 'lib'), { recursive: true })
      const repoSharpWin = join(import.meta.dir, '../../../node_modules/@img/sharp-win32-x64')
      const useRealHostSharp = process.platform === 'win32' && process.arch === 'x64' && existsSync(join(repoSharpWin, 'package.json'))
      writeFileSync(
        join(source, 'sharp-win32-x64', 'package.json'),
        useRealHostSharp ? readFileSync(join(repoSharpWin, 'package.json'), 'utf8') : '{}',
      )
      const context = { arch: 'x64', electronPlatformName: 'win32', packager: { projectDir } }
      expect(() => copySharpRuntime(context, resourcesRoot)).toThrow('binding is missing')
      if (useRealHostSharp) {
        cpSync(join(repoSharpWin, 'lib', 'sharp-win32-x64.node'), join(source, 'sharp-win32-x64', 'lib', 'sharp-win32-x64.node'))
      } else {
        writeFileSync(join(source, 'sharp-win32-x64', 'lib', 'sharp-win32-x64.node'), 'native binding')
      }
      expect(() => copySharpRuntime(context, resourcesRoot)).toThrow('libvips DLL is missing')
      if (useRealHostSharp) {
        cpSync(join(repoSharpWin, 'lib'), join(source, 'sharp-win32-x64', 'lib'), { recursive: true })
      } else {
        writeFileSync(join(source, 'sharp-win32-x64', 'lib', 'libvips-42.dll'), 'native dependency')
      }
      copySharpRuntime(context, resourcesRoot)
      expect(existsSync(join(resourcesRoot, 'app', 'node_modules', '@img', 'sharp-win32-x64', 'lib', 'sharp-win32-x64.node'))).toBe(true)
    } finally {
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        // On Windows, a dynamically loaded .node DLL stays locked until process exit.
      }
    }
  })
  it('never recursively packages prior desktop release directories', () => {
    const config = readFileSync(join(import.meta.dir, '../electron-builder.yml'), 'utf8')
    expect(config).toContain('- "!release/**"')
    expect(config).toContain('- "!release-swarm-preview/**"')
    expect(config.match(/- "!\*\*\/resources\/scripts\/tests\/\*\*"/g)).toHaveLength(4)
    expect(config.match(/- "!\*\*\/__pycache__\/\*\*"/g)).toHaveLength(4)
    expect(config.match(/^    - dist\/\*\*\/\*$/gm)).toHaveLength(3)
  })

  it('resolves the macOS resources path from the configured product filename', () => {
    expect(resolvePackagedResourcesRoot({
      electronPlatformName: 'darwin',
      appOutDir: '/tmp/out',
      packager: { appInfo: { productFilename: 'Selection Swarm Preview' } },
    })).toBe(join('/tmp/out', 'Selection Swarm Preview.app', 'Contents', 'Resources'))
  })

  it('keeps only the target platform runtime in every packaged resource copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'selection-after-pack-'))
    try {
      for (const relativeBin of ['app/resources/bin', 'app/dist/resources/bin']) {
        for (const target of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']) {
          const directory = join(root, relativeBin, target)
          mkdirSync(directory, { recursive: true })
          writeFileSync(join(directory, 'uv'), target)
        }
      }

      pruneForeignPlatformRuntimes({ electronPlatformName: 'darwin', arch: 'arm64' }, root)
      for (const relativeBin of ['app/resources/bin', 'app/dist/resources/bin']) {
        expect(existsSync(join(root, relativeBin, 'darwin-arm64', 'uv'))).toBe(true)
        expect(existsSync(join(root, relativeBin, 'darwin-x64'))).toBe(false)
        expect(existsSync(join(root, relativeBin, 'win32-x64'))).toBe(false)
        expect(existsSync(join(root, relativeBin, 'linux-x64'))).toBe(false)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('copies single-platform LibreOfficeKit runtime, prunes foreign frame-forwarding prebuilds, and fails closed on unsupported targets', () => {
    expect(() => copyLibreOfficeKitRuntime(
      { electronPlatformName: 'linux', arch: 'arm64', packager: { projectDir: '/definitely-not-a-package' } },
      '/definitely-not-a-package',
    )).toThrow('Unsupported packaged LibreOfficeKit target')

    const root = mkdtempSync(join(tmpdir(), 'selection-lokit-package-'))
    try {
      const projectDir = join(root, 'apps', 'electron')
      const resourcesRoot = join(root, 'packed', 'resources')
      const nm = join(root, 'node_modules')
      const metaSrc = join(nm, '@deepseek-ai', 'libreoffice-kit')
      const engineSrc = join(nm, '@deepseek-ai', 'libreoffice-kit-darwin-arm64')

      mkdirSync(join(metaSrc, 'lib'), { recursive: true })
      mkdirSync(join(metaSrc, 'frame-forwarding', 'prebuilds', 'darwin-arm64'), { recursive: true })
      mkdirSync(join(metaSrc, 'frame-forwarding', 'prebuilds', 'win32-x64'), { recursive: true })
      writeFileSync(join(metaSrc, 'package.json'), JSON.stringify({
        name: '@deepseek-ai/libreoffice-kit',
        version: '0.2.4',
        dependencies: { fontkit: '^2.0.0', saxes: '^6.0.0', fflate: '^0.8.2' },
        optionalDependencies: { '@deepseek-ai/libreoffice-kit-darwin-arm64': '0.2.4' },
      }))
      for (const rel of ['LICENSE', 'NOTICE', 'lib/index.js', 'lib/worker.js', 'lib/font-snapshot-worker.js']) {
        writeFileSync(join(metaSrc, rel), rel)
      }
      writeFileSync(join(metaSrc, 'frame-forwarding', 'prebuilds', 'darwin-arm64', 'native.node'), 'darwin')
      writeFileSync(join(metaSrc, 'frame-forwarding', 'prebuilds', 'win32-x64', 'native.node'), 'win')

      for (const dep of ['fontkit', 'saxes', 'fflate']) {
        mkdirSync(join(nm, dep), { recursive: true })
        writeFileSync(join(nm, dep, 'package.json'), JSON.stringify({ name: dep, version: '1.0.0' }))
      }

      mkdirSync(join(engineSrc, 'bin'), { recursive: true })
      mkdirSync(join(engineSrc, 'licenses'), { recursive: true })
      mkdirSync(join(engineSrc, 'sources'), { recursive: true })
      writeFileSync(join(engineSrc, 'package.json'), JSON.stringify({ name: '@deepseek-ai/libreoffice-kit-darwin-arm64', version: '0.2.4' }))
      writeFileSync(join(engineSrc, 'prebuilds.json'), JSON.stringify({
        schemaVersion: 1,
        status: 'built',
        version: '0.2.4',
        platform: 'darwin-arm64',
        engine: { kind: 'native', executable: 'bin/soffice' },
      }))
      writeFileSync(join(engineSrc, 'bin', 'soffice'), 'binary')
      for (const rel of [
        'licenses/LibreOffice-MPL-2.0.txt',
        'licenses/DeepSeek-Harness-MIT.txt',
        'licenses/LibreOffice-third-party.html',
        'sources/core-source.json',
      ]) {
        writeFileSync(join(engineSrc, rel), rel)
      }

      copyLibreOfficeKitRuntime({ electronPlatformName: 'darwin', arch: 'arm64', packager: { projectDir } }, resourcesRoot)
      const destNm = join(resourcesRoot, 'app', 'node_modules')
      expect(existsSync(join(destNm, '@deepseek-ai', 'libreoffice-kit', 'frame-forwarding', 'prebuilds', 'darwin-arm64', 'native.node'))).toBe(true)
      expect(existsSync(join(destNm, '@deepseek-ai', 'libreoffice-kit', 'frame-forwarding', 'prebuilds', 'win32-x64'))).toBe(false)
      expect(existsSync(join(destNm, '@deepseek-ai', 'libreoffice-kit-darwin-arm64', 'bin', 'soffice'))).toBe(true)
      expect(existsSync(join(destNm, 'koffi'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

})
