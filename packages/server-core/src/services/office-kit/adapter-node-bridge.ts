/**
 * Node (>=22.19) stdio JSON-RPC bridge adapter for Bun hosts (`packages/server` & `bun test`).
 *
 * Spawns a resident lightweight Node ESM worker (`bridge-worker.mjs`) that invokes
 * `@deepseek-ai/libreoffice-kit` in native Node (completely bypassing Bun's
 * `worker.stdout === null` crash and missing Linux `glibcVersionRuntime`).
 *
 * Features:
 * - Lazy startup & automatic respawn after crash or timeout
 * - Per-request `AbortSignal` cancellation forwarding
 * - Hard watchdog timeout that kills a wedged worker and allows clean rebuild on next call
 * - Clean `dispose()` that stops the worker and awaits process exit
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import {
  mapLibreOfficeError,
  SELECTION_OFFICE_FONT_FALLBACKS,
  type AdapterConvertRequest,
  type AdapterConvertResult,
  type AdapterOptions,
  type AdapterRecalculateRequest,
  type AdapterRecalculateResult,
  type AdapterRenderImagesRequest,
  type AdapterRenderImagesResult,
  type AdapterRenderPdfRequest,
  type AdapterRenderPdfResult,
  type LibreOfficeAdapter,
} from './adapter-inprocess.ts'
import {
  OFFICE_KIT_DEFAULTS,
  OfficeKitError,
  type OfficeKitRuntimeInfo,
  type OfficeKitTransport,
} from './types.ts'

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
  cleanupAbort?: () => void
  operation?: 'renderPdf' | 'renderImages' | 'convert' | 'recalculate' | 'discover'
}

interface BridgeResponseFrame {
  id: number
  ok: boolean
  result?: unknown
  error?: { name?: string; code?: string; message?: string }
}

function resolveBridgeWorkerPath(): string {
  // Both Bun (ESM/TS) and CJS bundles provide `__dirname`, avoiding esbuild's
  // `empty-import-meta` warning when bundling Electron's CJS main entry.
  const dir = typeof __dirname === 'string' ? __dirname : process.cwd()
  const localPath = join(dir, 'bridge-worker.mjs')
  if (existsSync(localPath)) return localPath
  throw new OfficeKitError(
    'unavailable',
    `OfficeKit Node bridge worker script not found at ${localPath}.`,
  )
}

export class NodeBridgeLibreOfficeAdapter implements LibreOfficeAdapter {
  readonly transport: OfficeKitTransport = 'node-bridge'

  private readonly options: AdapterOptions
  private readonly nodeExecutable: string
  private child: ChildProcessWithoutNullStreams | null = null
  private rl: ReadlineInterface | null = null
  private startPromise: Promise<ChildProcessWithoutNullStreams> | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private stderrTail = ''
  private disposed = false

  constructor(options: AdapterOptions = {}) {
    this.options = options
    this.nodeExecutable = options.nodeExecutable ?? process.env.CRAFT_OFFICE_NODE_BIN ?? 'node'
  }

  private async ensureWorker(): Promise<ChildProcessWithoutNullStreams> {
    if (this.disposed) {
      throw new OfficeKitError('unavailable', 'NodeBridgeLibreOfficeAdapter has been disposed.')
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }
    if (this.startPromise) {
      return this.startPromise
    }

    this.startPromise = this.spawnAndInitWorker().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async spawnAndInitWorker(): Promise<ChildProcessWithoutNullStreams> {
    const workerPath = resolveBridgeWorkerPath()
    this.stderrTail = ''

    const child = spawn(this.nodeExecutable, [workerPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    })

    this.child = child
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.rl = rl

    child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000)
    })

    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let frame: BridgeResponseFrame
      try {
        frame = JSON.parse(trimmed) as BridgeResponseFrame
      } catch {
        return
      }
      const entry = this.pending.get(frame.id)
      if (!entry) return
      this.pending.delete(frame.id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.cleanupAbort?.()

      if (frame.ok) {
        entry.resolve(frame.result)
      } else {
        const err = Object.assign(new Error(frame.error?.message ?? 'Bridge call failed'), {
          name: frame.error?.name ?? 'Error',
          code: frame.error?.code ?? 'failed',
        })
        entry.reject(mapLibreOfficeError(err, { operation: entry.operation }))
      }
    })

    const handleWorkerLoss = (reason: Error) => {
      if (this.child === child) {
        this.child = null
        this.rl?.close()
        this.rl = null
      }
      for (const [id, entry] of this.pending.entries()) {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        entry.cleanupAbort?.()
        entry.reject(reason)
      }
    }

    child.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'engine-failed'
      const message =
        code === 'unavailable'
          ? `Node.js (>=22.19.0) executable "${this.nodeExecutable}" not found for OfficeKit Bun bridge.`
          : `OfficeKit Node bridge failed to spawn: ${err.message}`
      handleWorkerLoss(new OfficeKitError(code, message, { cause: err }))
    })

    child.on('exit', (code, signal) => {
      const detail = this.stderrTail.trim()
      const msg =
        `OfficeKit Node bridge exited unexpectedly (code=${code}, signal=${signal})` +
        (detail ? `: ${detail}` : '')
      handleWorkerLoss(new OfficeKitError('engine-failed', msg))
    })

    // Initialize bridge worker configuration
    await this.sendRpc(
      child,
      'init',
      {
        timeoutMs: this.options.timeoutMs ?? OFFICE_KIT_DEFAULTS.timeoutMs,
        maxInputBytes: this.options.maxInputBytes ?? OFFICE_KIT_DEFAULTS.maxInputBytes,
        maxOutputBytes: this.options.maxOutputBytes ?? OFFICE_KIT_DEFAULTS.maxOutputBytes,
        maxArchiveEntries: this.options.maxArchiveEntries ?? OFFICE_KIT_DEFAULTS.maxArchiveEntries,
        maxUncompressedBytes:
          this.options.maxUncompressedBytes ?? OFFICE_KIT_DEFAULTS.maxUncompressedBytes,
        fontMetadataCacheDirectory: this.options.fontMetadataCacheDirectory,
        maxFontMetadataCacheBytes:
          this.options.maxFontMetadataCacheBytes ?? OFFICE_KIT_DEFAULTS.maxFontMetadataCacheBytes,
        maxFontResolutionEntries:
          this.options.maxFontResolutionEntries ?? OFFICE_KIT_DEFAULTS.maxFontResolutionEntries,
        fontFallbacks: (this.options.fontFallbacks ?? SELECTION_OFFICE_FONT_FALLBACKS).map(group => [...group]),
        resourcesPath: this.options.resourcesPath,
        extraSearchRoots: this.options.extraSearchRoots,
      },
      undefined,
      15_000,
      'discover',
    )

    return child
  }

  private killWorkerNow(child: ChildProcessWithoutNullStreams | null): void {
    if (!child) return
    if (this.child === child) {
      this.child = null
      this.rl?.close()
      this.rl = null
    }
    try {
      child.stdin.destroy()
    } catch {
      // ignore
    }
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL')
      }
    } catch {
      // ignore
    }
  }

  private sendRpc<T>(
    child: ChildProcessWithoutNullStreams,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    operation?: PendingCall['operation'],
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new OfficeKitError('cancelled', 'Operation aborted before dispatch.'))
    }

    const id = this.nextId++
    const watchdogMs = (timeoutMs ?? this.options.timeoutMs ?? OFFICE_KIT_DEFAULTS.timeoutMs) + 10_000

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const entry: PendingCall = {
        resolve: resolvePromise as (value: unknown) => void,
        reject: rejectPromise,
        timer: null,
        operation,
      }

      if (watchdogMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          entry.cleanupAbort?.()
          // Kill wedged worker so next call rebuilds cleanly
          this.killWorkerNow(child)
          rejectPromise(
            new OfficeKitError(
              'timeout',
              `OfficeKit Node bridge timed out after ${watchdogMs}ms on ${method}; worker restarted.`,
            ),
          )
        }, watchdogMs)
      }

      if (signal) {
        const onAbort = () => {
          if (child.exitCode === null && !child.killed && child.stdin.writable) {
            try {
              child.stdin.write(`${JSON.stringify({ id: 0, method: 'cancel', params: { targetId: id } })}\n`)
            } catch {
              // ignore
            }
          }
          if (this.pending.delete(id)) {
            if (entry.timer) clearTimeout(entry.timer)
            entry.cleanupAbort?.()
            rejectPromise(new OfficeKitError('cancelled', 'Operation cancelled.'))
          }
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, entry)

      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
      } catch (error) {
        if (this.pending.delete(id)) {
          if (entry.timer) clearTimeout(entry.timer)
          entry.cleanupAbort?.()
          rejectPromise(
            new OfficeKitError(
              'engine-failed',
              `Failed to send ${method} to OfficeKit Node bridge: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            ),
          )
        }
      }
    })
  }

  private async call<T>(
    method: string,
    params: Record<string, unknown>,
    operation: PendingCall['operation'],
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new OfficeKitError('cancelled', 'Operation aborted.')
    }
    const child = await this.ensureWorker()
    return this.sendRpc<T>(child, method, params, signal, this.options.timeoutMs, operation)
  }

  async discoverRuntime(): Promise<OfficeKitRuntimeInfo> {
    try {
      return await this.call<OfficeKitRuntimeInfo>('discoverRuntime', {}, 'discover')
    } catch (error) {
      return {
        available: false,
        backend: null,
        transport: this.transport,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async renderPdf(
    request: AdapterRenderPdfRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRenderPdfResult> {
    return this.call<AdapterRenderPdfResult>(
      'renderPdf',
      { inputPath: request.inputPath, outputPath: request.outputPath },
      'renderPdf',
      signal,
    )
  }

  async renderImages(
    request: AdapterRenderImagesRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRenderImagesResult> {
    return this.call<AdapterRenderImagesResult>(
      'renderImages',
      {
        inputPath: request.inputPath,
        outputDir: request.outputDir,
        ...(request.pages !== undefined ? { pages: request.pages } : {}),
        ...(request.sheet !== undefined ? { sheet: request.sheet } : {}),
        ...(request.range !== undefined ? { range: request.range } : {}),
        ...(request.dpi !== undefined ? { dpi: request.dpi } : {}),
        ...(request.maxPages !== undefined ? { maxPages: request.maxPages } : {}),
      },
      'renderImages',
      signal,
    )
  }

  async convert(
    request: AdapterConvertRequest,
    signal?: AbortSignal,
  ): Promise<AdapterConvertResult> {
    return this.call<AdapterConvertResult>(
      'convert',
      {
        inputPath: request.inputPath,
        outputPath: request.outputPath,
        ...(request.sheet !== undefined ? { sheet: request.sheet } : {}),
      },
      'convert',
      signal,
    )
  }

  async recalculate(
    request: AdapterRecalculateRequest,
    signal?: AbortSignal,
  ): Promise<AdapterRecalculateResult> {
    return this.call<AdapterRecalculateResult>(
      'recalculate',
      { inputPath: request.inputPath, outputPath: request.outputPath },
      'recalculate',
      signal,
    )
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    const child = this.child
    if (!child) return

    const exitPromise = new Promise<void>(resolveExit => {
      if (child.exitCode !== null || child.killed) {
        resolveExit()
        return
      }
      child.once('exit', () => resolveExit())
    })

    // Try graceful RPC shutdown first
    if (child.exitCode === null && !child.killed && child.stdin.writable) {
      try {
        await Promise.race([
          this.sendRpc(child, 'dispose', {}, undefined, 3_000, 'discover').catch(() => undefined),
          new Promise<void>(r => setTimeout(r, 3_500)),
        ])
      } catch {
        // ignore
      }
    }

    // Force-kill if still alive after graceful grace period
    if (child.exitCode === null && !child.killed) {
      this.killWorkerNow(child)
    }

    await Promise.race([exitPromise, new Promise<void>(r => setTimeout(r, 2_000))])

    this.rl?.close()
    this.rl = null
    this.child = null
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.cleanupAbort?.()
      entry.reject(new OfficeKitError('cancelled', 'NodeBridgeLibreOfficeAdapter disposed.'))
    }
  }
}
