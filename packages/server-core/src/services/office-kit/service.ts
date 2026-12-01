/**
 * Dual-host `OfficeKitService` implementation.
 *
 * - Auto-routes Electron/Node >= 22.19 to `InProcessLibreOfficeAdapter` and Bun hosts
 *   (`packages/server`, `bun test`) to `NodeBridgeLibreOfficeAdapter`.
 * - Bounded concurrency queue (`maxConcurrency = 2`) with immediate queued `AbortSignal` cancellation.
 * - Content-addressed SHA-256 disk LRU cache (`maxDiskCacheBytes = 512 MiB`) for both PDF & PNG renders.
 * - Private temporary input snapshots + exclusive output staging + atomic rename + guaranteed cleanup.
 * - Deterministic OOXML health diagnostics attached via `validateOoxmlHealth`.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import {
  InProcessLibreOfficeAdapter,
  mapLibreOfficeError,
  type AdapterOptions,
  type LibreOfficeAdapter,
} from './adapter-inprocess.ts'
import { NodeBridgeLibreOfficeAdapter } from './adapter-node-bridge.ts'
import { validateOoxmlHealth } from './ooxml-health.ts'
import {
  OFFICE_KIT_DEFAULTS,
  OfficeKitError,
  type OfficeConvertInput,
  type OfficeConvertResult,
  type OfficeKitBackend,
  type OfficeKitRenderer,
  type OfficeKitRuntimeInfo,
  type OfficeKitService,
  type OfficeKitTransport,
  type OfficeRecalculateInput,
  type OfficeRecalculateResult,
  type OfficeRenderImagesInput,
  type OfficeRenderImagesResult,
  type OfficeRenderPdfInput,
  type OfficeRenderPdfResult,
  type OfficeRenderableFormat,
  type OfficeRenderedImage,
  type OoxmlHealthIssue,
} from './types.ts'

export interface CreateOfficeKitServiceOptions extends AdapterOptions {
  /** Override transport auto-detection (`'node-bridge'` under Bun, `'in-process'` under Node/Electron). */
  transport?: OfficeKitTransport
  /** Inject a custom adapter (primarily for unit tests). */
  adapter?: LibreOfficeAdapter
  /** Root directory for SHA-256 disk LRU cache. Defaults to `<tmpdir>/selection-office-kit-cache`. */
  cacheDir?: string
  /** Disable disk caching (useful for isolated tests). */
  disableDiskCache?: boolean
  /** Maximum total bytes retained in disk LRU cache. Default: 512 MiB. */
  maxDiskCacheBytes?: number
  /** Parent directory for private temporary workspaces. Defaults to `os.tmpdir()`. */
  tempRoot?: string
}

const RENDERABLE_FORMATS = new Set<OfficeRenderableFormat>([
  'pptx',
  'ppt',
  'odp',
  'docx',
  'doc',
  'odt',
  'xlsx',
  'xls',
  'ods',
  'pdf',
])

const SPREADSHEET_FORMATS = new Set<OfficeRenderableFormat>(['xlsx', 'xls', 'ods'])
const OOXML_FORMATS = new Set<string>(['pptx', 'docx', 'xlsx'])
const ZIP_OUTPUT_FORMATS = new Set<string>(['docx', 'odt', 'xlsx', 'ods', 'pptx', 'odp'])

const CONVERSION_MATRIX: Readonly<Record<string, readonly string[]>> = {
  doc: ['pdf', 'docx', 'odt', 'txt'],
  docx: ['pdf', 'docx', 'odt', 'txt'],
  odt: ['pdf', 'docx', 'odt', 'txt'],
  xls: ['pdf', 'xlsx', 'ods', 'csv'],
  xlsx: ['pdf', 'xlsx', 'ods', 'csv'],
  ods: ['pdf', 'xlsx', 'ods', 'csv'],
  ppt: ['pdf', 'pptx', 'odp'],
  pptx: ['pdf', 'pptx', 'odp'],
  odp: ['pdf', 'pptx', 'odp'],
}

export function isBunRuntime(): boolean {
  return Boolean((process.versions as Record<string, string | undefined>).bun)
}

function normalizeExt(filePath: string): string {
  return extname(filePath).toLowerCase().replace(/^\./, '')
}

function normalizePathCompare(filePath: string): string {
  const abs = resolve(filePath)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function hasPdfSignature(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.subarray(0, Math.min(1024, bytes.byteLength))).toString('latin1')
  return head.includes('%PDF-')
}

function hasZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  )
}

/**
 * Fast, dependency-free PDF page count estimation for passthrough PDFs.
 * Returns `null` when the PDF stores its page tree inside compressed object
 * streams (`/ObjStm`) so callers can fall back to an exact pdf.js parse.
 */
function estimatePdfPagesFast(bytes: Uint8Array): number | null {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')

  // Check root /Pages dictionary /Count values (max /Count in a /Type /Pages object is the document root)
  let maxPagesCount = 0
  const pagesTreeRe = /\/Type\s*\/Pages\b[\s\S]{0,600}?\/Count\s+(\d+)/g
  let match: RegExpExecArray | null
  while ((match = pagesTreeRe.exec(text)) !== null) {
    const n = Number.parseInt(match[1] ?? '0', 10)
    if (Number.isFinite(n) && n > maxPagesCount) {
      maxPagesCount = n
    }
  }
  if (maxPagesCount > 0) return maxPagesCount

  const pagesTreeRevRe = /\/Count\s+(\d+)[\s\S]{0,600}?\/Type\s*\/Pages\b/g
  while ((match = pagesTreeRevRe.exec(text)) !== null) {
    const n = Number.parseInt(match[1] ?? '0', 10)
    if (Number.isFinite(n) && n > maxPagesCount) {
      maxPagesCount = n
    }
  }
  if (maxPagesCount > 0) return maxPagesCount

  // Fallback: count leaf /Type /Page objects (excluding /Pages)
  const leafMatches = text.match(/\/Type\s*\/Page\b(?!s)/g)
  if (leafMatches && leafMatches.length > 0) return leafMatches.length

  return null
}

async function countPdfPagesAccurate(bytes: Uint8Array): Promise<number> {
  const fast = estimatePdfPagesFast(bytes)
  if (fast !== null) return fast

  try {
    const runtime = globalThis as typeof globalThis & { pdfjsWorker?: unknown }
    runtime.pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs')
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: bytes.slice(), useWorkerFetch: false, isEvalSupported: false })
    try {
      const doc = await task.promise
      return Math.max(1, doc.numPages)
    } finally {
      await task.destroy()
    }
  } catch {
    return 1
  }
}

function parseExcelSheetAndRange(
  sheet?: string,
  range?: string,
): { sheet?: string; range?: string } {
  if (!range) return { sheet, range: undefined }
  const bangIdx = range.lastIndexOf('!')
  if (bangIdx < 0) return { sheet, range }

  let embeddedSheet = range.slice(0, bangIdx).trim()
  const cellRange = range.slice(bangIdx + 1).trim()
  if (embeddedSheet.startsWith("'") && embeddedSheet.endsWith("'") && embeddedSheet.length >= 2) {
    embeddedSheet = embeddedSheet.slice(1, -1).replaceAll("''", "'")
  }
  if (!embeddedSheet || !cellRange) {
    throw new OfficeKitError('invalid-request', `Invalid spreadsheet range "${range}".`)
  }
  if (sheet && sheet !== embeddedSheet) {
    throw new OfficeKitError(
      'invalid-request',
      `Conflicting worksheet names: sheet="${sheet}" vs range prefix "${embeddedSheet}".`,
    )
  }
  return { sheet: sheet ?? embeddedSheet, range: cellRange }
}

function pagesSpecUsesLast(spec: string): boolean {
  return /\blast\b/i.test(spec)
}

function parsePagesSpec(
  spec: string | undefined,
  maxImages: number,
  totalPages?: number,
): 'all' | number[] {
  if (!spec) return 'all'
  const trimmed = spec.trim()
  if (!trimmed || trimmed.toLowerCase() === 'all') return 'all'

  const resolveEndpoint = (token: string): number => {
    const lower = token.trim().toLowerCase()
    if (lower === 'last') {
      if (totalPages === undefined) {
        throw new OfficeKitError('invalid-request', 'Cannot resolve "last" without total page count.')
      }
      return totalPages
    }
    if (!/^[1-9]\d*$/.test(lower)) {
      throw new OfficeKitError('invalid-request', `Invalid page specifier "${token}" in pages="${spec}".`)
    }
    return Number.parseInt(lower, 10)
  }

  const pages: number[] = []
  const seen = new Set<number>()

  for (const part of trimmed.split(',')) {
    const token = part.trim()
    if (!token) {
      throw new OfficeKitError('invalid-request', `Empty page token in pages="${spec}".`)
    }
    if (token.includes('-')) {
      const bounds = token.split('-')
      if (bounds.length !== 2) {
        throw new OfficeKitError('invalid-request', `Invalid page range "${token}" in pages="${spec}".`)
      }
      const start = resolveEndpoint(bounds[0]!)
      const end = resolveEndpoint(bounds[1]!)
      if (start > end) {
        throw new OfficeKitError('invalid-request', `Invalid reversed page range "${token}" in pages="${spec}".`)
      }
      for (let p = start; p <= end; p += 1) {
        if (totalPages !== undefined && p > totalPages) {
          throw new OfficeKitError(
            'invalid-request',
            `Requested page ${p} exceeds ${totalPages}-page document.`,
          )
        }
        if (!seen.has(p)) {
          seen.add(p)
          pages.push(p)
          if (pages.length > maxImages) {
            throw new OfficeKitError(
              'output-too-large',
              `Requested pages "${spec}" exceed maxImages=${maxImages}. Narrow the pages range (for example pages: "1-${maxImages}").`,
            )
          }
        }
      }
    } else {
      const p = resolveEndpoint(token)
      if (totalPages !== undefined && p > totalPages) {
        throw new OfficeKitError(
          'invalid-request',
          `Requested page ${p} exceeds ${totalPages}-page document.`,
        )
      }
      if (!seen.has(p)) {
        seen.add(p)
        pages.push(p)
        if (pages.length > maxImages) {
          throw new OfficeKitError(
            'output-too-large',
            `Requested pages "${spec}" exceed maxImages=${maxImages}. Narrow the pages range (for example pages: "1-${maxImages}").`,
          )
        }
      }
    }
  }

  if (pages.length === 0) {
    throw new OfficeKitError('invalid-request', `No valid pages selected by pages="${spec}".`)
  }
  return pages
}

async function safeRemoveDir(dirPath: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(dirPath, { recursive: true, force: true })
      return
    } catch {
      if (attempt < 2) {
        await new Promise<void>(r => setTimeout(r, 50 * (attempt + 1)))
      }
    }
  }
}

async function atomicWriteFile(
  destPath: string,
  bytes: Uint8Array,
  overwrite: boolean,
): Promise<void> {
  const absDest = resolve(destPath)
  const parent = dirname(absDest)
  await mkdir(parent, { recursive: true })

  if (!overwrite && existsSync(absDest)) {
    throw new OfficeKitError(
      'invalid-request',
      `Output file already exists at "${destPath}". Pass overwrite: true to replace it atomically.`,
    )
  }

  const tmpName = `.office-kit-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const tmpPath = join(parent, tmpName)

  try {
    await writeFile(tmpPath, bytes, { mode: 0o600 })
    if (!overwrite && existsSync(absDest)) {
      throw new OfficeKitError(
        'invalid-request',
        `Output file already exists at "${destPath}". Pass overwrite: true to replace it atomically.`,
      )
    }
    await rename(tmpPath, absDest)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

// ============================================================
// Bounded Concurrency Queue with Immediate Abort Support
// ============================================================

interface QueueWaiter {
  grant: () => void
  reject: (error: unknown) => void
  cleanup?: () => void
}

class AbortableSemaphore {
  private active = 0
  private readonly max: number
  private readonly waiters: QueueWaiter[] = []
  private disposed = false

  constructor(max: number) {
    this.max = Math.max(1, max)
  }

  async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'OfficeKitService has been disposed.')
    }
    if (signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted before entering queue.')
    }

    if (this.active >= this.max) {
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: QueueWaiter = {
          grant: () => {
            waiter.cleanup?.()
            resolveWait()
          },
          reject: (err: unknown) => {
            waiter.cleanup?.()
            rejectWait(err)
          },
        }

        if (signal) {
          const onAbort = () => {
            const idx = this.waiters.indexOf(waiter)
            if (idx >= 0) this.waiters.splice(idx, 1)
            rejectWait(new OfficeKitError('cancelled', 'Operation cancelled while queued.'))
          }
          signal.addEventListener('abort', onAbort, { once: true })
          waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
        }

        this.waiters.push(waiter)
      })
    }

    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'OfficeKitService has been disposed.')
    }
    if (signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted before execution.')
    }

    this.active += 1
    try {
      return await task()
    } finally {
      this.active -= 1
      this.drainNext()
    }
  }

  private drainNext(): void {
    while (this.active < this.max && this.waiters.length > 0) {
      const next = this.waiters.shift()!
      next.grant()
      break
    }
  }

  dispose(): void {
    this.disposed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!
      waiter.reject(new OfficeKitError('cancelled', 'OfficeKitService has been disposed.'))
    }
  }
}

// ============================================================
// SHA-256 Disk LRU Cache
// ============================================================

interface CachedPdfMeta {
  pageCount: number
  missingFonts: string[]
  renderer: OfficeKitRenderer
}

interface CachedImagesManifest {
  format: OfficeRenderableFormat
  pageCount: number
  dpi: number
  missingFonts: string[]
  renderer: OfficeKitRenderer
  sheets?: string[]
  images: Array<{
    file: string
    page?: number
    sheet?: string
    range?: string
    width: number
    height: number
    bytes: number
  }>
}

class DiskLruCache {
  private readonly rootDir: string
  private readonly maxBytes: number
  private readonly enabled: boolean

  constructor(rootDir: string, maxBytes: number, enabled: boolean) {
    this.rootDir = rootDir
    this.maxBytes = maxBytes
    this.enabled = enabled
  }

  private entryDir(namespace: 'pdf' | 'images', key: string): string {
    return join(this.rootDir, namespace, key)
  }

  private async touchDir(dirPath: string): Promise<void> {
    const now = new Date()
    await utimes(dirPath, now, now).catch(() => undefined)
  }

  async getPdfMeta(sha256: string): Promise<CachedPdfMeta | null> {
    if (!this.enabled) return null
    const dir = this.entryDir('pdf', sha256)
    try {
      const raw = await readFile(join(dir, 'meta.json'), 'utf8')
      const meta = JSON.parse(raw) as CachedPdfMeta
      await this.touchDir(dir)
      return meta
    } catch {
      return null
    }
  }

  async getPdf(sha256: string): Promise<{ pdf: Uint8Array; meta: CachedPdfMeta } | null> {
    if (!this.enabled) return null
    const dir = this.entryDir('pdf', sha256)
    try {
      const [rawMeta, pdfBuf] = await Promise.all([
        readFile(join(dir, 'meta.json'), 'utf8'),
        readFile(join(dir, 'document.pdf')),
      ])
      const meta = JSON.parse(rawMeta) as CachedPdfMeta
      const pdf = new Uint8Array(pdfBuf.buffer, pdfBuf.byteOffset, pdfBuf.byteLength)
      if (!hasPdfSignature(pdf)) return null
      await this.touchDir(dir)
      return { pdf, meta }
    } catch {
      return null
    }
  }

  async putPdf(sha256: string, pdf: Uint8Array, meta: CachedPdfMeta): Promise<void> {
    if (!this.enabled) return
    const nsDir = join(this.rootDir, 'pdf')
    const finalDir = join(nsDir, sha256)
    try {
      await mkdir(nsDir, { recursive: true })
      const stageDir = await mkdtemp(join(nsDir, `.stage-${sha256.slice(0, 8)}-`))
      try {
        await writeFile(join(stageDir, 'document.pdf'), pdf, { mode: 0o600 })
        await writeFile(join(stageDir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 })
        await rm(finalDir, { recursive: true, force: true }).catch(() => undefined)
        await rename(stageDir, finalDir)
      } catch (err) {
        await safeRemoveDir(stageDir)
        throw err
      }
      await this.evictIfNeeded()
    } catch {
      // Cache persistence is best-effort; never fail a completed render
    }
  }

  async getImages(
    key: string,
  ): Promise<{ manifest: CachedImagesManifest; images: OfficeRenderedImage[] } | null> {
    if (!this.enabled) return null
    const dir = this.entryDir('images', key)
    try {
      const raw = await readFile(join(dir, 'manifest.json'), 'utf8')
      const manifest = JSON.parse(raw) as CachedImagesManifest
      const images: OfficeRenderedImage[] = []
      for (const item of manifest.images) {
        const buf = await readFile(join(dir, item.file))
        const png = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        images.push({
          ...(item.page !== undefined ? { page: item.page } : {}),
          ...(item.sheet !== undefined ? { sheet: item.sheet } : {}),
          ...(item.range !== undefined ? { range: item.range } : {}),
          width: item.width,
          height: item.height,
          png,
          bytes: png.byteLength,
        })
      }
      await this.touchDir(dir)
      return { manifest, images }
    } catch {
      return null
    }
  }

  async putImages(
    key: string,
    manifest: Omit<CachedImagesManifest, 'images'>,
    images: OfficeRenderedImage[],
  ): Promise<void> {
    if (!this.enabled) return
    const nsDir = join(this.rootDir, 'images')
    const finalDir = join(nsDir, key)
    try {
      await mkdir(nsDir, { recursive: true })
      const stageDir = await mkdtemp(join(nsDir, `.stage-${key.slice(0, 8)}-`))
      try {
        const storedMeta: CachedImagesManifest['images'] = []
        for (let i = 0; i < images.length; i += 1) {
          const img = images[i]!
          const file = `${i}.png`
          await writeFile(join(stageDir, file), img.png, { mode: 0o600 })
          storedMeta.push({
            file,
            ...(img.page !== undefined ? { page: img.page } : {}),
            ...(img.sheet !== undefined ? { sheet: img.sheet } : {}),
            ...(img.range !== undefined ? { range: img.range } : {}),
            width: img.width,
            height: img.height,
            bytes: img.bytes,
          })
        }
        const fullManifest: CachedImagesManifest = { ...manifest, images: storedMeta }
        await writeFile(join(stageDir, 'manifest.json'), JSON.stringify(fullManifest), { mode: 0o600 })
        await rm(finalDir, { recursive: true, force: true }).catch(() => undefined)
        await rename(stageDir, finalDir)
      } catch (err) {
        await safeRemoveDir(stageDir)
        throw err
      }
      await this.evictIfNeeded()
    } catch {
      // Cache persistence is best-effort
    }
  }

  private async dirByteSize(dirPath: string): Promise<number> {
    let total = 0
    try {
      const entries = await readdir(dirPath, { withFileTypes: true })
      for (const entry of entries) {
        const full = join(dirPath, entry.name)
        if (entry.isFile()) {
          const st = await stat(full).catch(() => null)
          if (st) total += st.size
        }
      }
    } catch {
      // ignore
    }
    return total
  }

  private async evictIfNeeded(): Promise<void> {
    const records: Array<{ path: string; size: number; mtimeMs: number }> = []
    let totalSize = 0

    for (const ns of ['pdf', 'images'] as const) {
      const nsDir = join(this.rootDir, ns)
      let entries
      try {
        entries = await readdir(nsDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.stage-')) continue
        const full = join(nsDir, entry.name)
        const st = await stat(full).catch(() => null)
        if (!st) continue
        const size = await this.dirByteSize(full)
        totalSize += size
        records.push({ path: full, size, mtimeMs: st.mtimeMs })
      }
    }

    if (totalSize <= this.maxBytes) return

    // Evict oldest-touched entries first (LRU)
    records.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const rec of records) {
      if (totalSize <= this.maxBytes) break
      await safeRemoveDir(rec.path)
      totalSize -= rec.size
    }
  }
}

// ============================================================
// OfficeKitService Implementation
// ============================================================

class DefaultOfficeKitService implements OfficeKitService {
  private readonly adapter: LibreOfficeAdapter
  private readonly semaphore: AbortableSemaphore
  private readonly cache: DiskLruCache
  private readonly maxInputBytes: number
  private readonly maxOutputBytes: number
  private readonly tempRoot: string
  private disposed = false

  constructor(options: CreateOfficeKitServiceOptions = {}) {
    const transport: OfficeKitTransport =
      options.transport ?? (isBunRuntime() ? 'node-bridge' : 'in-process')

    this.adapter =
      options.adapter ??
      (transport === 'node-bridge'
        ? new NodeBridgeLibreOfficeAdapter(options)
        : new InProcessLibreOfficeAdapter(options))

    this.semaphore = new AbortableSemaphore(
      options.maxConcurrency ?? OFFICE_KIT_DEFAULTS.maxConcurrency,
    )
    this.cache = new DiskLruCache(
      options.cacheDir ?? join(tmpdir(), 'selection-office-kit-cache'),
      options.maxDiskCacheBytes ?? OFFICE_KIT_DEFAULTS.maxDiskCacheBytes,
      !options.disableDiskCache,
    )
    this.maxInputBytes = options.maxInputBytes ?? OFFICE_KIT_DEFAULTS.maxInputBytes
    this.maxOutputBytes = options.maxOutputBytes ?? OFFICE_KIT_DEFAULTS.maxOutputBytes
    this.tempRoot = options.tempRoot ?? tmpdir()
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'OfficeKitService has been disposed.')
    }
  }

  private async readBoundedInput(filePath: string): Promise<{ bytes: Uint8Array; sha256: string }> {
    let st
    try {
      st = await stat(filePath)
    } catch (error) {
      throw new OfficeKitError(
        'invalid-request',
        `Input file not found or unreadable: "${filePath}".`,
        { cause: error },
      )
    }
    if (!st.isFile()) {
      throw new OfficeKitError('invalid-request', `Input path is not a regular file: "${filePath}".`)
    }
    if (st.size === 0) {
      throw new OfficeKitError('invalid-document', `Input file is empty: "${filePath}".`)
    }
    if (st.size > this.maxInputBytes) {
      throw new OfficeKitError(
        'invalid-request',
        `Input file size (${st.size} bytes) exceeds maxInputBytes (${this.maxInputBytes} bytes).`,
      )
    }

    const buf = await readFile(filePath)
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    return { bytes, sha256: sha256Hex(bytes) }
  }

  private async withPrivateWorkDir<T>(
    inputBytes: Uint8Array,
    inputExt: string,
    fn: (workDir: string, snapshotInputPath: string) => Promise<T>,
  ): Promise<T> {
    await mkdir(this.tempRoot, { recursive: true })
    const workDir = await mkdtemp(join(this.tempRoot, 'office-kit-'))
    await chmod(workDir, 0o700).catch(() => undefined)
    const snapshotInputPath = join(workDir, `input.${inputExt}`)
    await writeFile(snapshotInputPath, inputBytes, { mode: 0o600 })
    try {
      return await fn(workDir, snapshotInputPath)
    } finally {
      await safeRemoveDir(workDir)
    }
  }

  async discoverRuntime(): Promise<OfficeKitRuntimeInfo> {
    return this.adapter.discoverRuntime()
  }

  async renderPdf(input: OfficeRenderPdfInput): Promise<OfficeRenderPdfResult> {
    this.assertActive()
    if (input.signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted.')
    }

    const ext = normalizeExt(input.path) as OfficeRenderableFormat
    if (!RENDERABLE_FORMATS.has(ext)) {
      throw new OfficeKitError(
        'unsupported-format',
        `Unsupported format ".${ext || '(none)'}" for renderPdf.`,
      )
    }

    const { bytes, sha256 } = await this.readBoundedInput(input.path)

    // PDF zero-conversion passthrough
    if (ext === 'pdf') {
      if (!hasPdfSignature(bytes)) {
        throw new OfficeKitError(
          'invalid-document',
          `Input PDF "${input.path}" does not contain a valid %PDF- header.`,
        )
      }
      const pageCount = await countPdfPagesAccurate(bytes)
      if (input.knownSha256 && input.knownSha256 === sha256) {
        return {
          path: input.path,
          pdf: new Uint8Array(0),
          pageCount,
          missingFonts: [],
          sha256,
          renderer: 'passthrough',
          cached: true,
          unchanged: true,
        }
      }
      return {
        path: input.path,
        pdf: bytes,
        pageCount,
        missingFonts: [],
        sha256,
        renderer: 'passthrough',
        cached: false,
      }
    }

    // Fast-path unchanged check against disk cache metadata
    if (input.knownSha256 && input.knownSha256 === sha256) {
      const cachedMeta = await this.cache.getPdfMeta(sha256)
      if (cachedMeta) {
        return {
          path: input.path,
          pdf: new Uint8Array(0),
          pageCount: cachedMeta.pageCount,
          missingFonts: cachedMeta.missingFonts,
          sha256,
          renderer: cachedMeta.renderer,
          cached: true,
          unchanged: true,
        }
      }
    }

    // Cache hit check
    const cached = await this.cache.getPdf(sha256)
    if (cached) {
      return {
        path: input.path,
        pdf: cached.pdf,
        pageCount: cached.meta.pageCount,
        missingFonts: cached.meta.missingFonts,
        sha256,
        renderer: cached.meta.renderer,
        cached: true,
      }
    }

    // Cache miss -> queued LibreOffice render
    return this.semaphore.run(input.signal, async () => {
      // Re-check cache after acquiring semaphore in case a parallel caller just populated it
      const lateHit = await this.cache.getPdf(sha256)
      if (lateHit) {
        return {
          path: input.path,
          pdf: lateHit.pdf,
          pageCount: lateHit.meta.pageCount,
          missingFonts: lateHit.meta.missingFonts,
          sha256,
          renderer: lateHit.meta.renderer,
          cached: true,
        }
      }

      return this.withPrivateWorkDir(bytes, ext, async (workDir, snapshotInput) => {
        const tempOutputPdf = join(workDir, 'output.pdf')
        const res = await this.adapter.renderPdf(
          { inputPath: snapshotInput, outputPath: tempOutputPdf },
          input.signal,
        )
        const pdfBuf = await readFile(tempOutputPdf)
        const pdf = new Uint8Array(pdfBuf.buffer, pdfBuf.byteOffset, pdfBuf.byteLength)
        if (!hasPdfSignature(pdf)) {
          throw new OfficeKitError('engine-failed', 'LibreOfficeKit produced an invalid PDF output.')
        }
        if (pdf.byteLength > this.maxOutputBytes) {
          throw new OfficeKitError(
            'output-too-large',
            `Rendered PDF size (${pdf.byteLength} bytes) exceeds maxOutputBytes (${this.maxOutputBytes} bytes).`,
          )
        }

        const meta: CachedPdfMeta = {
          pageCount: res.pageCount,
          missingFonts: res.missingFonts,
          renderer: res.backend,
        }
        await this.cache.putPdf(sha256, pdf, meta)

        return {
          path: input.path,
          pdf,
          pageCount: res.pageCount,
          missingFonts: res.missingFonts,
          sha256,
          renderer: res.backend,
          cached: false,
        }
      })
    })
  }

  async renderImages(input: OfficeRenderImagesInput): Promise<OfficeRenderImagesResult> {
    this.assertActive()
    if (input.signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted.')
    }

    const ext = normalizeExt(input.path) as OfficeRenderableFormat
    if (!RENDERABLE_FORMATS.has(ext)) {
      throw new OfficeKitError(
        'unsupported-format',
        `Unsupported format ".${ext || '(none)'}" for renderImages.`,
      )
    }

    const isSpreadsheet = SPREADSHEET_FORMATS.has(ext)
    if (isSpreadsheet && input.pages !== undefined) {
      throw new OfficeKitError(
        'invalid-request',
        '"pages" is not supported for spreadsheets (.xlsx/.xls/.ods). Use "sheet" and/or "range" instead.',
      )
    }
    if (!isSpreadsheet && (input.sheet !== undefined || input.range !== undefined)) {
      throw new OfficeKitError(
        'invalid-request',
        '"sheet" and "range" are only supported for spreadsheets (.xlsx/.xls/.ods). Use "pages" instead.',
      )
    }

    const dpi = input.dpi ?? OFFICE_KIT_DEFAULTS.defaultDpi
    if (!Number.isInteger(dpi) || dpi < OFFICE_KIT_DEFAULTS.minDpi || dpi > OFFICE_KIT_DEFAULTS.maxDpi) {
      throw new OfficeKitError(
        'invalid-request',
        `Invalid dpi=${dpi}; must be an integer between ${OFFICE_KIT_DEFAULTS.minDpi} and ${OFFICE_KIT_DEFAULTS.maxDpi}.`,
      )
    }

    const maxImages = input.maxImages ?? OFFICE_KIT_DEFAULTS.defaultMaxImages
    if (
      !Number.isInteger(maxImages) ||
      maxImages < OFFICE_KIT_DEFAULTS.minImages ||
      maxImages > OFFICE_KIT_DEFAULTS.maxImages
    ) {
      throw new OfficeKitError(
        'invalid-request',
        `Invalid maxImages=${maxImages}; must be an integer between ${OFFICE_KIT_DEFAULTS.minImages} and ${OFFICE_KIT_DEFAULTS.maxImages}.`,
      )
    }

    const { sheet, range } = isSpreadsheet
      ? parseExcelSheetAndRange(input.sheet, input.range)
      : { sheet: undefined, range: undefined }

    const { bytes, sha256 } = await this.readBoundedInput(input.path)

    // Deterministic OOXML health check (fast <50ms, also supplies worksheet list for .xlsx)
    let structuralIssues: OoxmlHealthIssue[] | undefined
    let sheets: string[] | undefined
    if (OOXML_FORMATS.has(ext)) {
      const report = validateOoxmlHealth(bytes, ext)
      if (report.xlsx) {
        sheets = report.xlsx.sheetNames
        if (sheet && !sheets.includes(sheet)) {
          throw new OfficeKitError(
            'invalid-document',
            `Worksheet "${sheet}" not found in "${input.path}". Available worksheets: ${sheets.join(', ')}.`,
            { details: { availableSheets: sheets } },
          )
        }
      }
      if (input.includeHealthCheck !== false && report.issues.length > 0) {
        structuralIssues = report.issues
      }
    }

    // Resolve `pages` spec (handling "last" when requested)
    let parsedPages: 'all' | number[] | undefined
    if (!isSpreadsheet) {
      let totalPages: number | undefined
      if (input.pages && pagesSpecUsesLast(input.pages)) {
        if (ext === 'pdf') {
          if (!hasPdfSignature(bytes)) {
            throw new OfficeKitError('invalid-document', `Invalid PDF header in "${input.path}".`)
          }
          totalPages = await countPdfPagesAccurate(bytes)
        } else {
          // Use cached renderPdf to obtain exact LibreOffice physical page count
          const pdfRes = await this.renderPdf({ path: input.path, signal: input.signal })
          totalPages = pdfRes.pageCount
        }
      }
      parsedPages = parsePagesSpec(input.pages, maxImages, totalPages)
    }

    const cacheKey = sha256Hex(
      JSON.stringify({
        sha256,
        pages: parsedPages ?? null,
        sheet: sheet ?? null,
        range: range ?? null,
        dpi,
        maxImages,
      }),
    )

    const cached = await this.cache.getImages(cacheKey)
    if (cached) {
      return {
        path: input.path,
        format: ext,
        images: cached.images,
        pageCount: cached.manifest.pageCount,
        dpi: cached.manifest.dpi,
        missingFonts: cached.manifest.missingFonts,
        renderer: cached.manifest.renderer,
        ...(sheets ?? cached.manifest.sheets ? { sheets: sheets ?? cached.manifest.sheets } : {}),
        ...(structuralIssues?.length ? { structuralIssues } : {}),
      }
    }

    return this.semaphore.run(input.signal, async () => {
      const lateHit = await this.cache.getImages(cacheKey)
      if (lateHit) {
        return {
          path: input.path,
          format: ext,
          images: lateHit.images,
          pageCount: lateHit.manifest.pageCount,
          dpi: lateHit.manifest.dpi,
          missingFonts: lateHit.manifest.missingFonts,
          renderer: lateHit.manifest.renderer,
          ...(sheets ?? lateHit.manifest.sheets ? { sheets: sheets ?? lateHit.manifest.sheets } : {}),
          ...(structuralIssues?.length ? { structuralIssues } : {}),
        }
      }

      return this.withPrivateWorkDir(bytes, ext, async (workDir, snapshotInput) => {
        // NOTE: libreoffice-kit requires `outputDir` to NOT exist beforehand!
        const outputDir = join(workDir, 'images')
        let res
        try {
          res = await this.adapter.renderImages(
            {
              inputPath: snapshotInput,
              outputDir,
              ...(parsedPages !== undefined ? { pages: parsedPages } : {}),
              ...(sheet !== undefined ? { sheet } : {}),
              ...(range !== undefined ? { range } : {}),
              dpi,
              maxPages: maxImages,
            },
            input.signal,
          )
        } catch (error) {
          throw mapLibreOfficeError(error, { operation: 'renderImages' })
        }

        const images: OfficeRenderedImage[] = []
        for (const meta of res.images) {
          const pngBuf = await readFile(meta.path)
          const png = new Uint8Array(pngBuf.buffer, pngBuf.byteOffset, pngBuf.byteLength)
          images.push({
            ...(meta.page !== undefined ? { page: meta.page } : {}),
            ...(meta.sheet !== undefined ? { sheet: meta.sheet } : {}),
            ...(meta.range !== undefined ? { range: meta.range } : {}),
            width: meta.width,
            height: meta.height,
            png,
            bytes: png.byteLength,
          })
        }

        const discoveredSheets =
          sheets ??
          (isSpreadsheet
            ? Array.from(
                new Set(
                  images
                    .map(img => img.sheet)
                    .filter((name): name is string => typeof name === 'string' && name.length > 0),
                ),
              )
            : undefined)

        await this.cache.putImages(
          cacheKey,
          {
            format: ext,
            pageCount: res.pageCount,
            dpi: res.dpi,
            missingFonts: res.missingFonts,
            renderer: res.backend,
            ...(discoveredSheets?.length ? { sheets: discoveredSheets } : {}),
          },
          images,
        )

        return {
          path: input.path,
          format: ext,
          images,
          pageCount: res.pageCount,
          dpi: res.dpi,
          missingFonts: res.missingFonts,
          renderer: res.backend,
          ...(discoveredSheets?.length ? { sheets: discoveredSheets } : {}),
          ...(structuralIssues?.length ? { structuralIssues } : {}),
        }
      })
    })
  }

  async convert(input: OfficeConvertInput): Promise<OfficeConvertResult> {
    this.assertActive()
    if (input.signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted.')
    }

    const inputExt = normalizeExt(input.inputPath)
    const outputExt = normalizeExt(input.outputPath)
    const allowedOutputs = CONVERSION_MATRIX[inputExt]

    if (!allowedOutputs) {
      throw new OfficeKitError(
        'unsupported-format',
        `Unsupported input format ".${inputExt || '(none)'}" for convert.`,
      )
    }
    if (!allowedOutputs.includes(outputExt)) {
      throw new OfficeKitError(
        'unsupported-format',
        `Cannot convert ".${inputExt}" to ".${outputExt || '(none)'}". Allowed outputs: ${allowedOutputs.map(e => `.${e}`).join(', ')}.`,
      )
    }
    if (input.sheet !== undefined && outputExt !== 'csv') {
      throw new OfficeKitError(
        'invalid-request',
        'The "sheet" parameter is only valid when exporting a spreadsheet to .csv.',
      )
    }
    if (normalizePathCompare(input.inputPath) === normalizePathCompare(input.outputPath)) {
      throw new OfficeKitError(
        'invalid-request',
        'outputPath must differ from inputPath; in-place conversion is not supported.',
      )
    }

    const overwrite = Boolean(input.overwrite)
    if (!overwrite && existsSync(input.outputPath)) {
      throw new OfficeKitError(
        'invalid-request',
        `Output file already exists at "${input.outputPath}". Pass overwrite: true to replace it atomically.`,
      )
    }

    const { bytes } = await this.readBoundedInput(input.inputPath)

    // Pre-check multi-sheet .xlsx -> .csv so we can return exact available worksheet names
    if (inputExt === 'xlsx' && outputExt === 'csv') {
      const health = validateOoxmlHealth(bytes, 'xlsx')
      const sheetNames = health.xlsx?.sheetNames ?? []
      if (!input.sheet && sheetNames.length > 1) {
        throw new OfficeKitError(
          'invalid-request',
          `Multi-sheet workbook requires "sheet" for .csv export. Available sheets: ${sheetNames.join(', ')}.`,
          { details: { availableSheets: sheetNames } },
        )
      }
      if (input.sheet && sheetNames.length > 0 && !sheetNames.includes(input.sheet)) {
        throw new OfficeKitError(
          'invalid-document',
          `Worksheet "${input.sheet}" not found. Available sheets: ${sheetNames.join(', ')}.`,
          { details: { availableSheets: sheetNames } },
        )
      }
    }

    return this.semaphore.run(input.signal, async () => {
      return this.withPrivateWorkDir(bytes, inputExt, async (workDir, snapshotInput) => {
        const tempOutput = join(workDir, `output.${outputExt}`)
        const res = await this.adapter.convert(
          {
            inputPath: snapshotInput,
            outputPath: tempOutput,
            ...(input.sheet !== undefined ? { sheet: input.sheet } : {}),
          },
          input.signal,
        )

        const outBuf = await readFile(tempOutput)
        const outBytes = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)

        if (outBytes.byteLength > this.maxOutputBytes) {
          throw new OfficeKitError(
            'output-too-large',
            `Converted output (${outBytes.byteLength} bytes) exceeds maxOutputBytes (${this.maxOutputBytes} bytes).`,
          )
        }
        if (outputExt === 'pdf' && !hasPdfSignature(outBytes)) {
          throw new OfficeKitError('engine-failed', 'Converted PDF output failed %PDF- signature check.')
        }
        if (ZIP_OUTPUT_FORMATS.has(outputExt) && !hasZipSignature(outBytes)) {
          throw new OfficeKitError(
            'engine-failed',
            `Converted .${outputExt} output failed ZIP container signature check.`,
          )
        }

        await atomicWriteFile(input.outputPath, outBytes, overwrite)

        return {
          inputPath: input.inputPath,
          outputPath: input.outputPath,
          inputFormat: inputExt,
          outputFormat: outputExt,
          bytes: outBytes.byteLength,
          ...(res.pageCount !== undefined ? { pageCount: res.pageCount } : {}),
          missingFonts: res.missingFonts,
          renderer: res.backend,
        }
      })
    })
  }

  async recalculate(input: OfficeRecalculateInput): Promise<OfficeRecalculateResult> {
    this.assertActive()
    if (input.signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted.')
    }

    const inputExt = normalizeExt(input.path)
    if (inputExt !== 'xlsx' && inputExt !== 'xls' && inputExt !== 'ods') {
      throw new OfficeKitError(
        'unsupported-format',
        `Unsupported format ".${inputExt || '(none)'}" for recalculate. Supported: .xlsx, .xls, .ods.`,
      )
    }

    const finalOutputPath = input.outputPath ?? input.path
    const outputExt = normalizeExt(finalOutputPath)
    if (outputExt !== 'xlsx' && outputExt !== 'ods') {
      throw new OfficeKitError(
        'unsupported-format',
        `Recalculate output must be .xlsx or .ods (got ".${outputExt || '(none)'}"). ` +
          (inputExt === 'xls' && !input.outputPath
            ? 'Specify an outputPath ending in .xlsx or .ods when recalculating a legacy .xls workbook.'
            : ''),
      )
    }

    const { bytes } = await this.readBoundedInput(input.path)

    return this.semaphore.run(input.signal, async () => {
      return this.withPrivateWorkDir(bytes, inputExt, async (workDir, snapshotInput) => {
        const tempOutput = join(workDir, `recalculated.${outputExt}`)
        const res = await this.adapter.recalculate(
          { inputPath: snapshotInput, outputPath: tempOutput },
          input.signal,
        )

        const outBuf = await readFile(tempOutput)
        const outBytes = new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength)

        if (!hasZipSignature(outBytes)) {
          throw new OfficeKitError(
            'engine-failed',
            `Recalculated .${outputExt} workbook failed ZIP container signature check.`,
          )
        }
        if (outBytes.byteLength > this.maxOutputBytes) {
          throw new OfficeKitError(
            'output-too-large',
            `Recalculated output (${outBytes.byteLength} bytes) exceeds maxOutputBytes (${this.maxOutputBytes} bytes).`,
          )
        }

        // Atomic replace (for in-place or explicit outputPath)
        await atomicWriteFile(finalOutputPath, outBytes, true)

        let sheetNames: string[] = []
        let formulaCount = 0
        let uncachedFormulaCount = 0
        let formulaErrors: OfficeRecalculateResult['formulaErrors'] = []
        let structuralIssues: OoxmlHealthIssue[] = []

        if (outputExt === 'xlsx') {
          const health = validateOoxmlHealth(outBytes, 'xlsx')
          structuralIssues = health.issues
          if (health.xlsx) {
            sheetNames = health.xlsx.sheetNames
            formulaCount = health.xlsx.formulaCount
            uncachedFormulaCount = health.xlsx.uncachedFormulaCount
            formulaErrors = health.xlsx.formulaErrors
          }
        }

        return {
          path: finalOutputPath,
          backend: res.backend as OfficeKitBackend,
          sheetNames,
          formulaCount,
          uncachedFormulaCount,
          formulaErrors,
          missingFonts: res.missingFonts,
          structuralIssues,
        }
      })
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.semaphore.dispose()
    await this.adapter.dispose()
  }
}

export function createOfficeKitService(
  options: CreateOfficeKitServiceOptions = {},
): OfficeKitService {
  return new DefaultOfficeKitService(options)
}
