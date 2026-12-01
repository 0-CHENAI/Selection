/**
 * PDFPreviewOverlay - In-app PDF & read-only Office document preview using Mozilla's pdf.js via react-pdf.
 *
 * Supports both native `.pdf` files (loaded as Uint8Array) and Office documents
 * (`.pptx/.ppt/.docx/.doc/.xlsx/.xls`) converted to PDF via LibreOfficeKit (`artifacts:officePreview`).
 *
 * Visual & UX details aligned with DeepSeek Harness:
 * - Cool light-gray canvas in light mode (`#F0F1F4`) and matte black canvas in dark mode (`#141416`)
 * - 12px inter-page gap with top breathing room, crisp page framing, and native `renderTextLayer={true}`
 * - Fit-to-width auto-sizing via ResizeObserver + continuous zoom controls (50%–250%)
 * - Compact `FontNotice` triangle warning icon button before Reload (opens non-modal popover;
 *   Escape closes only the popover and returns focus without jumping scroll position)
 * - Always-available Reload and Open in Default App toolbar actions + error fallback CTA
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Document, Page, pdfjs } from 'react-pdf'
import {
  AlertTriangle,
  ExternalLink,
  FileText,
  Loader2,
  Minus,
  Plus,
  RotateCw,
  X,
} from 'lucide-react'
import { PreviewOverlay, type BadgeVariant } from './PreviewOverlay'
import { CopyButton } from './CopyButton'
import { ItemNavigator } from './ItemNavigator'
import { usePlatform } from '../../context/PlatformContext'
import { cn } from '../../lib/utils'
import 'react-pdf/dist/Page/AnnotationLayer.css'
import 'react-pdf/dist/Page/TextLayer.css'

// Configure pdf.js worker using Vite's ?url import for cross-platform dev/prod compatibility
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjs.GlobalWorkerOptions.workerSrc = pdfjsWorker

const MIN_ZOOM = 0.5
const MAX_ZOOM = 2.5
const ZOOM_STEP = 0.25
const DEFAULT_FIT_WIDTH = 820
const MAX_FIT_WIDTH = 1120
const MIN_FIT_WIDTH = 320

interface PreviewItem {
  src: string
  label?: string
}

export interface FontNoticeProps {
  /** Missing font family names reported by LibreOfficeKit */
  missingFonts?: readonly string[]
  className?: string
}

/** Normalize and deduplicate missing font family names. */
export function normalizeMissingFonts(missingFonts?: readonly string[]): string[] {
  if (!missingFonts || missingFonts.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of missingFonts) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * Compact toolbar warning icon button + non-modal floating popover for missing fonts.
 * Placed directly before the Reload button. Pressing Escape closes only the popover
 * and restores focus to the trigger button with `preventScroll: true`.
 */
export function FontNotice({ missingFonts, className }: FontNoticeProps) {
  const { t, i18n } = useTranslation()
  const fonts = useMemo(() => normalizeMissingFonts(missingFonts), [missingFonts])
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')
  const count = fonts.length

  const tooltipLabel = t('preview.missingFontsCount', {
    count,
    defaultValue: isZh ? `缺失 ${count} 种字体` : `${count} missing ${count === 1 ? 'font' : 'fonts'}`,
  })
  const popoverTitle = t('preview.missingFontsTitle', {
    defaultValue: isZh ? '部分字体未在本机安装' : 'Substituted fonts in preview',
  })
  const popoverHint = t('preview.missingFontsHint', {
    defaultValue: isZh
      ? '以下字体已由系统相近字体替代，版式可能略有差异。如需原始排版请使用本机应用打开。'
      : 'These fonts were substituted during PDF conversion. Open in the native app for exact typography.',
  })

  // Close when the font list becomes empty
  useEffect(() => {
    if (count === 0 && open) setOpen(false)
  }, [count, open])

  // Non-modal dismiss: Escape (capture phase so parent dialog stays open) + outside click
  useEffect(() => {
    if (!open) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation?.()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Node && containerRef.current?.contains(target)) return
      setOpen(false)
    }

    window.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('mousedown', handlePointerDown)
    }
  }, [open])

  if (count === 0) return null

  return (
    <div ref={containerRef} className={cn('relative inline-flex items-center', className)}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="pdf-font-notice-trigger"
        title={tooltipLabel}
        aria-label={tooltipLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(prev => !prev)}
        className={cn(
          'inline-flex h-7 w-7 items-center justify-center rounded-[6px] transition-colors',
          'bg-background shadow-minimal text-amber-600 dark:text-amber-400',
          'hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
          open && 'bg-amber-500/15',
        )}
      >
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {open && (
        <div
          role="region"
          data-testid="pdf-font-notice-popover"
          aria-label={popoverTitle}
          className={cn(
            'absolute right-0 top-full mt-2 z-30 w-72 rounded-[10px] border border-foreground/10',
            'bg-background/95 backdrop-blur-md p-3 shadow-modal-small text-left text-foreground',
          )}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{popoverTitle}</span>
            </div>
            <button
              type="button"
              aria-label={t('common.close', { defaultValue: isZh ? '关闭' : 'Close' })}
              onClick={() => {
                setOpen(false)
                triggerRef.current?.focus({ preventScroll: true })
              }}
              className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {popoverHint}
          </p>
          <ul
            data-testid="pdf-font-notice-list"
            className="mt-2 max-h-40 overflow-y-auto space-y-1 pr-1"
          >
            {fonts.map((font) => (
              <li
                key={font}
                className="truncate rounded bg-foreground/[0.04] px-2 py-1 font-mono text-[11px] text-foreground/90"
                title={font}
              >
                {font}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function resolveBadgeVariant(sourceFormatLabel?: string): BadgeVariant {
  const upper = sourceFormatLabel?.toUpperCase()
  if (upper === 'DOCX' || upper === 'DOC') return 'blue'
  if (upper === 'XLSX' || upper === 'XLS') return 'green'
  return 'orange'
}

export interface PDFPreviewOverlayProps {
  isOpen: boolean
  onClose: () => void
  /** Absolute file path for the PDF or Office file (single item / backward compat) */
  filePath: string
  /** Multiple items for arrow navigation */
  items?: PreviewItem[]
  /** Initial active item index (defaults to 0) */
  initialIndex?: number
  /** Async loader that returns PDF data as Uint8Array */
  loadPdfData?: (path: string) => Promise<Uint8Array>
  /** Externally-supplied PDF bytes (e.g. from LibreOfficeKit conversion) */
  pdfData?: Uint8Array | null
  /** Missing fonts reported during Office -> PDF conversion */
  missingFonts?: string[]
  /** Open the original document in the system default app */
  onOpenExternal?: () => void
  /** Reload / re-convert the document */
  onReload?: () => void
  /** Optional format badge label (e.g. 'PPTX', 'DOCX', 'XLSX'); defaults to 'PDF' */
  sourceFormatLabel?: string
  /** Whether an Office document is currently being converted to PDF */
  isConverting?: boolean
  /** Error message when Office conversion failed */
  convertError?: string
  theme?: 'light' | 'dark'
}

export function PDFPreviewOverlay({
  isOpen,
  onClose,
  filePath,
  items,
  initialIndex = 0,
  loadPdfData,
  pdfData: controlledPdfData,
  missingFonts,
  onOpenExternal,
  onReload,
  sourceFormatLabel,
  isConverting = false,
  convertError,
  theme = 'light',
}: PDFPreviewOverlayProps) {
  const { t, i18n } = useTranslation()
  const platform = usePlatform()
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')

  // Normalize: items array or single filePath
  const resolvedItems = useMemo<PreviewItem[]>(() => {
    if (items && items.length > 0) return items
    return [{ src: filePath }]
  }, [items, filePath])

  const [activeIdx, setActiveIdx] = useState(initialIndex)
  const [internalPdfData, setInternalPdfData] = useState<Uint8Array | null>(null)
  const [numPages, setNumPages] = useState<number>(0)
  const [error, setError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  // Fit-to-width + continuous zoom state
  const canvasRef = useRef<HTMLDivElement>(null)
  const [containerWidth, setContainerWidth] = useState<number>(DEFAULT_FIT_WIDTH)
  const [zoomScale, setZoomScale] = useState<number>(1)

  const activeItem = resolvedItems[activeIdx]
  const activePath = activeItem?.src || filePath
  const isControlledData = controlledPdfData !== undefined
  const activePdfData = isControlledData ? controlledPdfData : internalPdfData

  // Reset index and zoom when overlay opens
  useEffect(() => {
    if (isOpen) {
      setActiveIdx(initialIndex)
      setZoomScale(1)
    }
  }, [isOpen, initialIndex])

  // Track canvas container width for fit-to-width page sizing
  useEffect(() => {
    if (!isOpen) return
    const node = canvasRef.current
    if (!node || typeof ResizeObserver === 'undefined') return

    const updateWidth = () => {
      const next = Math.max(MIN_FIT_WIDTH, Math.min(node.clientWidth - 48, MAX_FIT_WIDTH))
      if (Number.isFinite(next) && next > 0) setContainerWidth(next)
    }
    updateWidth()
    const observer = new ResizeObserver(updateWidth)
    observer.observe(node)
    return () => observer.disconnect()
  }, [isOpen])

  // Load PDF data via loadPdfData when not controlled externally
  useEffect(() => {
    if (!isOpen || !activePath || isControlledData || !loadPdfData) return

    let cancelled = false
    setIsLoading(true)
    setError(null)
    setInternalPdfData(null)
    setNumPages(0)

    loadPdfData(activePath)
      .then((data) => {
        if (!cancelled) {
          setInternalPdfData(data)
          setIsLoading(false)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load PDF')
          setIsLoading(false)
        }
      })

    return () => { cancelled = true }
  }, [isOpen, activePath, isControlledData, loadPdfData, reloadToken])

  // Reset render error & page count when controlled PDF bytes change
  useEffect(() => {
    if (!isControlledData) return
    setError(null)
    if (!controlledPdfData) setNumPages(0)
  }, [isControlledData, controlledPdfData])

  const onDocumentLoadSuccess = useCallback(({ numPages: loadedPages }: { numPages: number }) => {
    setNumPages(loadedPages)
  }, [])

  const onDocumentLoadError = useCallback((loadErr: Error) => {
    setError(`Failed to load PDF: ${loadErr.message}`)
  }, [])

  const handleReload = useCallback(() => {
    setError(null)
    if (onReload) {
      onReload()
    } else if (loadPdfData) {
      setReloadToken((n) => n + 1)
    }
  }, [onReload, loadPdfData])

  const handleOpenExternal = useCallback(() => {
    if (onOpenExternal) {
      onOpenExternal()
    } else if (activePath) {
      void platform.onOpenFileExternal?.(activePath)
    }
  }, [onOpenExternal, activePath, platform])

  const handleZoomOut = useCallback(() => {
    setZoomScale((prev) => Math.max(MIN_ZOOM, Math.round((prev - ZOOM_STEP) * 100) / 100))
  }, [])

  const handleZoomIn = useCallback(() => {
    setZoomScale((prev) => Math.min(MAX_ZOOM, Math.round((prev + ZOOM_STEP) * 100) / 100))
  }, [])

  const handleResetZoom = useCallback(() => {
    setZoomScale(1)
  }, [])

  // Memoize file object to prevent unnecessary re-renders (react-pdf uses === equality)
  const fileObj = useMemo(
    () => (activePdfData ? { data: activePdfData } : null),
    [activePdfData],
  )

  const pageWidth = Math.round(containerWidth * zoomScale)
  const busy = isConverting || isLoading
  const effectiveError = convertError || error
  const badgeLabel = sourceFormatLabel?.trim() || 'PDF'
  const canvasBgClass = theme === 'dark' ? 'bg-[#141416]' : 'bg-[#F0F1F4]'

  const reloadLabel = t('common.reload', { defaultValue: isZh ? '重新加载' : 'Reload' })
  const openExternalLabel = t('chat.artifactDefaultApp', {
    defaultValue: isZh ? '用本机应用打开' : 'Open in default app',
  })
  const convertingLabel = t('preview.convertingOffice', {
    defaultValue: isZh ? '正在生成排版预览…' : 'Rendering document preview…',
  })
  const zoomResetTitle = t('preview.fitWidth', {
    defaultValue: isZh ? '适应宽度 (100%)' : 'Fit to width (100%)',
  })

  // Header actions: item nav + zoom controls + FontNotice (before Reload) + Reload + Open External + Copy
  const headerActions = (
    <div className="flex items-center gap-1.5">
      <ItemNavigator items={resolvedItems} activeIndex={activeIdx} onSelect={setActiveIdx} size="md" />

      {/* Continuous zoom + fit-to-width controls */}
      <div
        className="inline-flex items-center rounded-[6px] bg-background shadow-minimal"
        role="group"
        aria-label={isZh ? '缩放控制' : 'Zoom controls'}
      >
        <button
          type="button"
          onClick={handleZoomOut}
          disabled={zoomScale <= MIN_ZOOM || !fileObj}
          title={isZh ? '缩小' : 'Zoom out'}
          aria-label={isZh ? '缩小' : 'Zoom out'}
          className="inline-flex h-7 w-7 items-center justify-center rounded-l-[6px] text-foreground/80 hover:bg-foreground/5 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={handleResetZoom}
          disabled={!fileObj}
          title={zoomResetTitle}
          className="h-7 min-w-[46px] px-1.5 text-[11px] font-medium tabular-nums text-foreground/80 hover:bg-foreground/5 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {Math.round(zoomScale * 100)}%
        </button>
        <button
          type="button"
          onClick={handleZoomIn}
          disabled={zoomScale >= MAX_ZOOM || !fileObj}
          title={isZh ? '放大' : 'Zoom in'}
          aria-label={isZh ? '放大' : 'Zoom in'}
          className="inline-flex h-7 w-7 items-center justify-center rounded-r-[6px] text-foreground/80 hover:bg-foreground/5 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {/* Compact missing-fonts warning icon button right before Reload */}
      <FontNotice missingFonts={missingFonts} />

      {/* Reload button */}
      <button
        type="button"
        data-testid="pdf-reload-button"
        onClick={handleReload}
        disabled={busy}
        title={reloadLabel}
        aria-label={reloadLabel}
        className="inline-flex h-7 w-7 items-center justify-center rounded-[6px] bg-background shadow-minimal text-foreground/80 hover:bg-foreground/5 disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <RotateCw className={cn('h-3.5 w-3.5', busy && 'animate-spin')} aria-hidden="true" />
      </button>

      {/* Open in native default app */}
      <button
        type="button"
        data-testid="pdf-open-external-button"
        onClick={handleOpenExternal}
        title={openExternalLabel}
        aria-label={openExternalLabel}
        className="inline-flex h-7 items-center gap-1.5 rounded-[6px] bg-background shadow-minimal px-2 text-xs text-foreground/85 hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="hidden sm:inline">{openExternalLabel}</span>
      </button>

      <CopyButton content={activePath} title={t('common.copyPath')} className="bg-background shadow-minimal" />
    </div>
  )

  return (
    <PreviewOverlay
      isOpen={isOpen}
      onClose={onClose}
      theme={theme}
      className={canvasBgClass}
      typeBadge={{
        icon: FileText,
        label: badgeLabel,
        variant: resolveBadgeVariant(sourceFormatLabel),
      }}
      filePath={activePath}
      subtitle={numPages > 0 ? (isZh ? `共 ${numPages} 页` : `${numPages} ${numPages === 1 ? 'page' : 'pages'}`) : undefined}
      headerActions={headerActions}
    >
      <div
        ref={canvasRef}
        data-testid="pdf-preview-canvas"
        className={cn(
          'w-full min-h-full flex flex-col items-center px-4 pt-5 pb-8 select-text',
          canvasBgClass,
        )}
      >
        {busy && !fileObj && (
          <div
            data-testid="pdf-preview-loading"
            className="my-auto flex flex-col items-center justify-center gap-3 py-16 text-muted-foreground"
          >
            <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            <div className="text-sm">{isConverting ? convertingLabel : t('preview.loadingPdf')}</div>
          </div>
        )}

        {effectiveError && !busy && (
          <div
            data-testid="pdf-preview-error"
            className="my-auto flex max-w-md flex-col items-center gap-3 rounded-xl border border-foreground/10 bg-background p-6 text-center shadow-minimal"
          >
            <AlertTriangle className="h-6 w-6 text-amber-500" aria-hidden="true" />
            <div className="text-sm font-medium text-foreground">
              {t('preview.failedToRenderPdf', { defaultValue: isZh ? '无法加载文档预览' : 'Failed to load document preview' })}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground break-words">
              {effectiveError}
            </p>
            <div className="mt-1 flex items-center gap-2">
              <button
                type="button"
                data-testid="pdf-error-open-external"
                onClick={handleOpenExternal}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-xs font-medium text-background hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                {openExternalLabel}
              </button>
              <button
                type="button"
                onClick={handleReload}
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-foreground/15 bg-background px-3 text-xs font-medium text-foreground hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                {reloadLabel}
              </button>
            </div>
          </div>
        )}

        {fileObj && !effectiveError && (
          <Document
            file={fileObj}
            onLoadSuccess={onDocumentLoadSuccess}
            onLoadError={onDocumentLoadError}
            className="flex flex-col items-center gap-3"
            loading={
              <div className="flex items-center gap-2 py-12 text-muted-foreground text-sm">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>{t('common.rendering')}</span>
              </div>
            }
          >
            {Array.from({ length: numPages }, (_, i) => (
              <div
                key={i + 1}
                className="overflow-hidden rounded-[3px] bg-white shadow-[0_1px_4px_rgba(0,0,0,0.12),0_4px_16px_rgba(0,0,0,0.06)] dark:shadow-[0_2px_10px_rgba(0,0,0,0.5)]"
              >
                <Page
                  pageNumber={i + 1}
                  width={pageWidth}
                  renderTextLayer={true}
                  renderAnnotationLayer={true}
                  className="pdf-page"
                />
              </div>
            ))}
          </Document>
        )}
      </div>
    </PreviewOverlay>
  )
}
