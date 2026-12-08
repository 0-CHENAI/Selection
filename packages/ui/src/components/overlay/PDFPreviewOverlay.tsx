/**
 * PDFPreviewOverlay & DocumentPreviewHeader - Offline PDF & read-only Office document preview.
 *
 * Uses our DeepSeek Harness-aligned `PdfDocumentViewer` (offline worker + local CMaps /
 * standard fonts / WASM, double-buffered offscreen canvas, serialized render queue,
 * IntersectionObserver lazy rendering, Fit-to-Width + 50%–300% zoom, selectable text layer)
 * paired with a responsive document toolbar (`DocumentPreviewHeader`).
 */

import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@radix-ui/react-dialog'
import {
  AlertTriangle,
  Check,
  Ellipsis,
  ExternalLink,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RotateCw,
  X,
} from 'lucide-react'
import './DocumentPreviewHeader.css'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '../ui/StyledDropdown'
import { ItemNavigator } from './ItemNavigator'
import { usePlatform } from '../../context/PlatformContext'
import { cn } from '../../lib/utils'
import {
  PdfDocumentViewer,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
  PDF_ZOOM_STEP,
} from '../pdf'

interface PreviewItem {
  src: string
  label?: string
}

/** Display name for a local file, including session attachments saved as UUID_name. */
export function extractPreviewFileName(filePath: string): string {
  const trimmed = filePath.trim()
  if (!trimmed) return ''
  const parts = trimmed.split(/[/\\]+/).filter(Boolean)
  const name = parts[parts.length - 1] ?? trimmed
  if (parts.at(-2) === 'attachments' && parts.at(-4) === 'sessions') {
    return name.replace(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}_(?=.)/i, '')
  }
  return name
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
      ? '以下字体已由系统相近字体替代，版式可能略有差异。如需原始排版请使用默认应用打开。'
      : 'These fonts were substituted during PDF conversion. Open in the native app for exact typography.',
  })

  useEffect(() => {
    if (count === 0 && open) setOpen(false)
  }, [count, open])

  // Non-modal dismiss: Escape (capture phase so parent drawer/dialog stays open) + outside click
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
    <div ref={containerRef} className={cn('relative inline-flex shrink-0 items-center', className)}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="pdf-font-notice-trigger"
        title={tooltipLabel}
        aria-label={tooltipLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] transition-colors',
          'text-amber-600 dark:text-amber-400',
          'hover:bg-amber-500/12 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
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
            'absolute right-0 top-full mt-1.5 z-50 w-72 max-w-[calc(100vw-24px)] rounded-[10px] border border-foreground/10',
            'bg-background/95 backdrop-blur-md p-3 shadow-modal-small text-left text-foreground whitespace-normal',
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
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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

function formatBadgeColorClass(formatLabel: string): string {
  const upper = formatLabel.toUpperCase()
  if (upper === 'DOCX' || upper === 'DOC') {
    return 'bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/20'
  }
  if (upper === 'XLSX' || upper === 'XLS') {
    return 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/20'
  }
  if (upper === 'PPTX' || upper === 'PPT') {
    return 'bg-orange-500/10 text-orange-700 dark:text-orange-300 border-orange-500/20'
  }
  return 'bg-foreground/[0.06] text-foreground/75 border-foreground/10'
}

export interface DocumentPreviewHeaderProps {
  /** Absolute file path (filename is displayed; full path shown in tooltip) */
  filePath: string
  /** Short format label such as PPTX, DOCX, XLSX, PDF */
  formatLabel: string
  /** Loaded page count (0 while loading) */
  numPages?: number
  /** Current zoom scale (1.0 = Fit Width, range 0.5–3.0) */
  zoomScale: number
  /** Whether zoom controls are enabled (e.g. PDF loaded) */
  canZoom: boolean
  onZoomOut: () => void
  onZoomReset: () => void
  onZoomIn: () => void
  /** Missing font families reported by LibreOfficeKit */
  missingFonts?: readonly string[]
  /** Whether reload/conversion is currently running */
  isBusy?: boolean
  onReload?: () => void
  onOpenExternal?: () => void
  /** Optional maximize/restore toggle (used by right-side drawer) */
  isMaximized?: boolean
  onToggleMaximize?: () => void
  /** Close preview */
  onClose: () => void
  /** Optional multi-item navigator (when previewing multiple PDFs) */
  items?: PreviewItem[]
  activeIndex?: number
  onSelectItem?: (index: number) => void
  /** Optional right padding style (e.g. for Windows caption inset in fullscreen modal) */
  style?: React.CSSProperties
  className?: string
}

export function DocumentPreviewHeader({
  filePath,
  formatLabel,
  numPages = 0,
  zoomScale,
  canZoom,
  onZoomOut,
  onZoomReset,
  onZoomIn,
  missingFonts,
  isBusy = false,
  onReload,
  onOpenExternal,
  isMaximized = false,
  onToggleMaximize,
  onClose,
  items,
  activeIndex = 0,
  onSelectItem,
  style,
  className,
}: DocumentPreviewHeaderProps) {
  const { t, i18n } = useTranslation()
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')

  const fileName = extractPreviewFileName(filePath) || formatLabel
  const badgeText = formatLabel.trim().toUpperCase() || 'PDF'
  const isFitWidth = Math.abs(zoomScale - 1) < 0.005

  const reloadLabel = t('common.reload', { defaultValue: isZh ? '重新渲染' : 'Reload' })
  const openExternalLabel = t('chat.artifactDefaultApp', {
    defaultValue: isZh ? '使用默认应用打开' : 'Open in default app',
  })
  const zoomOutLabel = isZh ? '缩小' : 'Zoom out'
  const zoomInLabel = isZh ? '放大' : 'Zoom in'
  const zoomResetTitle = t('preview.fitWidth', {
    defaultValue: isZh ? '适应宽度 (100%)' : 'Fit to width (100%)',
  })
  const maximizeLabel = isMaximized
    ? (isZh ? '还原右侧栏' : 'Restore side panel')
    : (isZh ? '展开全屏' : 'Expand preview')
  const closeLabel = t('common.closeEsc', { defaultValue: isZh ? '关闭 (Esc)' : 'Close (Esc)' })
  const pageCountLabel = numPages > 0 ? (isZh ? `${numPages} 页` : `${numPages}p`) : null

  // Keep the final word or extension visible while the start ellipsizes to fit the panel.
  const suffix = fileName.match(/(?: [^ .]{1,12})?\.[^ .]{1,8}$/u)?.[0] ?? ''
  const fileActions = [
    { id: 'pdf-reload-button', label: reloadLabel, run: onReload, icon: RotateCw, busy: isBusy },
    { id: 'pdf-open-external-button', label: openExternalLabel, run: onOpenExternal, icon: ExternalLink },
  ].filter(action => action.run)
  const hasNavigator = items && items.length > 1 && onSelectItem
  const moreLabel = t('common.more', { defaultValue: isZh ? '更多操作' : 'More actions' })

  return (
    <header
      data-testid="document-preview-header"
      className={cn(
        'document-preview-header relative z-10 shrink-0 border-b border-foreground/10 bg-background select-none',
        className,
      )}
      style={style}
    >
      <div className="document-preview-header-layout">
        <div className="document-preview-title flex min-w-0 items-center gap-2.5">
          <span
            data-testid="document-preview-format-badge"
            className={cn(
              'inline-flex h-5 shrink-0 items-center rounded px-1.5 text-[10px] font-semibold tracking-wide border whitespace-nowrap',
              formatBadgeColorClass(badgeText),
            )}
          >
            {badgeText}
          </span>

          <span
            data-testid="document-preview-filename"
            title={filePath}
            className="document-preview-filename flex w-full min-w-0 max-w-[30ch] text-[13px] font-medium text-foreground"
          >
            <span className="truncate">{fileName.slice(0, fileName.length - suffix.length)}</span>
            {suffix && <span className="max-w-[55%] shrink-0 truncate whitespace-pre">{suffix}</span>}
          </span>
        </div>

        <div className="document-preview-reading flex items-center gap-2">
          {pageCountLabel && (
            <span
              data-testid="document-preview-page-count"
              className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground"
            >
              {pageCountLabel}
            </span>
          )}

          {hasNavigator && (
            <div className="document-preview-inline-action">
              <ItemNavigator items={items} activeIndex={activeIndex} onSelect={onSelectItem} size="sm" />
            </div>
          )}

          {/* Compact Zoom Controls */}
          <div
            className="inline-flex shrink-0 items-center rounded-[6px] bg-foreground/[0.04]"
            role="group"
            aria-label={isZh ? '缩放控制' : 'Zoom controls'}
          >
            <button
              type="button"
              data-testid="pdf-zoom-out"
              onClick={onZoomOut}
              disabled={!canZoom || zoomScale <= PDF_MIN_ZOOM}
              title={zoomOutLabel}
              aria-label={zoomOutLabel}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-l-[5px] text-foreground/75 hover:bg-foreground/[0.06] disabled:opacity-35 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Minus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="pdf-zoom-reset"
              onClick={onZoomReset}
              disabled={!canZoom}
              title={zoomResetTitle}
              aria-label={zoomResetTitle}
              className="inline-flex h-7 shrink-0 items-center justify-center px-1.5 text-[11px] font-medium tabular-nums whitespace-nowrap text-foreground/80 hover:bg-foreground/[0.06] disabled:opacity-35 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {isFitWidth ? (isZh ? '适应' : 'Fit') : `${Math.round(zoomScale * 100)}%`}
            </button>
            <button
              type="button"
              data-testid="pdf-zoom-in"
              onClick={onZoomIn}
              disabled={!canZoom || zoomScale >= PDF_MAX_ZOOM}
              title={zoomInLabel}
              aria-label={zoomInLabel}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-r-[5px] text-foreground/75 hover:bg-foreground/[0.06] disabled:opacity-35 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="document-preview-file-actions flex items-center justify-end gap-1">
          <FontNotice className="document-preview-font-notice" missingFonts={missingFonts} />

          {fileActions.map(({ id, label, run, icon: Icon, busy }) => (
            <button
              key={id}
              type="button"
              data-testid={id}
              onClick={run}
              disabled={busy}
              title={label}
              aria-label={label}
              className="document-preview-inline-action inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-foreground/75 hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Icon className={cn('h-3.5 w-3.5', busy && 'animate-spin')} aria-hidden="true" />
            </button>
          ))}
          {(fileActions.length > 0 || hasNavigator) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  title={moreLabel}
                  aria-label={moreLabel}
                  className="document-preview-more h-7 w-7 items-center justify-center rounded-[6px] text-foreground/75 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Ellipsis className="h-4 w-4" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <StyledDropdownMenuContent align="end" style={{ zIndex: 'var(--z-floating-menu, 400)' }}>
                {fileActions.map(({ id, label, run, icon: Icon, busy }) => (
                  <StyledDropdownMenuItem key={id} onSelect={run} disabled={busy}>
                    <Icon aria-hidden="true" />{label}
                  </StyledDropdownMenuItem>
                ))}
                {hasNavigator && fileActions.length > 0 && <StyledDropdownMenuSeparator />}
                {hasNavigator && items.map((item, index) => (
                  <StyledDropdownMenuItem key={index} onSelect={() => onSelectItem(index)}>
                    <span className="max-w-56 flex-1 truncate">{item.label || extractPreviewFileName(item.src)}</span>
                    {index === activeIndex && <Check aria-hidden="true" />}
                  </StyledDropdownMenuItem>
                ))}
              </StyledDropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className="document-preview-window-actions flex items-center justify-end gap-1">
          {onToggleMaximize && (
            <button
              type="button"
              data-testid="pdf-maximize-button"
              onClick={onToggleMaximize}
              title={maximizeLabel}
              aria-label={maximizeLabel}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-foreground/75 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {isMaximized ? (
                <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}

          {/* Close button */}
          <button
            type="button"
            data-testid="pdf-close-button"
            onClick={onClose}
            title={closeLabel}
            aria-label={closeLabel}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-foreground/75 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  )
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

/**
 * Standalone modal PDF preview overlay (used by `MarkdownPdfBlock` and non-drawer callers).
 * Shares the exact same `DocumentPreviewHeader` and offline `PdfDocumentViewer`.
 */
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
  const [zoomScale, setZoomScale] = useState<number>(1)

  const activeItem = resolvedItems[activeIdx]
  const activePath = activeItem?.src || filePath
  const isControlledData = controlledPdfData !== undefined
  const activePdfData = isControlledData ? controlledPdfData : internalPdfData

  useEffect(() => {
    if (isOpen) {
      setActiveIdx(initialIndex)
      setZoomScale(1)
    }
  }, [isOpen, initialIndex])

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

    return () => {
      cancelled = true
    }
  }, [isOpen, activePath, isControlledData, loadPdfData, reloadToken])

  useEffect(() => {
    if (!isControlledData) return
    setError(null)
    if (!controlledPdfData) setNumPages(0)
  }, [isControlledData, controlledPdfData])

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
    setZoomScale((prev) => Math.max(PDF_MIN_ZOOM, Math.round((prev - PDF_ZOOM_STEP) * 100) / 100))
  }, [])

  const handleZoomIn = useCallback(() => {
    setZoomScale((prev) => Math.min(PDF_MAX_ZOOM, Math.round((prev + PDF_ZOOM_STEP) * 100) / 100))
  }, [])

  const handleResetZoom = useCallback(() => {
    setZoomScale(1)
  }, [])

  if (!isOpen) return null

  const busy = isConverting || isLoading
  const effectiveError = convertError || error
  const badgeLabel = sourceFormatLabel?.trim() || 'PDF'
  const convertingLabel = t('preview.convertingOffice', {
    defaultValue: isZh ? '正在生成排版预览…' : 'Rendering document preview…',
  })

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
          style={{ zIndex: 'var(--z-fullscreen, 350)' }}
        />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-6 sm:inset-10 flex flex-col overflow-hidden rounded-xl border border-foreground/10 bg-background shadow-strong outline-none"
          style={{
            zIndex: 'var(--z-fullscreen, 350)',
            top: 'max(48px, 4vh)',
          }}
        >
          <Dialog.Title className="sr-only">
            {extractPreviewFileName(activePath) || badgeLabel}
          </Dialog.Title>
          <DocumentPreviewHeader
            filePath={activePath}
            formatLabel={badgeLabel}
            numPages={numPages}
            zoomScale={zoomScale}
            canZoom={Boolean(activePdfData && activePdfData.byteLength > 0 && !effectiveError)}
            onZoomOut={handleZoomOut}
            onZoomReset={handleResetZoom}
            onZoomIn={handleZoomIn}
            missingFonts={missingFonts}
            isBusy={busy}
            onReload={handleReload}
            onOpenExternal={handleOpenExternal}
            onClose={onClose}
            items={resolvedItems}
            activeIndex={activeIdx}
            onSelectItem={setActiveIdx}
          />
          <PdfDocumentViewer
            pdfData={activePdfData}
            zoomScale={zoomScale}
            onZoomChange={setZoomScale}
            onPageCountChange={setNumPages}
            isLoading={busy}
            loadingLabel={isConverting ? convertingLabel : undefined}
            error={effectiveError}
            formatLabel={badgeLabel}
            filePath={activePath}
            onRetry={handleReload}
            onOpenExternal={handleOpenExternal}
            theme={theme}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
