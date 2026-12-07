import { FILE_EXTENSIONS_PATTERN } from '../../lib/file-classification'
import { isFilePathTarget } from './linkify'

export type ResolvedMarkdownLinkTarget =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string }

export interface LocalPathTargetClassification {
  name: string
  isDirectory: boolean
}

const KNOWN_FILE_NAME_RE = new RegExp(`\\.(?:${FILE_EXTENSIONS_PATTERN})$`, 'i')

const KNOWN_EXTENSIONLESS_FILE_NAMES = new Set([
  'readme', 'license', 'licence', 'copying', 'notice', 'changelog', 'history',
  'authors', 'contributors', 'patents', 'security', 'codeowners', 'maintainers',
  'install', 'news', 'todo', 'changes', 'version', 'versions',
  'makefile', 'gnumakefile', 'bsdmakefile', 'dockerfile', 'containerfile',
  'jenkinsfile', 'vagrantfile', 'procfile', 'brewfile', 'gemfile', 'rakefile',
  'guardfile', 'capfile', 'fastfile', 'appfile', 'matchfile', 'deliverfile',
  'podfile', 'cartfile', 'justfile', 'taskfile', 'earthfile', 'tiltfile',
  'snakefile', 'caddyfile', 'puppetfile', 'berksfile', 'thorfile', 'buildfile',
  'cmakelists', 'workspace', 'build', 'gradlew', 'mvnw',
  'hosts', 'passwd', 'shadow', 'group', 'fstab', 'crontab', 'sudoers',
])

const KNOWN_DOTFILE_NAMES = new Set([
  '.env', '.gitignore', '.gitattributes', '.gitmodules', '.gitkeep',
  '.editorconfig', '.npmrc', '.nvmrc', '.yarnrc', '.pnpmrc',
  '.dockerignore', '.eslintignore', '.prettierignore', '.npmignore', '.stylelintignore',
  '.babelrc', '.eslintrc', '.prettierrc', '.browserslistrc', '.mailmap',
  '.bashrc', '.zshrc', '.bash_profile', '.zprofile', '.profile', '.vimrc',
  '.htaccess', '.htpasswd', '.netrc', '.curlrc', '.wgetrc', '.ds_store',
  '.python-version', '.node-version', '.ruby-version', '.tool-versions',
])

// Plausible file extension: ASCII alphanumeric (plus + for .c++) containing at least
// one ASCII letter, so versioned/numbered folders (v1.2.0, 2026.12, 1.项目资料, 01.my-dir)
// are still recognized as directories.
const PLAUSIBLE_FILE_EXT_RE = /^(?:[A-Za-z][A-Za-z0-9+]{0,11}|[0-9]+[A-Za-z][A-Za-z0-9]{0,11})$/

function isLikelyFileBasename(name: string): boolean {
  if (!name || name === '.' || name === '..' || name === '~') return false
  const dot = name.lastIndexOf('.')
  if (dot > 0) {
    return PLAUSIBLE_FILE_EXT_RE.test(name.slice(dot + 1))
  }
  const lower = name.toLowerCase()
  if (dot === 0) {
    return KNOWN_DOTFILE_NAMES.has(lower)
  }
  return KNOWN_EXTENSIONLESS_FILE_NAMES.has(lower)
}

/**
 * Classify a resolved local filesystem path as a file or directory for inline link rendering.
 *
 * Explicit trailing slashes and root/dot segments always classify as directories.
 * Paths without a trailing slash classify as files when their basename carries a plausible
 * file extension or matches a well-known dotfile / extensionless filename; otherwise they
 * classify as directories (e.g. `outputs`, `skills/lieflat-charts`, `.selection`).
 */
export function classifyLocalPathTarget(filePath: string): LocalPathTargetClassification | undefined {
  const normalized = filePath.trim().replace(/\\/g, '/')
  if (!normalized) return undefined

  const withoutQuery = normalized.replace(/[?#].*$/, '')
  if (!withoutQuery) return undefined

  const hasTrailingSlash = withoutQuery.endsWith('/')
  const trimmed = withoutQuery.replace(/\/+$/, '')

  if (!trimmed) {
    return { name: '/', isDirectory: true }
  }
  if (/^[A-Za-z]:$/.test(trimmed)) {
    return { name: `${trimmed}/`, isDirectory: true }
  }

  const rawBasename = trimmed.split('/').pop() ?? ''
  if (!rawBasename) {
    return { name: withoutQuery, isDirectory: true }
  }

  if (hasTrailingSlash || rawBasename === '.' || rawBasename === '..' || rawBasename === '~') {
    return { name: rawBasename, isDirectory: true }
  }

  // Handle editor-style `file.ts:42` or `file.ts:42:10` suffixes when the stripped name is a file.
  const withoutLineRef = rawBasename.replace(/(?::\d+){1,2}$/, '')
  if (withoutLineRef !== rawBasename && isLikelyFileBasename(withoutLineRef)) {
    return { name: withoutLineRef, isDirectory: false }
  }

  return {
    name: rawBasename,
    isDirectory: !isLikelyFileBasename(rawBasename),
  }
}

function normalizeFileUrlPath(path: string): string {
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path
}

/**
 * Percent-decode a bare file path so a link destination with %20 (the only
 * CommonMark-legal way to encode a space in a bare destination) resolves to the
 * real on-disk path. No-op when there's no '%'; falls back to the raw string if
 * the value isn't valid percent-encoding (#944).
 */
export function decodeFilePath(path: string): string {
  if (!path.includes('%')) return path
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function resolveFileUrlPath(target: string): string | null {
  if (!/^file:/i.test(target)) return null

  // URL parser requires forward slashes; AI output often uses Windows `\`.
  const normalized = target.replace(/\\/g, '/')

  try {
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'file:') return null

    const pathname = decodeURIComponent(parsed.pathname || '')
    const host = parsed.hostname ? decodeURIComponent(parsed.hostname) : ''

    // file://D:/selection/巡察工作/a.md  → hostname "d", pathname "/selection/..."
    if (host && /^[A-Za-z]$/.test(host)) {
      const rest = pathname.startsWith('/') ? pathname : `/${pathname}`
      return `${host.toUpperCase()}:${rest}`
    }

    if (!pathname && !host) return null

    // file://localhost/C:/Users/x.md (common Windows form)
    if (!host || host.toLowerCase() === 'localhost') {
      return normalizeFileUrlPath(pathname)
    }

    return normalizeFileUrlPath(`//${host}${pathname}`)
  } catch {
    return null
  }
}

/**
 * linkify-it turns a bare `SKILL.md` into `http://SKILL.md`. That is not a
 * real host — send it back through the file opener.
 */
function fuzzyAutolinkedFileName(target: string): string | null {
  const match = target.match(/^https?:\/\/([^/?#]+)$/i)
  if (!match?.[1]) return null
  const host = decodeFilePath(match[1])
  // Bare `SKILL.md` only — reject multi-label hosts like jquery.min.js / example.com.
  if (!/^[^\s./]+\.[A-Za-z0-9]+$/.test(host)) return null
  return KNOWN_FILE_NAME_RE.test(host) ? host : null
}

/**
 * Resolve markdown link targets for click dispatch.
 *
 * - Raw filesystem paths are routed through onFileClick
 * - Explicit file:// URLs are normalized to filesystem paths and also routed through onFileClick
 * - Fuzzy `http://SKILL.md` autolinks are treated as local file names
 * - Everything else is treated as a URL and routed through onUrlClick
 */
export function resolveMarkdownLinkTarget(target: string): ResolvedMarkdownLinkTarget {
  const trimmed = target.trim()
  // Internal session links use the host's existing deep-link/ownership routing.
  if (/^craftagents:/i.test(trimmed)) return { kind: 'url', url: trimmed }

  const fileUrlPath = resolveFileUrlPath(trimmed)
  if (fileUrlPath) {
    return { kind: 'file', path: fileUrlPath }
  }

  if (isFilePathTarget(trimmed)) {
    return { kind: 'file', path: decodeFilePath(trimmed) }
  }

  const fuzzyName = fuzzyAutolinkedFileName(trimmed)
  if (fuzzyName) {
    return { kind: 'file', path: fuzzyName }
  }

  return { kind: 'url', url: trimmed }
}

/**
 * Backward-compatible classifier for tests and existing callers that only need the kind.
 */
export function classifyMarkdownLinkTarget(target: string): 'file' | 'url' {
  return resolveMarkdownLinkTarget(target).kind
}
