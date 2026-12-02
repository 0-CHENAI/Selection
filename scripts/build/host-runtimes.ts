/**
 * Download relocatable Git and CPython into apps/electron/vendor/{git,python}
 * so packaged desktops work without a system Git or Python.
 *
 * Git:
 *   macOS / Linux — dugite-native (real Git, not the Xcode CLT stub)
 *   Windows — Git for Windows (includes bash.exe; MinGit does not)
 *
 * Python:
 *   python-build-standalone CPython 3.12, the same family uv downloads.
 *   Shipped in the installer so `uv run --python 3.12` stays offline.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { createRequire } from 'node:module'
import { join } from 'path'
import {
  curlDownload,
  downloadUv,
  extractArchive,
  getPlatformKey,
  verifySha256,
  type Arch,
  type BuildConfig,
  type Platform,
} from './common'

const require = createRequire(import.meta.url)
const copyRuntime = require('./copy-runtime-tree.cjs') as {
  HOST_RUNTIME_TREE_FORMAT: number
  copyRuntimeTree: (source: string, destination: string, options?: { preserveSymlinks?: boolean }) => void
  replaceTree: (source: string, destination: string, options?: { preserveSymlinks?: boolean }) => void
  shouldPreserveRuntimeSymlinks: (platform: string) => boolean
}

// Bumped beyond copy-runtime-tree's base format so upgrades rotate cached
// user runtimes to the new preinstalled offline Office Python tree.
export const HOST_RUNTIME_TREE_FORMAT = Math.max(copyRuntime.HOST_RUNTIME_TREE_FORMAT, 2) + 1
export const copyRuntimeTree = copyRuntime.copyRuntimeTree
export const replaceTree = copyRuntime.replaceTree
export const shouldPreserveRuntimeSymlinks = copyRuntime.shouldPreserveRuntimeSymlinks

export const DUGITE_NATIVE_VERSION = 'v2.56.1'
export const DUGITE_NATIVE_ASSET = 'v2.56.1-238326e'
export const GIT_FOR_WINDOWS_VERSION = 'v2.56.1.windows.1'
export const PYTHON_STANDALONE_TAG = '20261026'
export const PYTHON_STANDALONE_VERSION = '3.12.16'
export const PYTHON_MINOR_VERSION = '3.12'
export const OFFICE_PACKAGES_MANIFEST_FILE = '.selection-office-packages.json'

const LARGE_DOWNLOAD_TIMEOUT_MS = 600_000
const OFFICE_PYTHON_DIR = join(import.meta.dir, 'office-python')

const CANONICAL_PACKAGE_NAMES: Record<string, string> = {
  pillow: 'Pillow',
  xlsxwriter: 'XlsxWriter',
}

export interface OfficePackagesManifest {
  pythonVersion: string
  pythonTag: string
  platform: string
  lockfileSha256: string
  lockfileHash8: string
  packages: Record<string, string>
}

interface RuntimeStamp {
  kind: 'git' | 'python'
  version: string
  platform: Platform
  arch: Arch
  treeFormat: number
}

interface GitArtifact {
  fileName: string
  url: string
  sha256: string
  version: string
}

interface PythonArtifact {
  fileName: string
  url: string
  sha256: string
}

const GIT_ARTIFACTS: Record<string, GitArtifact> = {
  'darwin-arm64': {
    fileName: `dugite-native-${DUGITE_NATIVE_ASSET}-macOS-arm64.tar.gz`,
    url: `https://github.com/desktop/dugite-native/releases/download/${DUGITE_NATIVE_VERSION}/dugite-native-${DUGITE_NATIVE_ASSET}-macOS-arm64.tar.gz`,
    sha256: 'a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79',
    version: `${DUGITE_NATIVE_VERSION}+git-2.56.1`,
  },
  'darwin-x64': {
    fileName: `dugite-native-${DUGITE_NATIVE_ASSET}-macOS-x64.tar.gz`,
    url: `https://github.com/desktop/dugite-native/releases/download/${DUGITE_NATIVE_VERSION}/dugite-native-${DUGITE_NATIVE_ASSET}-macOS-x64.tar.gz`,
    sha256: '3fdb0c2f102fe0273d64b5d5fb77315c19f2b4648a154593723cb9ed98f2bc7d',
    version: `${DUGITE_NATIVE_VERSION}+git-2.56.1`,
  },
  'linux-x64': {
    fileName: `dugite-native-${DUGITE_NATIVE_ASSET}-ubuntu-x64.tar.gz`,
    url: `https://github.com/desktop/dugite-native/releases/download/${DUGITE_NATIVE_VERSION}/dugite-native-${DUGITE_NATIVE_ASSET}-ubuntu-x64.tar.gz`,
    sha256: 'e5bc3e8e80b57a5bcd8da18d59b23f5b39533d19019ac1d50b0bd34f051d111d',
    version: `${DUGITE_NATIVE_VERSION}+git-2.56.1`,
  },
  'win32-x64': {
    fileName: 'Git-2.56.1-64-bit.tar.bz2',
    url: `https://github.com/git-for-windows/git/releases/download/${GIT_FOR_WINDOWS_VERSION}/Git-2.56.1-64-bit.tar.bz2`,
    sha256: 'd7d89e69855f00e73d957b513c49538a420c465c84b9d212cf1add400eecdf54',
    version: GIT_FOR_WINDOWS_VERSION,
  },
}

const PYTHON_TRIPLES: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
}

const PYTHON_SHA256: Record<string, string> = {
  'darwin-arm64': '353d5f1b4fd2715e7053f12f068435d5bbad16b91e057006b5d01e0925709a7e',
  'darwin-x64': '37c38fda76fec1fbf310adcbafb7f0d96af13b5511bf8ea954c3aa8eec185734',
  'linux-x64': 'ce4f6d0a6cfdb3bed6e44c2f9affd85943c76a42e25ad3a259002f31d6fb8a20',
  'win32-x64': '1f2ab53880fc67ea323398c6388e05af28addc99a8e389209f08a51fdff4b149',
}

export function getGitArtifact(platform: Platform, arch: Arch): GitArtifact {
  const key = getPlatformKey(platform, arch)
  const artifact = GIT_ARTIFACTS[key]
  if (!artifact) throw new Error(`No bundled Git artifact for ${key}`)
  return artifact
}

export function getPythonArtifact(platform: Platform, arch: Arch): PythonArtifact {
  const key = getPlatformKey(platform, arch)
  const triple = PYTHON_TRIPLES[key]
  const sha256 = PYTHON_SHA256[key]
  if (!triple || !sha256) throw new Error(`No bundled Python artifact for ${key}`)
  const fileName = `cpython-${PYTHON_STANDALONE_VERSION}+${PYTHON_STANDALONE_TAG}-${triple}-install_only_stripped.tar.gz`
  return {
    fileName,
    sha256,
    url: `https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_STANDALONE_TAG}/${fileName}`,
  }
}

export function getPythonTriple(platform: Platform, arch: Arch): string {
  const key = getPlatformKey(platform, arch)
  const triple = PYTHON_TRIPLES[key]
  if (!triple) throw new Error(`No Python platform triple for ${key}`)
  return triple
}

export function getOfficePythonLockfilePath(
  platform: Platform,
  arch: Arch,
  officePythonDir: string = OFFICE_PYTHON_DIR,
): string {
  const key = getPlatformKey(platform, arch)
  return join(officePythonDir, `requirements.${key}.lock`)
}

/** Normalize CRLF -> LF so lockfile hashes match across Windows and POSIX hosts. */
export function computeLockfileSha256(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/** Parse pinned `name==version` entries from a `uv pip compile` lockfile. */
export function parseOfficePythonLockfile(content: string): Record<string, string> {
  const entries: Array<[string, string]> = []
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('--')) continue
    const match = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s\\;#]+)/)
    if (!match) continue
    const rawName = match[1]!
    const version = match[2]!
    const displayName = CANONICAL_PACKAGE_NAMES[rawName.toLowerCase()] ?? rawName
    entries.push([displayName, version])
  }
  entries.sort(([a], [b]) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
  return Object.fromEntries(entries)
}

export function getPythonSitePackagesDir(pythonRoot: string, platform: Platform): string {
  return platform === 'win32'
    ? join(pythonRoot, 'Lib', 'site-packages')
    : join(pythonRoot, 'lib', `python${PYTHON_MINOR_VERSION}`, 'site-packages')
}

export interface BuildOfficePythonInstallArgsOptions {
  sitePackagesDir: string
  platform: Platform
  arch: Arch
  lockfilePath: string
}

/**
 * Assemble cross-platform `uv pip install` arguments that unpack binary wheels
 * directly into `<sitePackagesDir>` without ever executing target Python.
 */
export function buildOfficePythonInstallArgs(options: BuildOfficePythonInstallArgsOptions): string[] {
  const triple = getPythonTriple(options.platform, options.arch)
  return [
    'pip',
    'install',
    '--target',
    options.sitePackagesDir,
    '--python-platform',
    triple,
    '--python-version',
    PYTHON_MINOR_VERSION,
    '--only-binary',
    ':all:',
    '--require-hashes',
    '--no-compile',
    '--requirement',
    options.lockfilePath,
  ]
}

/**
 * Trim non-essential bytecode, test suites, and matplotlib sample data from
 * bundled `site-packages` to reduce installer footprint.
 */
export function pruneOfficePythonSitePackages(sitePackagesDir: string): {
  removedDirs: number
  removedFiles: number
} {
  let removedDirs = 0
  let removedFiles = 0
  if (!existsSync(sitePackagesDir)) return { removedDirs, removedFiles }

  const sampleDataDir = join(sitePackagesDir, 'matplotlib', 'mpl-data', 'sample_data')
  if (existsSync(sampleDataDir)) {
    rmSync(sampleDataDir, { recursive: true, force: true })
    removedDirs += 1
  }

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name === 'tests') {
          rmSync(full, { recursive: true, force: true })
          removedDirs += 1
          continue
        }
        walk(full)
      } else if (entry.isFile() && /\.(pyc|pyo)$/i.test(entry.name)) {
        rmSync(full, { force: true })
        removedFiles += 1
      }
    }
  }
  walk(sitePackagesDir)

  const removed = { removedDirs, removedFiles }
  return removed
}

const MATPLOTLIB_CJK_MARKER = '# Selection CJK font defaults'
export const OFFICE_MATPLOTLIB_CJK_SANS_SERIF = [
  'Microsoft YaHei',
  'PingFang SC',
  'Noto Sans CJK SC',
  'Noto Sans SC',
  'SimHei',
  'DejaVu Sans',
] as const

/**
 * Configure bundled matplotlib's default `matplotlibrc` with CJK-capable sans-serif
 * fonts and `axes.unicode_minus: False` so Chinese chart labels render cleanly
 * out of the box without manual rcParams overrides.
 */
export function configureOfficePythonMatplotlibCjk(sitePackagesDir: string): boolean {
  const rcPath = join(sitePackagesDir, 'matplotlib', 'mpl-data', 'matplotlibrc')
  if (!existsSync(rcPath)) return false
  const current = readFileSync(rcPath, 'utf8')
  if (current.includes(MATPLOTLIB_CJK_MARKER)) return false
  const block = [
    '',
    MATPLOTLIB_CJK_MARKER,
    `font.sans-serif: ${OFFICE_MATPLOTLIB_CJK_SANS_SERIF.join(', ')}`,
    'axes.unicode_minus: False',
    '',
  ].join('\n')
  writeFileSync(rcPath, `${current.trimEnd()}\n${block}`, 'utf8')
  return true
}

export interface PythonRuntimeSpec {
  version: string
  lockfilePath: string
  lockfileSha256: string
  lockfileHash8: string
  packages: Record<string, string>
}

export function getPythonRuntimeSpec(
  platform: Platform,
  arch: Arch,
  officePythonDir: string = OFFICE_PYTHON_DIR,
): PythonRuntimeSpec {
  const lockfilePath = getOfficePythonLockfilePath(platform, arch, officePythonDir)
  if (!existsSync(lockfilePath)) {
    throw new Error(`Missing Office Python lockfile for ${getPlatformKey(platform, arch)}: ${lockfilePath}`)
  }
  const content = readFileSync(lockfilePath, 'utf8')
  const lockfileSha256 = computeLockfileSha256(content)
  const lockfileHash8 = lockfileSha256.slice(0, 8)
  const packages = parseOfficePythonLockfile(content)
  return {
    version: `${PYTHON_STANDALONE_VERSION}+${PYTHON_STANDALONE_TAG}+office-${lockfileHash8}`,
    lockfilePath,
    lockfileSha256,
    lockfileHash8,
    packages,
  }
}

export function writeOfficePackagesManifest(pythonRoot: string, manifest: OfficePackagesManifest): void {
  writeFileSync(
    join(pythonRoot, OFFICE_PACKAGES_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  )
}

async function resolveHostUvBinary(config: BuildConfig): Promise<string> {
  const fromEnv = process.env.UV_BIN || process.env.CRAFT_UV
  if (fromEnv && existsSync(fromEnv)) return fromEnv

  const hostPlatform = process.platform as Platform
  const hostArch = process.arch as Arch
  const hostUvName = hostPlatform === 'win32' ? 'uv.exe' : 'uv'
  const hostBundled = join(
    config.electronDir,
    'resources',
    'bin',
    getPlatformKey(hostPlatform, hostArch),
    hostUvName,
  )
  if (existsSync(hostBundled)) return hostBundled

  const onPath = Bun.which('uv')
  if (onPath) return onPath

  await downloadUv({ ...config, platform: hostPlatform, arch: hostArch })
  if (existsSync(hostBundled)) return hostBundled

  throw new Error('Unable to locate or download host `uv` binary for Office Python preinstallation')
}

async function installOfficePythonPackages(
  config: BuildConfig,
  pythonRoot: string,
  lockfilePath: string,
): Promise<void> {
  const uv = await resolveHostUvBinary(config)
  const sitePackagesDir = getPythonSitePackagesDir(pythonRoot, config.platform)
  mkdirSync(sitePackagesDir, { recursive: true })
  const args = buildOfficePythonInstallArgs({
    sitePackagesDir,
    platform: config.platform,
    arch: config.arch,
    lockfilePath,
  })
  console.log(`  Installing locked Office Python packages into ${sitePackagesDir}...`)
  const child = Bun.spawn([uv, ...args], {
    cwd: config.rootDir,
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      UV_PYTHON_DOWNLOADS: 'never',
      ...(process.platform === 'win32'
        ? {
            UV_LINK_MODE: process.env.UV_LINK_MODE ?? 'copy',
            UV_CONCURRENT_INSTALLS: process.env.UV_CONCURRENT_INSTALLS ?? '4',
          }
        : {}),
    },
  })
  const exitCode = await child.exited
  if (exitCode !== 0) {
    throw new Error(`uv pip install failed for ${getPlatformKey(config.platform, config.arch)} with exit code ${exitCode}`)
  }
}

function stampPath(targetDir: string): string {
  return join(targetDir, '.selection-runtime.json')
}

function readStamp(targetDir: string): RuntimeStamp | null {
  try {
    return JSON.parse(readFileSync(stampPath(targetDir), 'utf8')) as RuntimeStamp
  } catch {
    return null
  }
}

function writeStamp(targetDir: string, stamp: RuntimeStamp): void {
  writeFileSync(stampPath(targetDir), JSON.stringify(stamp, null, 2))
}

export function stampMatches(targetDir: string, expected: RuntimeStamp): boolean {
  const stamp = readStamp(targetDir)
  return Boolean(
    stamp
    && stamp.kind === expected.kind
    && stamp.version === expected.version
    && stamp.platform === expected.platform
    && stamp.arch === expected.arch
    && stamp.treeFormat === expected.treeFormat,
  )
}

function looksLikeGitRoot(root: string): boolean {
  return [
    join(root, 'bin', 'git'),
    join(root, 'cmd', 'git.exe'),
    join(root, 'mingw64', 'bin', 'git.exe'),
    join(root, 'ucrt64', 'bin', 'git.exe'),
    join(root, 'bin', 'git.exe'),
  ].some(existsSync)
}

function looksLikePythonRoot(root: string): boolean {
  return [
    join(root, 'bin', 'python3'),
    join(root, 'bin', 'python'),
    join(root, 'python.exe'),
    join(root, 'python3.exe'),
  ].some(existsSync)
}

function locateRuntimeRoot(extracted: string, predicate: (root: string) => boolean): string {
  if (predicate(extracted)) return extracted
  for (const name of readdirSync(extracted)) {
    const candidate = join(extracted, name)
    let st
    try {
      st = lstatSync(candidate)
      if (st.isSymbolicLink()) st = statSync(candidate)
    } catch {
      continue
    }
    if (st.isDirectory() && predicate(candidate)) return candidate
  }
  throw new Error(`Could not locate a runtime root under ${extracted}`)
}

function chmodUnixTree(root: string): void {
  if (process.platform === 'win32') return
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        try { chmodSync(full, 0o755) } catch { /* ignore */ }
      }
    }
  }
  walk(root)
}

async function cachedDownload(electronDir: string, fileName: string, urls: string[], sha256: string): Promise<string> {
  const cacheDir = join(electronDir, '.cache', 'downloads')
  mkdirSync(cacheDir, { recursive: true })
  const cached = join(cacheDir, fileName)
  if (existsSync(cached) && await verifySha256(cached, sha256)) {
    console.log(`  Using cached ${cached}`)
    return cached
  }
  const tempDir = join(electronDir, '.host-runtime-download-temp')
  mkdirSync(tempDir, { recursive: true })
  const dest = join(tempDir, fileName)
  await curlDownload(dest, urls, { timeoutMs: LARGE_DOWNLOAD_TIMEOUT_MS })
  if (!(await verifySha256(dest, sha256))) {
    throw new Error(`Checksum mismatch for ${fileName}`)
  }
  copyFileSync(dest, cached)
  return cached
}

function ensureWindowsPython3Alias(pythonRoot: string, platform: Platform): void {
  if (platform !== 'win32') return
  const python = join(pythonRoot, 'python.exe')
  const python3 = join(pythonRoot, 'python3.exe')
  if (existsSync(python) && !existsSync(python3)) {
    copyFileSync(python, python3)
  }
}

export async function downloadGit(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config
  const artifact = getGitArtifact(platform, arch)
  const targetDir = join(electronDir, 'vendor', 'git')
  const expected: RuntimeStamp = {
    kind: 'git',
    version: artifact.version,
    platform,
    arch,
    treeFormat: HOST_RUNTIME_TREE_FORMAT,
  }
  if (stampMatches(targetDir, expected) && looksLikeGitRoot(targetDir)) {
    console.log(`Git ${artifact.version} already present at ${targetDir}`)
    return
  }

  console.log(`Downloading Git ${artifact.version} for ${getPlatformKey(platform, arch)}...`)
  const tempDir = join(electronDir, '.git-runtime-temp')
  rmSync(tempDir, { recursive: true, force: true })
  mkdirSync(tempDir, { recursive: true })
  try {
    const archive = await cachedDownload(electronDir, artifact.fileName, [
      artifact.url,
      `https://ghproxy.net/${artifact.url}`,
    ], artifact.sha256)
    const extractDir = join(tempDir, 'extract')
    mkdirSync(extractDir, { recursive: true })
    // Windows bsdtar rejects these MSYS links before copyRuntimeTree can skip them.
    const excludes = platform === 'win32' ? ['dev/*', 'etc/mtab'] : []
    await extractArchive(archive, extractDir, excludes)
    const root = locateRuntimeRoot(extractDir, looksLikeGitRoot)
    replaceTree(root, targetDir, {
      preserveSymlinks: shouldPreserveRuntimeSymlinks(platform),
    })
    chmodUnixTree(targetDir)
    writeStamp(targetDir, expected)
    if (!looksLikeGitRoot(targetDir)) {
      throw new Error(`Git binary missing after extract at ${targetDir}`)
    }
    console.log(`  Git installed to ${targetDir} ✓`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function downloadPython(config: BuildConfig): Promise<void> {
  const { platform, arch, electronDir } = config
  const artifact = getPythonArtifact(platform, arch)
  const spec = getPythonRuntimeSpec(platform, arch)
  const targetDir = join(electronDir, 'vendor', 'python')
  const expected: RuntimeStamp = {
    kind: 'python',
    version: spec.version,
    platform,
    arch,
    treeFormat: HOST_RUNTIME_TREE_FORMAT,
  }
  if (
    stampMatches(targetDir, expected)
    && looksLikePythonRoot(targetDir)
    && existsSync(join(targetDir, OFFICE_PACKAGES_MANIFEST_FILE))
  ) {
    configureOfficePythonMatplotlibCjk(getPythonSitePackagesDir(targetDir, platform))
    console.log(`Python ${expected.version} already present at ${targetDir}`)
    return
  }

  console.log(`Downloading Python ${expected.version} for ${getPlatformKey(platform, arch)}...`)
  const tempDir = join(electronDir, '.python-runtime-temp')
  rmSync(tempDir, { recursive: true, force: true })
  mkdirSync(tempDir, { recursive: true })
  try {
    const archive = await cachedDownload(electronDir, artifact.fileName, [
      artifact.url,
      `https://ghproxy.net/${artifact.url}`,
    ], artifact.sha256)
    const extractDir = join(tempDir, 'extract')
    mkdirSync(extractDir, { recursive: true })
    await extractArchive(archive, extractDir)
    const root = locateRuntimeRoot(extractDir, looksLikePythonRoot)
    replaceTree(root, targetDir, {
      preserveSymlinks: shouldPreserveRuntimeSymlinks(platform),
    })
    ensureWindowsPython3Alias(targetDir, platform)
    chmodUnixTree(targetDir)
    await installOfficePythonPackages(config, targetDir, spec.lockfilePath)
    const sitePackagesDir = getPythonSitePackagesDir(targetDir, platform)
    const pruned = pruneOfficePythonSitePackages(sitePackagesDir)
    console.log(`  Pruned ${pruned.removedDirs} dirs and ${pruned.removedFiles} bytecode files from site-packages`)
    if (configureOfficePythonMatplotlibCjk(sitePackagesDir)) {
      console.log('  Configured bundled matplotlibrc with CJK font defaults ✓')
    }
    writeOfficePackagesManifest(targetDir, {
      pythonVersion: PYTHON_STANDALONE_VERSION,
      pythonTag: PYTHON_STANDALONE_TAG,
      platform: getPlatformKey(platform, arch),
      lockfileSha256: spec.lockfileSha256,
      lockfileHash8: spec.lockfileHash8,
      packages: spec.packages,
    })
    writeStamp(targetDir, expected)
    if (!looksLikePythonRoot(targetDir)) {
      throw new Error(`Python binary missing after extract at ${targetDir}`)
    }
    console.log(`  Python installed to ${targetDir} ✓`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export function bundleRuntimePlatform(config: Pick<BuildConfig, 'platform' | 'arch'>): void {
  process.env.SELECTION_BUNDLE_PLATFORM = config.platform
  process.env.SELECTION_BUNDLE_ARCH = config.arch
}

export function resolveBundleConfig(base: Omit<BuildConfig, 'platform' | 'arch'>): BuildConfig {
  const platform = (process.env.SELECTION_BUNDLE_PLATFORM as Platform | undefined)
    ?? (process.platform as Platform)
  const arch = (process.env.SELECTION_BUNDLE_ARCH as Arch | undefined)
    ?? (process.arch as Arch)
  return { ...base, platform, arch }
}

export function hasHostRuntimeArtifacts(platform: Platform, arch: Arch): boolean {
  const key = getPlatformKey(platform, arch)
  return Boolean(GIT_ARTIFACTS[key] && PYTHON_TRIPLES[key] && PYTHON_SHA256[key])
}

/** Fail closed: packaging a desktop installer must ship both runtimes. */
export async function downloadHostRuntimes(config: BuildConfig): Promise<void> {
  if (!hasHostRuntimeArtifacts(config.platform, config.arch)) {
    throw new Error(`No bundled Git/Python artifacts for ${getPlatformKey(config.platform, config.arch)}`)
  }
  await downloadGit(config)
  await downloadPython(config)
}

/** Dev/`electron:build` on unsupported arches keep using system Git/Python. */
export async function downloadHostRuntimesIfSupported(config: BuildConfig): Promise<void> {
  if (!hasHostRuntimeArtifacts(config.platform, config.arch)) {
    console.warn(`Skipping bundled Git/Python; no artifacts for ${getPlatformKey(config.platform, config.arch)}`)
    return
  }
  await downloadGit(config)
  await downloadPython(config)
}
