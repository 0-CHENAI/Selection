/**
 * Dedicated offline PDF.js Worker runtime & document loader.
 *
 * Modeled after DeepSeek Harness `ui-sidebar-documentpreview/.../pdf/runtime.ts`:
 * - Clones PDF bytes (`data.slice()`) before handing to PDF.js so React StrictMode
 *   double-mounts and reloads can never observe a detached ArrayBuffer.
 * - Boots an explicitly owned `blob:` module Worker from same-version local
 *   `pdf.worker.min.mjs`, compatible with both `http://localhost` Vite dev and
 *   `file://` packaged Electron builds (`worker-src 'self' blob:`).
 * - Supplies local offline `cMapUrl`, `cMapPacked: true`, `standardFontDataUrl`,
 *   `wasmUrl`, and `iccUrl` with `useWorkerFetch: false` so CJK fonts and embedded
 *   images render reliably without network access.
 * - Cleanly destroys loading task, PDFWorker bridge, native Worker, and Blob URL.
 */

import type { PDFDocumentLoadingTask, PDFWorker as PdfJsWorker } from 'pdfjs-dist'
import { loadPdfWorkerSource, resolvePdfjsAssetUrls } from './assets'
import type { PdfSession } from './document'

const WORKER_READY_TYPE = 'selection-pdf-worker-ready'

export class PdfWorkerFailure extends Error {
  readonly event?: Event

  constructor(messageOrEvent: string | Event) {
    const message =
      typeof messageOrEvent === 'string'
        ? messageOrEvent
        : messageOrEvent instanceof ErrorEvent && messageOrEvent.message
          ? messageOrEvent.message
          : 'PDF worker terminated unexpectedly'
    super(message)
    this.name = 'PdfWorkerFailure'
    if (typeof messageOrEvent !== 'string') {
      this.event = messageOrEvent
    }
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function combineAbortSignals(signals: readonly AbortSignal[]): { signal: AbortSignal; cleanup: () => void } {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([...signals]), cleanup: () => {} }
  }
  const controller = new AbortController()
  const onAbort = (event: Event) => {
    const target = event.target as AbortSignal | null
    controller.abort(target?.reason)
  }
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    s.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const s of signals) {
        s.removeEventListener('abort', onAbort)
      }
    },
  }
}

/**
 * Open complete PDF bytes with a dedicated offline module Worker and explicit
 * local CMap / standard font / WASM asset URLs.
 */
export function openPdf(
  data: Uint8Array,
  signal: AbortSignal,
  reportFailure: (error: PdfWorkerFailure) => void,
): PdfSession {
  const lifetime = new AbortController()
  const combined = combineAbortSignals([signal, lifetime.signal])
  const stopped = combined.signal

  const failed = createDeferred<never>()
  const broken = createDeferred<undefined>()

  let blobUrl: string | undefined
  let worker: Worker | undefined
  let bridge: PdfJsWorker | undefined
  let loading: PDFDocumentLoadingTask | undefined
  let closing: Promise<void> | undefined
  let removeReady: (() => void) | undefined

  const workerFailed = (event: Event): void => {
    const error = new PdfWorkerFailure(event)
    failed.reject(error)
    broken.resolve(undefined)
    try {
      if (!stopped.aborted) reportFailure(error)
    } catch (failure) {
      console.error('[pdf] failure callback threw', failure)
    } finally {
      void dispose()
    }
  }

  const onAborted = (): void => {
    failed.reject(stopped.reason ?? new DOMException('Aborted', 'AbortError'))
    void dispose()
  }
  stopped.addEventListener('abort', onAborted, { once: true })

  const dispose = (): Promise<void> => {
    if (closing !== undefined) return closing
    closing = Promise.resolve()
      .then(async () => {
        try {
          if (loading !== undefined) {
            await Promise.race([loading.destroy(), broken.promise])
          }
        } finally {
          removeReady?.()
          stopped.removeEventListener('abort', onAborted)
          combined.cleanup()
          bridge?.destroy()
          worker?.removeEventListener('error', workerFailed)
          worker?.removeEventListener('messageerror', workerFailed)
          worker?.terminate()
          if (blobUrl !== undefined) {
            URL.revokeObjectURL(blobUrl)
          }
        }
      })
      .catch((error: unknown) => {
        console.error('[pdf] cleanup failed', error)
      })
    lifetime.abort()
    return closing
  }

  const initialize = async () => {
    stopped.throwIfAborted()
    const pdfjs = await import('pdfjs-dist')
    stopped.throwIfAborted()
    const assets = resolvePdfjsAssetUrls()
    // Always copy bytes so pdf.js transferring the underlying ArrayBuffer to the
    // Worker can never detach the caller's retained Uint8Array (e.g. StrictMode).
    const bytes = data.slice()

    let workerBridge: PdfJsWorker | undefined
    if (typeof Worker !== 'undefined' && typeof pdfjs.PDFWorker?.create === 'function') {
      const workerSource = await loadPdfWorkerSource(assets)
      stopped.throwIfAborted()

      blobUrl = URL.createObjectURL(
        new Blob(
          [workerSource, `\nself.postMessage({type:${JSON.stringify(WORKER_READY_TYPE)}});\n`],
          { type: 'text/javascript' },
        ),
      )
      worker = new Worker(blobUrl, { type: 'module', name: 'selection-pdf' })
      worker.addEventListener('error', workerFailed)
      worker.addEventListener('messageerror', workerFailed)

      const started = createDeferred<undefined>()
      const ready = (event: MessageEvent<unknown>): void => {
        if (
          typeof event.data === 'object' &&
          event.data !== null &&
          'type' in event.data &&
          (event.data as { type?: unknown }).type === WORKER_READY_TYPE
        ) {
          started.resolve(undefined)
        }
      }
      worker.addEventListener('message', ready)
      const activeWorker = worker
      removeReady = () => activeWorker.removeEventListener('message', ready)

      await Promise.race([started.promise, failed.promise])
      removeReady()
      removeReady = undefined
      stopped.throwIfAborted()

      bridge = pdfjs.PDFWorker.create({ port: activeWorker })
      workerBridge = bridge
    }

    loading = pdfjs.getDocument({
      data: bytes,
      ...(workerBridge ? { worker: workerBridge } : {}),
      cMapUrl: assets.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: assets.standardFontDataUrl,
      wasmUrl: assets.wasmUrl,
      iccUrl: assets.iccUrl,
      useWorkerFetch: false,
      useSystemFonts: true,
      enableXfa: false,
      isEvalSupported: false,
    })

    return loading.promise
  }

  const document = Promise.race([initialize(), failed.promise]).catch(async (error: unknown) => {
    await dispose()
    throw error
  })

  return { document, dispose }
}
