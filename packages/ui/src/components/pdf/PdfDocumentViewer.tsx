/**
 * PdfDocumentViewer - Offline, double-buffered, React StrictMode-safe PDF viewer.
 *
 * Modeled after DeepSeek Harness `ui-sidebar-documentpreview/.../pdf/pdf.tsx`:
 * - Dedicated offline module Worker + local CMap / standard fonts / WASM (`openPdf`)
 * - Double-buffered offscreen canvas + serialized per-page `pendingRender` queue
 *   (completely immune to React StrictMode double-mount and resize/zoom races)
 * - `IntersectionObserver` (`rootMargin: '100% 0px'`) lazy page rendering with quiet
 *   aspect-ratio-matched skeleton placeholders
 * - Automatic Fit-to-Width via `ResizeObserver` + continuous zoom (`50%–300%`) + Ctrl/Cmd+Wheel
 * - Selectable text layer aligned 1:1 to rendered canvas
 * - Actionable error fallback UI (Retry + Open in Default App) — never fails silently
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ExternalLink, FileWarning, FileX2, Loader2, Lock, RotateCw, ShieldAlert } from 'lucide-react'
import { cn } from '../../lib/utils'
import { renderPdfPage, type PdfDocument, type PdfPageSize } from './document'
import { openPdf, PdfWorkerFailure } from './runtime'
import { createPdfTextRenderer } from './text'
import { usePlatform } from '../../context/PlatformContext'
import { pdfDestinationPage, readPdfLinks, type PdfLink } from './links'
import { describePreviewError, type PreviewErrorCategory } from './preview-error'
import './PdfDocumentViewer.css'

export const PDF_MIN_ZOOM = 0.5
export const PDF_MAX_ZOOM = 3.0
export const PDF_ZOOM_STEP = 0.25

const HORIZONTAL_INSET_PX = 24
const MIN_FIT_WIDTH_PX = 240
const MAX_FIT_WIDTH_PX = 1280
const RASTER_SETTLE_DELAY_MS = 80

type DocumentLoadState =
  | { readonly kind: 'loaded'; readonly data: Uint8Array; readonly document: PdfDocument }
  | { readonly kind: 'failed'; readonly data: Uint8Array; readonly error: unknown }

export interface PdfDocumentViewerProps {
  /** Complete PDF bytes (retained by caller; runtime clones before transfer). */
  pdfData: Uint8Array | null
  /** Zoom multiplier relative to Fit-to-Width (`1.0` = Fit Width, range `0.5`–`3.0`). */
  zoomScale: number
  /** Callback when Ctrl/Cmd+Wheel changes zoom inside the viewport. */
  onZoomChange?: (nextZoom: number) => void
  /** Reports loaded page count (`0` while loading or cleared). */
  onPageCountChange?: (numPages: number) => void
  /** Reports currently visible 1-based page number. */
  onCurrentPageChange?: (page: number) => void
  /** External busy state (e.g. LibreOfficeKit conversion or file read in progress). */
  isLoading?: boolean
  /** Custom loading message (e.g. "正在生成排版预览…"). */
  loadingLabel?: string
  /** External error message (e.g. conversion failure). */
  error?: string | null
  /** Document format label (e.g. 'DOCX', 'XLSX', 'PPTX', 'PDF') for accurate error messaging. */
  formatLabel?: string
  /** Optional source file path (shown cleanly for missing or restricted path errors). */
  filePath?: string
  /** Retry handler for external errors or document load failure. */
  onRetry?: () => void
  /** Open the source file in the OS default application. */
  onOpenExternal?: () => void
  theme?: 'light' | 'dark'
  className?: string
}

function formatPdfFailure(error: unknown, isZh: boolean): string {
  if (error instanceof PdfWorkerFailure) {
    return isZh
      ? `PDF 渲染进程异常中止：${error.message}`
      : `PDF worker failed: ${error.message}`
  }
  if (error instanceof Error && error.name === 'PasswordException') {
    return isZh ? '此 PDF 受密码保护，暂不支持内嵌预览。' : 'This PDF is password-protected.'
  }
  const detail = error instanceof Error ? error.message : String(error)
  return detail || (isZh ? 'PDF 渲染失败' : 'Failed to render PDF')
}

function renderErrorCategoryIcon(category: PreviewErrorCategory) {
  const iconClass = 'h-5 w-5'
  switch (category) {
    case 'not_found':
      return <FileX2 className={iconClass} aria-hidden="true" />
    case 'access_denied':
      return <ShieldAlert className={iconClass} aria-hidden="true" />
    case 'password_protected':
      return <Lock className={iconClass} aria-hidden="true" />
    case 'unsupported_format':
    case 'office_conversion':
      return <FileWarning className={iconClass} aria-hidden="true" />
    case 'engine_unavailable':
    case 'pdf_render':
    default:
      return <AlertTriangle className={iconClass} aria-hidden="true" />
  }
}

export function PdfDocumentViewer({
  pdfData,
  zoomScale,
  onZoomChange,
  onPageCountChange,
  onCurrentPageChange,
  isLoading = false,
  loadingLabel,
  error: externalError,
  formatLabel,
  filePath,
  onRetry,
  onOpenExternal,
  theme = 'light',
  className,
}: PdfDocumentViewerProps) {
  const { t, i18n } = useTranslation()
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')

  const scrollportRef = useRef<HTMLDivElement>(null)
  const [viewportWidth, setViewportWidth] = useState<number>(640)
  const [settledFitWidth, setSettledFitWidth] = useState<number>(616)
  const [loadState, setLoadState] = useState<DocumentLoadState | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [firstPageSize, setFirstPageSize] = useState<PdfPageSize | null>(null)

  const fitWidth = Math.max(
    MIN_FIT_WIDTH_PX,
    Math.min(viewportWidth - HORIZONTAL_INSET_PX, MAX_FIT_WIDTH_PX),
  )

  // Track scrollport width continuously for instant CSS Fit-Width scaling.
  useEffect(() => {
    const node = scrollportRef.current
    if (!node) return

    const measure = () => {
      const next = node.clientWidth
      if (Number.isFinite(next) && next > 0) {
        setViewportWidth(next)
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Debounce raster target width slightly so dragging the drawer sash never causes
  // constant PDF.js re-rasterization churn while CSS scales the existing bitmap smoothly.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettledFitWidth(fitWidth)
    }, RASTER_SETTLE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [fitWidth])

  // Ctrl / Cmd + Wheel zoom support inside the PDF scrollport.
  useEffect(() => {
    const node = scrollportRef.current
    if (!node || !onZoomChange) return

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const direction = event.deltaY < 0 ? 1 : -1
      const next = Math.max(
        PDF_MIN_ZOOM,
        Math.min(PDF_MAX_ZOOM, Math.round((zoomScale + direction * 0.1) * 100) / 100),
      )
      if (next !== zoomScale) {
        onZoomChange(next)
      }
    }

    node.addEventListener('wheel', handleWheel, { passive: false })
    return () => node.removeEventListener('wheel', handleWheel)
  }, [zoomScale, onZoomChange])

  // Open the PDF document in an isolated offline Worker with strict AbortSignal cleanup.
  useEffect(() => {
    if (!pdfData || pdfData.byteLength === 0) {
      setLoadState(null)
      setFirstPageSize(null)
      onPageCountChange?.(0)
      return
    }

    const lifetime = new AbortController()
    setLoadState(null)
    setFirstPageSize(null)
    onPageCountChange?.(0)

    const session = openPdf(pdfData, lifetime.signal, (workerErr) => {
      if (!lifetime.signal.aborted) {
        setLoadState({ kind: 'failed', data: pdfData, error: workerErr })
      }
    })

    void session.document.then(
      (doc) => {
        if (lifetime.signal.aborted) return
        setLoadState({ kind: 'loaded', data: pdfData, document: doc })
        onPageCountChange?.(doc.numPages)
      },
      (err: unknown) => {
        if (lifetime.signal.aborted) return
        setLoadState({ kind: 'failed', data: pdfData, error: err })
      },
    )

    return () => {
      lifetime.abort()
      void session.dispose()
    }
  }, [pdfData, attempt, onPageCountChange])

  const handleInternalRetry = useCallback(() => {
    if (externalError && onRetry) {
      onRetry()
      return
    }
    setAttempt((n) => n + 1)
  }, [externalError, onRetry])

  const canvasBgClass = theme === 'dark' ? 'bg-[#141416]' : 'bg-[#F0F1F4]'
  const openExternalLabel = t('chat.artifactDefaultApp', {
    defaultValue: isZh ? '使用默认应用打开' : 'Open in default app',
  })
  const reloadLabel = t('common.reload', { defaultValue: isZh ? '重试' : 'Retry' })

  const activeLoad = loadState && loadState.data === pdfData ? loadState : null
  const rawDocumentError =
    externalError || (activeLoad?.kind === 'failed' ? formatPdfFailure(activeLoad.error, isZh) : null)
  const describedError = rawDocumentError
    ? describePreviewError(rawDocumentError, { formatLabel, filePath, isZh })
    : null
  const isWaitingForDocument = Boolean(
    !rawDocumentError && (isLoading || (pdfData && pdfData.byteLength > 0 && !activeLoad)),
  )

  const displayPageWidth = Math.round(fitWidth * zoomScale)
  const rasterPageWidth = Math.round(settledFitWidth * zoomScale)

  return (
    <div
      ref={scrollportRef}
      data-testid="pdf-preview-canvas"
      data-pdf-theme={theme}
      className={cn('selection-pdf-scrollport select-text', canvasBgClass, className)}
    >
      <div className="selection-pdf-body" data-pdf-preview="">
        {isWaitingForDocument && (
          <div
            data-testid="pdf-preview-loading"
            className="my-auto flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground"
          >
            <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            <div className="text-sm">
              {loadingLabel || t('preview.loadingPdf', { defaultValue: isZh ? '正在加载文档预览…' : 'Loading PDF…' })}
            </div>
          </div>
        )}

        {describedError && !isLoading && (
          <div
            data-testid="pdf-preview-error"
            data-error-category={describedError.category}
            className="my-auto flex w-full max-w-sm flex-col items-center gap-3 rounded-xl border border-foreground/10 bg-background p-6 text-center shadow-minimal"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
              {renderErrorCategoryIcon(describedError.category)}
            </div>
            <div className="space-y-1.5">
              <div className="text-sm font-semibold text-foreground">
                {describedError.title}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground break-words">
                {describedError.description}
              </p>
            </div>
            {describedError.detail && (
              <div className="w-full rounded-[6px] bg-foreground/[0.03] px-3 py-2 text-left font-mono text-[11px] leading-relaxed text-muted-foreground/85 break-all">
                {describedError.detail}
              </div>
            )}
            <div className="mt-1 flex items-center gap-2">
              {onOpenExternal && (
                <button
                  type="button"
                  data-testid="pdf-error-open-external"
                  onClick={onOpenExternal}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  {openExternalLabel}
                </button>
              )}
              <button
                type="button"
                data-testid="pdf-error-retry"
                onClick={handleInternalRetry}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-foreground/15 bg-background px-3 text-xs font-medium text-foreground hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                {reloadLabel}
              </button>
            </div>
          </div>
        )}

        {activeLoad?.kind === 'loaded' && !rawDocumentError && (
          <>
            {Array.from({ length: activeLoad.document.numPages }, (_, index) => (
              <PdfPageView
                key={`${attempt}-${index + 1}`}
                document={activeLoad.document}
                pageNumber={index + 1}
                initiallyRequested={index < 2}
                scrollRoot={scrollportRef.current}
                displayWidth={displayPageWidth}
                rasterWidth={rasterPageWidth}
                fallbackAspectRatio={
                  firstPageSize ? firstPageSize.width / firstPageSize.height : 16 / 9
                }
                onFirstPageSize={index === 0 ? setFirstPageSize : undefined}
                onVisible={onCurrentPageChange}
                isZh={isZh}
              />
            ))}
          </>
        )}
      </div>
    </div>
  )
}

interface PdfPageViewProps {
  readonly document: PdfDocument
  readonly pageNumber: number
  readonly initiallyRequested: boolean
  readonly scrollRoot: HTMLDivElement | null
  readonly displayWidth: number
  readonly rasterWidth: number
  readonly fallbackAspectRatio: number
  readonly onFirstPageSize?: (size: PdfPageSize) => void
  readonly onVisible?: (page: number) => void
  readonly isZh: boolean
}

function PdfPageView({
  document,
  pageNumber,
  initiallyRequested,
  scrollRoot,
  displayWidth,
  rasterWidth,
  fallbackAspectRatio,
  onFirstPageSize,
  onVisible,
  isZh,
}: PdfPageViewProps) {
  const { onOpenUrl } = usePlatform()
  const [links, setLinks] = useState<PdfLink[]>([])
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textHostRef = useRef<HTMLDivElement>(null)

  const [requested, setRequested] = useState(initiallyRequested)
  const [visible, setVisible] = useState(initiallyRequested)
  const [status, setStatus] = useState<'loading' | 'ready'>('loading')
  const [intrinsicSize, setIntrinsicSize] = useState<PdfPageSize | null>(null)
  const [pageError, setPageError] = useState<unknown>(null)
  const [pageAttempt, setPageAttempt] = useState(0)

  const renderedRasterWidthRef = useRef<number | null>(null)
  const pendingRenderRef = useRef<Promise<void>>(Promise.resolve())
  const textTaskRef = useRef<{ readonly promise: Promise<void>; cancel(): void } | undefined>(
    undefined,
  )

  // Lazy visibility tracking via IntersectionObserver with 1-viewport preload margin.
  useEffect(() => {
    const node = hostRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setRequested(true)
      setVisible(true)
      return
    }

    let disposed = false
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed) return
        const intersects = entries.some((entry) => entry.isIntersecting)
        setVisible(intersects)
        if (!intersects) return
        setRequested(true)
        onVisible?.(pageNumber)
      },
      { root: scrollRoot, rootMargin: '100% 0px' },
    )
    observer.observe(node)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [pageNumber, scrollRoot, onVisible])

  // Cancel any mounted text layer on unmount.
  useEffect(() => {
    return () => {
      textTaskRef.current?.cancel()
      textTaskRef.current = undefined
    }
  }, [])

  // Double-buffered, strictly serialized offscreen canvas render.
  useEffect(() => {
    if (!requested) return
    if (
      renderedRasterWidthRef.current !== null &&
      (!visible || Math.abs(renderedRasterWidthRef.current - rasterWidth) < 8)
    ) {
      return
    }

    const canvas = canvasRef.current
    if (!canvas) return

    setPageError(null)
    const lifetime = new AbortController()
    const renderSignal = lifetime.signal
    let newText: { readonly promise: Promise<void>; cancel(): void } | undefined

    pendingRenderRef.current = pendingRenderRef.current
      .then(async () => {
        renderSignal.throwIfAborted()
        const buffer = canvas.ownerDocument.createElement('canvas')
        try {
          const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1

          const size = await renderPdfPage(
            document,
            pageNumber,
            buffer,
            renderSignal,
            ({ width }) => Math.max(0.5, dpr * (rasterWidth / Math.max(1, width))),
            textTaskRef.current === undefined && textHostRef.current
              ? (pdfPage, viewport) => {
                  const host = textHostRef.current
                  if (!host) return { promise: Promise.resolve(), cancel: () => {} }
                  newText = createPdfTextRenderer(host)(pdfPage, viewport)
                  const text = newText
                  return {
                    cancel: () => text.cancel(),
                    promise: Promise.all([text.promise, readPdfLinks(pdfPage, viewport).then((items) => {
                      if (!renderSignal.aborted) setLinks(items)
                    }).catch(() => {})]).then(() => undefined),
                  }
                }
              : undefined,
          )

          renderSignal.throwIfAborted()
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('PDF canvas has no 2D context')

          canvas.width = buffer.width
          canvas.height = buffer.height
          ctx.drawImage(buffer, 0, 0)

          if (newText) {
            textTaskRef.current = newText
            newText = undefined
          }
          renderedRasterWidthRef.current = rasterWidth
          setIntrinsicSize((prev) =>
            prev && prev.width === size.width && prev.height === size.height ? prev : size,
          )
          onFirstPageSize?.(size)
          setStatus('ready')
        } finally {
          buffer.width = 0
          buffer.height = 0
          newText?.cancel()
        }
      })
      .catch((error: unknown) => {
        if (!renderSignal.aborted) {
          setPageError(error)
        }
      })

    return () => {
      lifetime.abort()
      newText?.cancel()
    }
  }, [document, pageNumber, requested, visible, rasterWidth, pageAttempt, onFirstPageSize])

  const aspectRatio = intrinsicSize
    ? intrinsicSize.width / intrinsicSize.height
    : fallbackAspectRatio
  const displayHeight = Math.max(1, Math.round(displayWidth / aspectRatio))
  const textScale = intrinsicSize && intrinsicSize.width > 0 ? displayWidth / intrinsicSize.width : 1

  return (
    <div
      ref={hostRef}
      className="selection-pdf-page-slot"
      style={{ minWidth: displayWidth }}
      data-pdf-page={pageNumber}
      data-testid={`pdf-page-${pageNumber}`}
    >
      {pageError == null && status !== 'ready' && (
        <div
          className="selection-pdf-placeholder"
          style={{ width: displayWidth, height: displayHeight }}
          role={requested ? 'status' : undefined}
          aria-label={requested ? (isZh ? `正在渲染第 ${pageNumber} 页` : `Rendering page ${pageNumber}`) : undefined}
        />
      )}

      {pageError != null && (
        <div
          role="alert"
          className="flex flex-col items-center justify-center gap-2 rounded-lg border border-foreground/10 bg-background px-4 py-6 text-center shadow-minimal"
          style={{ width: displayWidth, minHeight: Math.min(displayHeight, 200) }}
        >
          <span className="text-xs text-muted-foreground">
            {formatPdfFailure(pageError, isZh)}
          </span>
          <button
            type="button"
            onClick={() => {
              renderedRasterWidthRef.current = null
              setPageAttempt((n) => n + 1)
            }}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-foreground/15 bg-background px-2.5 text-xs font-medium text-foreground hover:bg-foreground/5"
          >
            <RotateCw className="h-3 w-3" aria-hidden="true" />
            {isZh ? '重试本页' : 'Retry page'}
          </button>
        </div>
      )}

      <div
        className="selection-pdf-surface"
        style={{ width: displayWidth, height: displayHeight }}
        hidden={status !== 'ready' || pageError != null}
      >
        <canvas
          ref={canvasRef}
          className="selection-pdf-canvas"
          style={{ width: displayWidth, height: displayHeight }}
          role="img"
          aria-label={isZh ? `第 ${pageNumber} 页` : `Page ${pageNumber}`}
        />
        <div
          ref={textHostRef}
          className="selection-pdf-text-host"
          data-pdf-text=""
          style={
            intrinsicSize
              ? {
                  width: intrinsicSize.width,
                  height: intrinsicSize.height,
                  transform: `scale(${textScale})`,
                }
              : undefined
          }
        />
        {links.map((link, index) => (
          <a
            key={index}
            className="selection-pdf-link"
            aria-label={link.label || (isZh ? '跳到文档目标页' : 'Go to linked page')}
            href={link.url || '#'}
            target={link.url ? '_blank' : undefined}
            rel={link.url ? 'noopener noreferrer' : undefined}
            style={{
              left: `${link.left * 100}%`, top: `${link.top * 100}%`,
              width: `${link.width * 100}%`, height: `${link.height * 100}%`,
            }}
            onClick={(event) => {
              if (link.url) {
                if (onOpenUrl) {
                  event.preventDefault()
                  onOpenUrl(link.url)
                }
              } else if (link.destination) {
                event.preventDefault()
                const host = hostRef.current
                void pdfDestinationPage(document, link.destination).then((page) => {
                  if (page && host?.isConnected) host.parentElement?.querySelector(`[data-pdf-page="${page}"]`)?.scrollIntoView({ block: 'start' })
                }).catch(() => {})
              }
            }}
          />
        ))}
      </div>
    </div>
  )
}
