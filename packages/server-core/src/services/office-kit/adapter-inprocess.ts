/**
 * In-process LibreOfficeKit adapter for Electron (Node 22.21.1) and Node >= 22.19 hosts.
 *
 * Uses a bundler-opaque dynamic import (`new Function`) so esbuild NEVER inlines
 * `@deepseek-ai/libreoffice-kit` (which relies on `import.meta.url` workers and `koffi`).
 * Maintains a bounded pool of `Converter` instances sharing a single `ConverterFactory`
 * and its bounded font metadata cache.
 */

import { pathToFileURL } from 'node:url'
import type {
  Converter,
  ConverterFactory,
  ConverterOptions,
} from '@deepseek-ai/libreoffice-kit'
import {
  createEnginePackageResolver,
  resolveEnginePackage,
  resolveLibreOfficeKitEntry,
  resolvePlatformEnginePackageName,
} from './engine-resolver.ts'
import {
  OFFICE_KIT_DEFAULTS,
  OfficeKitError,
  type OfficeKitBackend,
  type OfficeKitErrorCode,
  type OfficeKitRuntimeInfo,
  type OfficeKitTransport,
} from './types.ts'

const SANS_CJK_FAMILIES = [
  'Noto Sans CJK SC',
  'Noto Sans SC',
  'Source Han Sans SC',
  'Source Han Sans CN',
  'PingFang SC',
  'Microsoft YaHei',
  '微软雅黑',
  'SimHei',
  '黑体',
  'Heiti SC',
  'STHeiti',
] as const

/**
 * Default LibreOfficeKit fallback groups augmented with Chinese corporate
 * presentation aliases (`思源黑体 CN`, `Source Han Sans CN`, `等线`, etc.)
 * so templates referencing unbundled CJK family variants map cleanly to
 * installed Noto Sans / Microsoft YaHei / PingFang SC faces.
 */
export const SELECTION_OFFICE_FONT_FALLBACKS: readonly (readonly string[])[] = [
  ['Calibri', 'Carlito'],
  ['Calibri Light', 'Carlito', 'Calibri'],
  ['Cambria', 'Caladea'],
  ['思源黑体 CN', '思源黑体 CN Normal', '思源黑体 CN Medium', '思源黑体 CN Bold', 'Source Han Sans CN', 'Source Han Sans SC', 'Noto Sans CJK SC', 'Noto Sans SC', 'Microsoft YaHei', 'PingFang SC', 'SimHei'],
  ['思源宋体 CN', 'Source Han Serif CN', 'Source Han Serif SC', 'Noto Serif CJK SC', 'Noto Serif SC', 'SimSun', '宋体'],
  ['等线', 'DengXian', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans SC'],
  ['宋体', 'SimSun', 'NSimSun', 'Songti SC', 'STSong', 'Noto Serif CJK SC', 'Noto Serif SC', 'Source Han Serif SC'],
  ['黑体', 'SimHei', 'Heiti SC', 'STHeiti', 'Noto Sans CJK SC', 'Noto Sans SC', 'Source Han Sans SC'],
  ['微软雅黑', 'Microsoft YaHei', 'Microsoft YaHei UI', 'PingFang SC', 'Noto Sans CJK SC', 'Noto Sans SC'],
  ['楷体', 'KaiTi', 'Kaiti SC', 'STKaiti', 'LXGW WenKai'],
  ['仿宋', 'FangSong', 'STFangsong', 'Songti SC', 'Noto Serif CJK SC'],
  ['sans-serif', 'Arial', 'Liberation Sans', 'Helvetica', 'DejaVu Sans', 'Calibri', 'Calibri Light', 'Carlito', ...SANS_CJK_FAMILIES],
  ['serif', 'Times New Roman', 'Liberation Serif', 'Times', 'DejaVu Serif', 'Cambria', 'Caladea', 'SimSun', 'NSimSun', '宋体', 'Songti SC', 'STSong', 'Noto Serif CJK SC', 'Noto Serif SC', 'Source Han Serif SC'],
  ['monospace', 'Courier New', 'Liberation Mono', 'DejaVu Sans Mono', 'Menlo', 'Monaco', 'Courier', 'NSimSun', 'Noto Sans Mono CJK SC', ...SANS_CJK_FAMILIES],
  ['Symbol', 'Standard Symbols PS', 'OpenSymbol'],
]

export interface AdapterOptions {
  maxConcurrency?: number
  timeoutMs?: number
  maxInputBytes?: number
  maxOutputBytes?: number
  maxArchiveEntries?: number
  maxUncompressedBytes?: number
  fontMetadataCacheDirectory?: string | false
  maxFontMetadataCacheBytes?: number
  maxFontResolutionEntries?: number
  fontFallbacks?: string[][]
  resourcesPath?: string
  extraSearchRoots?: string[]
  /** Optional Node executable path for `NodeBridgeLibreOfficeAdapter` (defaults to `'node'`). */
  nodeExecutable?: string
}

export interface AdapterRenderPdfRequest {
  inputPath: string
  outputPath: string
}

export interface AdapterRenderPdfResult {
  backend: OfficeKitBackend
  missingFonts: string[]
  pageCount: number
}

export interface AdapterRenderImagesRequest {
  inputPath: string
  outputDir: string
  pages?: 'all' | number[]
  sheet?: string
  range?: string
  dpi?: number
  maxPages?: number
}

export interface AdapterRenderedImageMeta {
  index: number
  page?: number
  sheet?: string
  range?: string
  rtl?: boolean
  path: string
  width: number
  height: number
  byteLength: number
}

export interface AdapterRenderImagesResult {
  backend: OfficeKitBackend
  rasterEngine: 'libreoffice' | 'pdfium'
  dpi: number
  pageCount: number
  images: AdapterRenderedImageMeta[]
  missingFonts: string[]
}

export interface AdapterConvertRequest {
  inputPath: string
  outputPath: string
  sheet?: string
}

export interface AdapterConvertResult {
  backend: OfficeKitBackend
  missingFonts: string[]
  pageCount?: number
}

export interface AdapterRecalculateRequest {
  inputPath: string
  outputPath: string
}

export interface AdapterRecalculateResult {
  backend: OfficeKitBackend
  missingFonts: string[]
}

export interface LibreOfficeAdapter {
  readonly transport: OfficeKitTransport
  discoverRuntime(): Promise<OfficeKitRuntimeInfo>
  renderPdf(request: AdapterRenderPdfRequest, signal?: AbortSignal): Promise<AdapterRenderPdfResult>
  renderImages(request: AdapterRenderImagesRequest, signal?: AbortSignal): Promise<AdapterRenderImagesResult>
  convert(request: AdapterConvertRequest, signal?: AbortSignal): Promise<AdapterConvertResult>
  recalculate(request: AdapterRecalculateRequest, signal?: AbortSignal): Promise<AdapterRecalculateResult>
  dispose(): Promise<void>
}

type LibreOfficeKitModule = typeof import('@deepseek-ai/libreoffice-kit')

// Prevent esbuild/bundlers from statically analyzing or inlining `@deepseek-ai/libreoffice-kit`.
const nativeImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<LibreOfficeKitModule>

export function mapLibreOfficeError(
  error: unknown,
  context?: { operation?: 'renderPdf' | 'renderImages' | 'convert' | 'recalculate' | 'discover' },
): OfficeKitError {
  if (error instanceof OfficeKitError) return error

  const errObj = error && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
  const rawName = typeof errObj?.name === 'string' ? errObj.name : ''
  const rawCode = typeof errObj?.code === 'string' ? errObj.code : ''
  const rawMessage = error instanceof Error ? error.message : String(error)

  if (rawName === 'AbortError' || rawCode === 'ABORT_ERR' || rawCode === 'cancelled') {
    return new OfficeKitError('cancelled', rawMessage || 'Operation cancelled.', { cause: error })
  }

  let mappedCode: OfficeKitErrorCode = 'engine-failed'
  let message = rawMessage || 'LibreOfficeKit operation failed.'

  switch (rawCode) {
    case 'output-too-large':
      mappedCode = 'output-too-large'
      if (context?.operation === 'renderImages') {
        message =
          `${rawMessage}. ` +
          'Specify a narrower `pages` subset (for example `pages: "1-10"`) for PowerPoint/Word/PDF, ' +
          'or specify an exact `sheet` and A1 `range` (for example `sheet: "Summary", range: "A1:P40"`) for spreadsheets.'
      }
      break
    case 'input-too-large':
    case 'invalid-request':
      mappedCode = 'invalid-request'
      break
    case 'invalid-document':
      mappedCode = 'invalid-document'
      break
    case 'unsupported-format':
      mappedCode = 'unsupported-format'
      break
    case 'timeout':
      mappedCode = 'timeout'
      break
    case 'unavailable':
      mappedCode = 'unavailable'
      break
    case 'invalid-output':
    case 'failed':
    default:
      mappedCode = 'engine-failed'
      break
  }

  return new OfficeKitError(mappedCode, message, {
    cause: error,
    details: rawCode ? { engineErrorCode: rawCode } : undefined,
  })
}

export class InProcessLibreOfficeAdapter implements LibreOfficeAdapter {
  readonly transport: OfficeKitTransport = 'in-process'

  private readonly options: AdapterOptions
  private readonly resolveEngine: (name: string) => string
  private modulePromise: Promise<LibreOfficeKitModule> | null = null
  private factoryPromise: Promise<ConverterFactory> | null = null
  private readonly idleConverters: Converter[] = []
  private readonly allConverters = new Set<Converter>()
  private disposed = false

  constructor(options: AdapterOptions = {}) {
    this.options = options
    this.resolveEngine = createEnginePackageResolver({
      resourcesPath: options.resourcesPath,
      extraSearchRoots: options.extraSearchRoots,
    })
  }

  private buildConverterOptions(): ConverterOptions {
    return {
      resolveEnginePackage: this.resolveEngine,
      timeoutMs: this.options.timeoutMs ?? OFFICE_KIT_DEFAULTS.timeoutMs,
      maxInputBytes: this.options.maxInputBytes ?? OFFICE_KIT_DEFAULTS.maxInputBytes,
      maxOutputBytes: this.options.maxOutputBytes ?? OFFICE_KIT_DEFAULTS.maxOutputBytes,
      maxArchiveEntries: this.options.maxArchiveEntries ?? OFFICE_KIT_DEFAULTS.maxArchiveEntries,
      maxUncompressedBytes:
        this.options.maxUncompressedBytes ?? OFFICE_KIT_DEFAULTS.maxUncompressedBytes,
      maxFontMetadataCacheBytes:
        this.options.maxFontMetadataCacheBytes ?? OFFICE_KIT_DEFAULTS.maxFontMetadataCacheBytes,
      maxFontResolutionEntries:
        this.options.maxFontResolutionEntries ?? OFFICE_KIT_DEFAULTS.maxFontResolutionEntries,
      fontFallbacks: (this.options.fontFallbacks ?? SELECTION_OFFICE_FONT_FALLBACKS).map(group => [...group]),
      ...(this.options.fontMetadataCacheDirectory !== undefined
        ? { fontMetadataCacheDirectory: this.options.fontMetadataCacheDirectory }
        : {}),
    }
  }

  private async loadModule(): Promise<LibreOfficeKitModule> {
    if (!this.modulePromise) {
      this.modulePromise = (async () => {
        const entry = resolveLibreOfficeKitEntry({
          resourcesPath: this.options.resourcesPath,
          extraSearchRoots: this.options.extraSearchRoots,
        })
        if (entry) {
          return nativeImport(pathToFileURL(entry).href)
        }
        return nativeImport('@deepseek-ai/libreoffice-kit')
      })().catch(error => {
        this.modulePromise = null
        throw new OfficeKitError(
          'unavailable',
          `Failed to load @deepseek-ai/libreoffice-kit: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      })
    }
    return this.modulePromise
  }

  private async getFactory(): Promise<ConverterFactory> {
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'InProcessLibreOfficeAdapter has been disposed.')
    }
    if (!this.factoryPromise) {
      this.factoryPromise = (async () => {
        const mod = await this.loadModule()
        return mod.createConverterFactory(this.buildConverterOptions())
      })().catch(error => {
        this.factoryPromise = null
        throw mapLibreOfficeError(error, { operation: 'discover' })
      })
    }
    return this.factoryPromise
  }

  private async withConverter<T>(
    operation: 'renderPdf' | 'renderImages' | 'convert' | 'recalculate',
    signal: AbortSignal | undefined,
    fn: (converter: Converter) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'InProcessLibreOfficeAdapter has been disposed.')
    }
    if (signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted before execution.')
    }

    const factory = await this.getFactory()
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'InProcessLibreOfficeAdapter has been disposed.')
    }

    let converter = this.idleConverters.pop()
    if (!converter) {
      converter = await factory.create()
      this.allConverters.add(converter)
    }

    try {
      return await fn(converter)
    } catch (error) {
      if (signal?.aborted) {
        throw new OfficeKitError('cancelled', 'Operation cancelled.', { cause: error })
      }
      throw mapLibreOfficeError(error, { operation })
    } finally {
      if (!this.disposed && this.allConverters.has(converter)) {
        this.idleConverters.push(converter)
      }
    }
  }

  async discoverRuntime(): Promise<OfficeKitRuntimeInfo> {
    const enginePackage = resolvePlatformEnginePackageName()
    let enginePath: string | undefined
    if (enginePackage) {
      try {
        enginePath = resolveEnginePackage(enginePackage, {
          resourcesPath: this.options.resourcesPath,
          extraSearchRoots: this.options.extraSearchRoots,
        })
      } catch {
        // Let discoverRuntime report unavailability or WASM fallback cleanly
      }
    }

    try {
      const mod = await this.loadModule()
      const info = await mod.discoverRuntime(this.buildConverterOptions())
      return {
        available: true,
        backend: info.backend,
        transport: this.transport,
        enginePackage,
        enginePath,
        version: info.version,
      }
    } catch (error) {
      return {
        available: false,
        backend: null,
        transport: this.transport,
        enginePackage,
        enginePath,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async renderPdf(
    request: AdapterRenderPdfRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRenderPdfResult> {
    return this.withConverter('renderPdf', signal, async converter => {
      const res = await converter.render(
        { inputPath: request.inputPath, outputPath: request.outputPath },
        signal,
      )
      return {
        backend: res.backend,
        missingFonts: [...res.missingFonts],
        pageCount: res.pageCount ?? 1,
      }
    })
  }

  async renderImages(
    request: AdapterRenderImagesRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRenderImagesResult> {
    return this.withConverter('renderImages', signal, async converter => {
      const res = await converter.renderImages(
        {
          inputPath: request.inputPath,
          outputDir: request.outputDir,
          ...(request.pages !== undefined ? { pages: request.pages } : {}),
          ...(request.sheet !== undefined ? { sheet: request.sheet } : {}),
          ...(request.range !== undefined ? { range: request.range } : {}),
          ...(request.dpi !== undefined ? { dpi: request.dpi } : {}),
          ...(request.maxPages !== undefined ? { maxPages: request.maxPages } : {}),
        },
        signal,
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
  }

  async convert(
    request: AdapterConvertRequest,
    signal?: AbortSignal,
  ): Promise<AdapterConvertResult> {
    return this.withConverter('convert', signal, async converter => {
      const res = await converter.convert(
        {
          inputPath: request.inputPath,
          outputPath: request.outputPath,
          ...(request.sheet !== undefined ? { sheet: request.sheet } : {}),
        },
        signal,
      )
      return {
        backend: res.backend,
        missingFonts: [...res.missingFonts],
        ...(res.pageCount !== undefined ? { pageCount: res.pageCount } : {}),
      }
    })
  }

  async recalculate(
    request: AdapterRecalculateRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRecalculateResult> {
    return this.withConverter('recalculate', signal, async converter => {
      const res = await converter.recalculate(
        { inputPath: request.inputPath, outputPath: request.outputPath },
        signal,
      )
      return {
        backend: res.backend,
        missingFonts: [...res.missingFonts],
      }
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.idleConverters.length = 0
    this.allConverters.clear()
    const factoryPromise = this.factoryPromise
    this.factoryPromise = null
    if (factoryPromise) {
      try {
        const factory = await factoryPromise
        await factory.dispose()
      } catch {
        // Ignore cleanup errors during dispose
      }
    }
  }
}
