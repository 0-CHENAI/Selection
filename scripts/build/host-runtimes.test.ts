import { describe, expect, it } from 'bun:test'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DUGITE_NATIVE_VERSION,
  GIT_FOR_WINDOWS_VERSION,
  HOST_RUNTIME_TREE_FORMAT,
  OFFICE_PACKAGES_MANIFEST_FILE,
  PYTHON_MINOR_VERSION,
  PYTHON_STANDALONE_TAG,
  PYTHON_STANDALONE_VERSION,
  buildOfficePythonInstallArgs,
  computeLockfileSha256,
  configureOfficePythonMatplotlibCjk,
  copyRuntimeTree,
  getGitArtifact,
  getOfficePythonLockfilePath,
  getPythonArtifact,
  getPythonRuntimeSpec,
  getPythonSitePackagesDir,
  hasHostRuntimeArtifacts,
  parseOfficePythonLockfile,
  pruneOfficePythonSitePackages,
  replaceTree,
  resolveBundleConfig,
  shouldPreserveRuntimeSymlinks,
  stampMatches,
  writeOfficePackagesManifest,
} from './host-runtimes.ts'

const repoRoot = join(import.meta.dir, '../..')

describe('bundled host runtime artifacts', () => {
  it('maps desktop targets to pinned Git downloads', () => {
    const mac = getGitArtifact('darwin', 'arm64')
    expect(mac.fileName).toContain('macOS-arm64.tar.gz')
    expect(mac.url).toContain(`releases/download/${DUGITE_NATIVE_VERSION}/`)
    expect(mac.sha256).toHaveLength(64)

    const intel = getGitArtifact('darwin', 'x64')
    expect(intel.fileName).toContain('macOS-x64.tar.gz')

    const win = getGitArtifact('win32', 'x64')
    expect(win.fileName).toBe('Git-2.56.1-64-bit.tar.bz2')
    expect(win.url).toContain(GIT_FOR_WINDOWS_VERSION)
    expect(win.sha256).toBe('d7d89e69855f00e73d957b513c49538a420c465c84b9d212cf1add400eecdf54')
  })

  it('maps desktop targets to python-build-standalone 3.12 install_only_stripped', () => {
    const mac = getPythonArtifact('darwin', 'arm64')
    expect(mac.fileName).toBe(
      `cpython-${PYTHON_STANDALONE_VERSION}+${PYTHON_STANDALONE_TAG}-aarch64-apple-darwin-install_only_stripped.tar.gz`,
    )
    expect(mac.url).toContain(`/download/${PYTHON_STANDALONE_TAG}/`)
    expect(mac.sha256).toHaveLength(64)

    const win = getPythonArtifact('win32', 'x64')
    expect(win.fileName).toContain('x86_64-pc-windows-msvc-install_only_stripped')
  })

  it('rejects unsupported targets', () => {
    expect(() => getGitArtifact('win32', 'arm64')).toThrow('win32-arm64')
    expect(() => getPythonArtifact('linux', 'arm64')).toThrow('linux-arm64')
    expect(hasHostRuntimeArtifacts('darwin', 'arm64')).toBe(true)
    expect(hasHostRuntimeArtifacts('win32', 'x64')).toBe(true)
    expect(hasHostRuntimeArtifacts('linux', 'arm64')).toBe(false)
  })

  it('honors SELECTION_BUNDLE_PLATFORM for cross-compiles', () => {
    const previousPlatform = process.env.SELECTION_BUNDLE_PLATFORM
    const previousArch = process.env.SELECTION_BUNDLE_ARCH
    process.env.SELECTION_BUNDLE_PLATFORM = 'win32'
    process.env.SELECTION_BUNDLE_ARCH = 'x64'
    try {
      const config = resolveBundleConfig({
        upload: false,
        uploadLatest: false,
        uploadScript: false,
        rootDir: repoRoot,
        electronDir: join(repoRoot, 'apps/electron'),
      })
      expect(config.platform).toBe('win32')
      expect(config.arch).toBe('x64')
    } finally {
      if (previousPlatform === undefined) delete process.env.SELECTION_BUNDLE_PLATFORM
      else process.env.SELECTION_BUNDLE_PLATFORM = previousPlatform
      if (previousArch === undefined) delete process.env.SELECTION_BUNDLE_ARCH
      else process.env.SELECTION_BUNDLE_ARCH = previousArch
    }
  })

  it('packages vendor git/python via extraResources and afterPack', () => {
    const builder = readFileSync(join(repoRoot, 'apps/electron/electron-builder.yml'), 'utf8')
    const filesIncludes = builder.split('\n').filter((line) =>
      /^\s+- vendor\/(?:git|python)/.test(line) && !line.includes('!'),
    )
    expect(filesIncludes).toEqual([])
    expect(builder).toContain('from: vendor/git')
    expect(builder).toContain('to: app/vendor/git')
    expect(builder).toContain('from: vendor/python')
    expect(builder).toContain('to: app/vendor/python')
    expect(builder).toContain('!vendor/git/**/*')
    expect(builder).toContain('!vendor/python/**/*')
    expect(builder).toMatch(/^asar: false$/m)
    expect(builder).toContain('asarUnpack:')
    expect(builder).toContain('- vendor/**')

    const afterPack = readFileSync(join(repoRoot, 'apps/electron/scripts/afterPack.cjs'), 'utf8')
    expect(afterPack).toContain('vendor/git')
    expect(afterPack).toContain('vendor/python')
    expect(afterPack).toContain('copyRuntimeTree')
    expect(afterPack).toContain('shouldPreserveRuntimeSymlinks')
    expect(afterPack).not.toMatch(/copyHostRuntime[\s\S]{0,400}dereference:\s*true/)
  })

  it('wires Git/Python downloads into package, copy-assets, electron-dev, and main PATH', () => {
    const pkg = readFileSync(join(repoRoot, 'scripts/package-desktop.ts'), 'utf8')
    expect(pkg).toContain('bundleRuntimePlatform(config)')
    expect(pkg).toContain('downloadHostRuntimes(config)')

    const copy = readFileSync(join(repoRoot, 'apps/electron/scripts/copy-assets.ts'), 'utf8')
    expect(copy).toContain('resolveBundleConfig')
    expect(copy).toContain('downloadHostRuntimesIfSupported')

    const dev = readFileSync(join(repoRoot, 'scripts/electron-dev.ts'), 'utf8')
    expect(dev).toContain('downloadHostRuntimesIfSupported')

    const main = readFileSync(join(repoRoot, 'apps/electron/src/main/index.ts'), 'utf8')
    expect(main).toContain('applyHostTools')
    expect(main).toContain('ensureUserPythonVenv')
    expect(main).toContain('UV_PYTHON_DOWNLOADS=never')

    const serverBuild = readFileSync(join(repoRoot, 'scripts/build-server.ts'), 'utf8')
    expect(serverBuild).toContain('downloadHostRuntimesForServer')
    expect(serverBuild).toContain('$ROOT/vendor/git/bin')
    expect(serverBuild).toContain('$ROOT/vendor/python/bin')

    const serverIndex = readFileSync(join(repoRoot, 'packages/server/src/index.ts'), 'utf8')
    expect(serverIndex).toContain('applyHostTools')
    expect(serverIndex).toContain('ensureUserPythonVenv')
  })

  it('uses CRAFT_OFFICE_PYTHON -s offline fast path and keeps quoted uv fallback', () => {
    const binDir = join(repoRoot, 'apps/electron/resources/bin')
    const wrappers: Array<[string, string]> = [
      ['markitdown', 'markitdown_cli.py'],
      ['pdf-tool', 'pdf_tool.py'],
      ['img-tool', 'img_tool.py'],
      ['doc-diff', 'doc_diff.py'],
      ['ical-tool', 'ical_tool.py'],
    ]
    for (const [name, script] of wrappers) {
      const sh = readFileSync(join(binDir, name), 'utf8')
      expect(sh).toContain('if [ -n "${CRAFT_OFFICE_PYTHON:-}" ] && [ -x "$CRAFT_OFFICE_PYTHON" ]')
      expect(sh).toContain(`exec "$CRAFT_OFFICE_PYTHON" -s "$CRAFT_SCRIPTS/${script}" "$@"`)
      expect(sh).toContain('PYTHON="${UV_PYTHON:-3.12}"')
      expect(sh).toContain('exec "$CRAFT_UV" run --python "$PYTHON"')
      const cmd = readFileSync(join(binDir, `${name}.cmd`), 'utf8')
      expect(cmd).toContain('if defined CRAFT_OFFICE_PYTHON')
      expect(cmd).toContain(`"%CRAFT_OFFICE_PYTHON%" -s "%CRAFT_SCRIPTS%\\${script}" %*`)
      expect(cmd).toContain('if defined UV_PYTHON')
      expect(cmd).toContain('"%CRAFT_UV%" run --python "%UV_PYTHON%"')
    }
  })

  it('redirects isolated-shell pip writes away from userData PYTHONUSERBASE', () => {
    const darwin = readFileSync(join(repoRoot, 'packages/shared/src/utils/isolated-shell.ts'), 'utf8')
    expect(darwin).toContain('withIsolatedPythonHome')
    const windows = readFileSync(join(repoRoot, 'packages/shared/src/utils/windows-isolated-shell.ts'), 'utf8')
    expect(windows).toContain('withIsolatedPythonHome')
    const sandbox = readFileSync(join(repoRoot, 'packages/session-tools-core/src/runtime/sandbox-env.ts'), 'utf8')
    expect(sandbox).toContain('env.PYTHONUSERBASE = join(dataDir, \'python-user\')')
  })

  it('ships Git GPL and Python PSF license files', () => {
    const notice = readFileSync(join(repoRoot, 'apps/electron/resources/licenses/NOTICE.txt'), 'utf8')
    expect(notice).toContain('GNU General Public License v2')
    expect(notice).toContain('Python Software Foundation')
    const gitCopying = readFileSync(join(repoRoot, 'apps/electron/resources/licenses/git/COPYING'), 'utf8')
    expect(gitCopying).toContain('GNU GENERAL PUBLIC LICENSE')
    const pythonLicense = readFileSync(join(repoRoot, 'apps/electron/resources/licenses/python/LICENSE'), 'utf8')
    expect(pythonLicense).toContain('PYTHON SOFTWARE FOUNDATION LICENSE')
  })
})

const canCreateSymlinks = (() => {
  if (process.platform !== 'win32') return true
  const probe = mkdtempSync(join(tmpdir(), 'symlink-probe-'))
  try {
    writeFileSync(join(probe, 'target'), 'ok')
    symlinkSync('target', join(probe, 'link'))
    return true
  } catch {
    return false
  } finally {
    rmSync(probe, { recursive: true, force: true })
  }
})()

describe('copyRuntimeTree', () => {
  it.skipIf(!canCreateSymlinks)('preserves POSIX in-tree file symlinks and skips unsafe or dangling links', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'git-runtime-preserve-'))
    try {
      const source = join(tmp, 'extract')
      const dest = join(tmp, 'vendor-git')
      mkdirSync(join(source, 'bin'), { recursive: true })
      mkdirSync(join(source, 'libexec', 'git-core'), { recursive: true })
      mkdirSync(join(source, 'dev'), { recursive: true })
      writeFileSync(join(source, 'libexec', 'git-core', 'git'), 'git-binary', { mode: 0o755 })
      writeFileSync(join(source, 'bin', 'scalar'), 'scalar-binary', { mode: 0o755 })
      symlinkSync('git', join(source, 'libexec', 'git-core', 'git-fetch'))
      symlinkSync('git', join(source, 'libexec', 'git-core', 'git-clone'))
      symlinkSync('../libexec/git-core/git', join(source, 'bin', 'git'))
      symlinkSync('/proc/self/fd', join(source, 'dev', 'fd'))
      symlinkSync('/etc/passwd', join(source, 'bin', 'escape'))
      symlinkSync('missing-target', join(source, 'bin', 'dangling'))

      copyRuntimeTree(source, dest, { preserveSymlinks: true })

      expect(lstatSync(join(dest, 'libexec', 'git-core', 'git-fetch')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(dest, 'libexec', 'git-core', 'git-fetch'), 'utf8')).toBe('git-binary')
      expect(lstatSync(join(dest, 'libexec', 'git-core', 'git-clone')).isSymbolicLink()).toBe(true)
      expect(lstatSync(join(dest, 'bin', 'git')).isSymbolicLink()).toBe(true)
      expect(readFileSync(join(dest, 'bin', 'git'), 'utf8')).toBe('git-binary')
      expect(lstatSync(join(dest, 'libexec', 'git-core', 'git')).isSymbolicLink()).toBe(false)
      expect((lstatSync(join(dest, 'libexec', 'git-core', 'git')).mode & 0o111) !== 0).toBe(true)
      expect(existsSync(join(dest, 'dev', 'fd'))).toBe(false)
      expect(existsSync(join(dest, 'bin', 'escape'))).toBe(false)
      expect(existsSync(join(dest, 'bin', 'dangling'))).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it.skipIf(!canCreateSymlinks)('keeps Windows flattening of in-tree file links while still skipping Unix vfs links', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'git-runtime-flatten-'))
    try {
      const source = join(tmp, 'extract')
      const dest = join(tmp, 'vendor-git')
      mkdirSync(join(source, 'libexec', 'git-core'), { recursive: true })
      mkdirSync(join(source, 'dev'), { recursive: true })
      writeFileSync(join(source, 'libexec', 'git-core', 'git'), 'git-binary', { mode: 0o755 })
      symlinkSync('git', join(source, 'libexec', 'git-core', 'git-fetch'))
      symlinkSync('/proc/self/fd', join(source, 'dev', 'fd'))

      copyRuntimeTree(source, dest, { preserveSymlinks: false })

      expect(lstatSync(join(dest, 'libexec', 'git-core', 'git-fetch')).isSymbolicLink()).toBe(false)
      expect(readFileSync(join(dest, 'libexec', 'git-core', 'git-fetch'), 'utf8')).toBe('git-binary')
      expect(existsSync(join(dest, 'dev', 'fd'))).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('invalidates vendor stamps that predate symlink-preserving treeFormat', () => {
    expect(shouldPreserveRuntimeSymlinks('darwin')).toBe(true)
    expect(shouldPreserveRuntimeSymlinks('linux')).toBe(true)
    expect(shouldPreserveRuntimeSymlinks('win32')).toBe(false)
    expect(HOST_RUNTIME_TREE_FORMAT).toBe(3)

    const tmp = mkdtempSync(join(tmpdir(), 'runtime-stamp-'))
    try {
      const expected = {
        kind: 'git' as const,
        version: 'v2.56.1+git-2.56.1',
        platform: 'darwin' as const,
        arch: 'arm64' as const,
        treeFormat: HOST_RUNTIME_TREE_FORMAT,
      }
      const stampPath = join(tmp, '.selection-runtime.json')
      writeFileSync(stampPath, JSON.stringify({
        kind: expected.kind,
        version: expected.version,
        platform: expected.platform,
        arch: expected.arch,
      }))
      expect(stampMatches(tmp, expected)).toBe(false)
      writeFileSync(stampPath, JSON.stringify(expected))
      expect(stampMatches(tmp, expected)).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it.skipIf(!canCreateSymlinks)('skips Git-for-Windows MSYS Unix symlinks that break cpSync dereference on Windows', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'git-runtime-copy-'))
    try {
      const source = join(tmp, 'extract')
      const dest = join(tmp, 'vendor-git')
      const danglingOnly = join(tmp, 'dangling-extract')
      const cpDest = join(tmp, 'cp-sync-dest')
      mkdirSync(join(source, 'cmd'), { recursive: true })
      mkdirSync(join(source, 'bin'), { recursive: true })
      mkdirSync(join(source, 'dev'), { recursive: true })
      mkdirSync(join(source, 'etc'), { recursive: true })
      mkdirSync(join(source, 'mingw64', 'bin'), { recursive: true })
      writeFileSync(join(source, 'cmd', 'git.exe'), 'git-binary')
      writeFileSync(join(source, 'bin', 'bash.exe'), 'bash-binary')
      writeFileSync(join(source, 'mingw64', 'bin', 'git.exe'), 'mingw-git')
      writeFileSync(join(source, 'readme.txt'), 'hello')
      symlinkSync('readme.txt', join(source, 'readme.link'))
      symlinkSync('/proc/self/fd', join(source, 'dev', 'fd'))
      symlinkSync('/proc/self/fd/2', join(source, 'dev', 'stderr'))
      symlinkSync('/proc/self/fd/0', join(source, 'dev', 'stdin'))
      symlinkSync('/proc/self/fd/1', join(source, 'dev', 'stdout'))
      symlinkSync('/proc/mounts', join(source, 'etc', 'mtab'))
      symlinkSync('missing-rel-target', join(source, 'dev', 'dangling'))

      mkdirSync(join(danglingOnly, 'dev'), { recursive: true })
      writeFileSync(join(danglingOnly, 'ok.txt'), 'ok')
      symlinkSync('missing-rel-target', join(danglingOnly, 'dev', 'fd'))
      expect(() => cpSync(danglingOnly, cpDest, { recursive: true, dereference: true })).toThrow(/ENOENT|no such file/i)

      replaceTree(source, dest)

      expect(readFileSync(join(dest, 'cmd', 'git.exe'), 'utf8')).toBe('git-binary')
      expect(readFileSync(join(dest, 'bin', 'bash.exe'), 'utf8')).toBe('bash-binary')
      expect(readFileSync(join(dest, 'mingw64', 'bin', 'git.exe'), 'utf8')).toBe('mingw-git')
      expect(readFileSync(join(dest, 'readme.txt'), 'utf8')).toBe('hello')
      expect(readFileSync(join(dest, 'readme.link'), 'utf8')).toBe('hello')
      expect(lstatSync(join(dest, 'readme.link')).isSymbolicLink()).toBe(false)
      expect(existsSync(join(dest, 'dev', 'fd'))).toBe(false)
      expect(existsSync(join(dest, 'dev', 'stderr'))).toBe(false)
      expect(existsSync(join(dest, 'dev', 'stdin'))).toBe(false)
      expect(existsSync(join(dest, 'dev', 'stdout'))).toBe(false)
      expect(existsSync(join(dest, 'etc', 'mtab'))).toBe(false)
      expect(existsSync(join(dest, 'dev', 'dangling'))).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it.skipIf(!canCreateSymlinks)('does not follow cyclic directory symlinks and still copies real files', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'git-runtime-cycle-'))
    try {
      const source = join(tmp, 'extract')
      const dest = join(tmp, 'vendor')
      mkdirSync(join(source, 'bin'), { recursive: true })
      writeFileSync(join(source, 'bin', 'python3'), 'python')
      symlinkSync('..', join(source, 'bin', 'loop'))
      copyRuntimeTree(source, dest)
      expect(readFileSync(join(dest, 'bin', 'python3'), 'utf8')).toBe('python')
      expect(existsSync(join(dest, 'bin', 'loop'))).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('office-python offline preinstallation', () => {
  const REQUIRED_OFFICE_PACKAGES = [
    'python-pptx',
    'python-docx',
    'openpyxl',
    'XlsxWriter',
    'lxml',
    'Pillow',
    'pypdf',
    'defusedxml',
    'numpy',
    'pandas',
    'matplotlib',
    'pypdfium2',
    'img2pdf',
    'click',
    'markitdown',
    'diff-match-patch',
    'icalendar',
    'python-dateutil',
  ]

  const DESKTOP_TARGETS = [
    { platform: 'win32' as const, arch: 'x64' as const, triple: 'x86_64-pc-windows-msvc' },
    { platform: 'darwin' as const, arch: 'arm64' as const, triple: 'aarch64-apple-darwin' },
    { platform: 'darwin' as const, arch: 'x64' as const, triple: 'x86_64-apple-darwin' },
    { platform: 'linux' as const, arch: 'x64' as const, triple: 'x86_64-unknown-linux-gnu' },
  ]

  it('ships valid SHA-256 hash-locked requirements for all 4 desktop platforms', () => {
    for (const { platform, arch } of DESKTOP_TARGETS) {
      const lockPath = getOfficePythonLockfilePath(platform, arch)
      expect(existsSync(lockPath)).toBe(true)
      const content = readFileSync(lockPath, 'utf8')
      expect(content).toContain('--hash=sha256:')

      const spec = getPythonRuntimeSpec(platform, arch)
      expect(spec.lockfileSha256).toHaveLength(64)
      expect(spec.lockfileHash8).toBe(spec.lockfileSha256.slice(0, 8))
      expect(spec.version).toBe(`${PYTHON_STANDALONE_VERSION}+${PYTHON_STANDALONE_TAG}+office-${spec.lockfileHash8}`)
      // Must satisfy host-runtime-cache.ts manifest version regex.
      expect(spec.version).toMatch(/^[a-z0-9][a-z0-9.+_-]{0,79}$/i)

      for (const pkg of REQUIRED_OFFICE_PACKAGES) {
        expect(spec.packages[pkg]).toBeTruthy()
      }
    }
  })

  it('computes identical lockfile SHA-256 across CRLF and LF line endings', () => {
    const lf = 'python-pptx==1.0.2 \\\n    --hash=sha256:abc\n'
    const crlf = 'python-pptx==1.0.2 \\\r\n    --hash=sha256:abc\r\n'
    expect(computeLockfileSha256(crlf)).toBe(computeLockfileSha256(lf))
  })

  it('parses lockfile entries with canonical casing and ignores comments/hashes', () => {
    const parsed = parseOfficePythonLockfile([
      '# generated by uv',
      'pillow==12.3.0 \\',
      '    --hash=sha256:111111',
      '    # via matplotlib',
      'xlsxwriter==3.3.5 \\',
      '    --hash=sha256:222222',
      'python-pptx==1.0.2 \\',
      '    --hash=sha256:333333',
    ].join('\n'))
    expect(parsed).toEqual({
      Pillow: '12.3.0',
      'python-pptx': '1.0.2',
      XlsxWriter: '3.3.5',
    })
  })

  it('maps site-packages layout and assembles cross-platform uv pip install args', () => {
    expect(getPythonSitePackagesDir('/vendor/python', 'win32')).toBe(join('/vendor/python', 'Lib', 'site-packages'))
    expect(getPythonSitePackagesDir('/vendor/python', 'darwin')).toBe(join('/vendor/python', 'lib', `python${PYTHON_MINOR_VERSION}`, 'site-packages'))
    expect(getPythonSitePackagesDir('/vendor/python', 'linux')).toBe(join('/vendor/python', 'lib', `python${PYTHON_MINOR_VERSION}`, 'site-packages'))

    for (const { platform, arch, triple } of DESKTOP_TARGETS) {
      const sitePackagesDir = getPythonSitePackagesDir('/vendor/python', platform)
      const lockfilePath = getOfficePythonLockfilePath(platform, arch)
      const args = buildOfficePythonInstallArgs({ sitePackagesDir, platform, arch, lockfilePath })
      expect(args).toEqual([
        'pip',
        'install',
        '--target',
        sitePackagesDir,
        '--python-platform',
        triple,
        '--python-version',
        PYTHON_MINOR_VERSION,
        '--only-binary',
        ':all:',
        '--require-hashes',
        '--no-compile',
        '--requirement',
        lockfilePath,
      ])
    }
  })

  it('prunes __pycache__, .pyc/.pyo, tests/, and matplotlib sample_data without touching runtime modules', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'office-python-prune-'))
    try {
      const site = join(tmp, 'site-packages')
      mkdirSync(join(site, 'pptx', '__pycache__'), { recursive: true })
      mkdirSync(join(site, 'numpy', 'tests', 'data'), { recursive: true })
      mkdirSync(join(site, 'matplotlib', 'mpl-data', 'sample_data'), { recursive: true })
      mkdirSync(join(site, 'matplotlib', 'mpl-data', 'fonts'), { recursive: true })
      writeFileSync(join(site, 'pptx', '__init__.py'), 'VERSION = "1.0.2"\n')
      writeFileSync(join(site, 'pptx', '__pycache__', '__init__.cpython-312.pyc'), 'bytecode')
      writeFileSync(join(site, 'pptx', 'stale.pyc'), 'bytecode')
      writeFileSync(join(site, 'pptx', 'stale.pyo'), 'bytecode')
      writeFileSync(join(site, 'numpy', '__init__.py'), '# numpy')
      writeFileSync(join(site, 'numpy', 'tests', 'test_core.py'), '# test')
      writeFileSync(join(site, 'matplotlib', 'mpl-data', 'sample_data', 'big.csv'), '1,2,3')
      writeFileSync(join(site, 'matplotlib', 'mpl-data', 'fonts', 'DejaVuSans.ttf'), 'font')

      const result = pruneOfficePythonSitePackages(site)
      expect(result.removedDirs).toBe(3)
      expect(result.removedFiles).toBe(2)

      expect(existsSync(join(site, 'pptx', '__init__.py'))).toBe(true)
      expect(existsSync(join(site, 'numpy', '__init__.py'))).toBe(true)
      expect(existsSync(join(site, 'matplotlib', 'mpl-data', 'fonts', 'DejaVuSans.ttf'))).toBe(true)
      expect(existsSync(join(site, 'pptx', '__pycache__'))).toBe(false)
      expect(existsSync(join(site, 'pptx', 'stale.pyc'))).toBe(false)
      expect(existsSync(join(site, 'pptx', 'stale.pyo'))).toBe(false)
      expect(existsSync(join(site, 'numpy', 'tests'))).toBe(false)
      expect(existsSync(join(site, 'matplotlib', 'mpl-data', 'sample_data'))).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('writes .selection-office-packages.json manifest into vendor/python', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'office-python-manifest-'))
    try {
      const spec = getPythonRuntimeSpec('win32', 'x64')
      writeOfficePackagesManifest(tmp, {
        pythonVersion: PYTHON_STANDALONE_VERSION,
        pythonTag: PYTHON_STANDALONE_TAG,
        platform: 'win32-x64',
        lockfileSha256: spec.lockfileSha256,
        lockfileHash8: spec.lockfileHash8,
        packages: spec.packages,
      })
      const manifestPath = join(tmp, OFFICE_PACKAGES_MANIFEST_FILE)
      expect(existsSync(manifestPath)).toBe(true)
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
      expect(parsed.pythonVersion).toBe(PYTHON_STANDALONE_VERSION)
      expect(parsed.lockfileHash8).toBe(spec.lockfileHash8)
      expect(parsed.packages['python-pptx']).toBe(spec.packages['python-pptx'])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('configures bundled matplotlibrc with CJK sans-serif defaults idempotently', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'office-python-mpl-'))
    try {
      const mplData = join(tmp, 'matplotlib', 'mpl-data')
      mkdirSync(mplData, { recursive: true })
      const rcPath = join(mplData, 'matplotlibrc')
      writeFileSync(rcPath, '#font.sans-serif: DejaVu Sans\n', 'utf8')

      expect(configureOfficePythonMatplotlibCjk(tmp)).toBe(true)
      expect(configureOfficePythonMatplotlibCjk(tmp)).toBe(false)

      const updated = readFileSync(rcPath, 'utf8')
      expect(updated).toContain('font.sans-serif: Microsoft YaHei, PingFang SC, Noto Sans CJK SC, Noto Sans SC, SimHei, DejaVu Sans')
      expect(updated).toContain('axes.unicode_minus: False')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
