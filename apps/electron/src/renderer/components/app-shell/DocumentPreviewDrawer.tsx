/**
 * DocumentPreviewDrawer - Right-side expandable read-only Office & PDF preview panel.
 *
 * Modeled after DeepSeek Harness `SidebarRight` + `PreviewFrame`:
 * - Opens beside the conversation without obscuring chat scroll or input
 * - Sits cleanly below TopBar (`var(--topbar-height)`), never colliding with
 *   Windows min/max/close caption controls or macOS traffic lights
 * - Left-edge drag resize sash with comfortable defaults (48% viewport, 440–680px)
 *   and automatic narrow-window overlay fallback (< 900px)
 * - Header Maximize/Restore toggle (`⤢`/`⤡`), Esc to dismiss, compact single-row toolbar
 * - Pure read-only: no editing, no selection capsule, no conflict guard, no templates
 */

import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  DocumentPreviewHeader,
  PdfDocumentViewer,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
  PDF_ZOOM_STEP,
  getOfficeFormatLabel,
} from '@craft-agent/ui'
import { fetchOfficePdfPreview, type OfficePdfPreviewPayload } from '@/lib/office-pdf-preview'
import { cn } from '@/lib/utils'

export const DRAWER_MIN_WIDTH = 340
export const DRAWER_DEFAULT_MIN_WIDTH = 440
export const DRAWER_DEFAULT_MAX_WIDTH = 680
export const DRAWER_DEFAULT_RATIO = 0.48
export const DRAWER_MIN_CHAT_WIDTH = 420
export const DRAWER_OVERLAY_BREAKPOINT = 900

export interface DrawerLayoutMetrics {
  readonly mode: 'docked' | 'overlay'
  readonly width: number
  readonly minWidth: number
  readonly maxWidth: number
}

/**
 * Pure geometry solver for the right-side document preview drawer.
 */
export function computeDocumentDrawerLayout(
  viewportWidth: number,
  preferredWidth: number | null,
  isMaximized: boolean,
): DrawerLayoutMetrics {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  if (isMaximized || safeViewport < DRAWER_OVERLAY_BREAKPOINT) {
    return {
      mode: 'overlay',
      width: safeViewport,
      minWidth: DRAWER_MIN_WIDTH,
      maxWidth: safeViewport,
    }
  }

  const maxWidth = Math.max(DRAWER_MIN_WIDTH, safeViewport - DRAWER_MIN_CHAT_WIDTH)
  const defaultWidth = Math.min(
    maxWidth,
    Math.max(
      DRAWER_DEFAULT_MIN_WIDTH,
      Math.min(Math.round(safeViewport * DRAWER_DEFAULT_RATIO), DRAWER_DEFAULT_MAX_WIDTH),
    ),
  )
  const desired = preferredWidth ?? defaultWidth
  const width = Math.max(DRAWER_MIN_WIDTH, Math.min(Math.round(desired), maxWidth))

  return {
    mode: 'docked',
    width,
    minWidth: DRAWER_MIN_WIDTH,
    maxWidth,
  }
}

export interface DocumentPreviewDrawerProps {
  /** Preview kind: Office document (converted via LibreOfficeKit) or native PDF */
  previewType: 'office' | 'pdf'
  /** Absolute file path */
  filePath: string
  /** Current session ID (used for Office preview IPC scoping) */
  sessionId?: string
  /** Async binary loader for native `.pdf` files */
  loadPdfData: (path: string) => Promise<Uint8Array>
  /** Open the original file in the system default application */
  onOpenExternal?: (path: string) => Promise<void | boolean> | void
  /** Close the drawer */
  onClose: () => void
  theme: 'light' | 'dark'
}

export function DocumentPreviewDrawer({
  previewType,
  filePath,
  sessionId,
  loadPdfData,
  onOpenExternal,
  onClose,
  theme,
}: DocumentPreviewDrawerProps) {
  const { t, i18n } = useTranslation()
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')

  // Viewport & drawer sizing state
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [preferredWidth, setPreferredWidth] = useState<number | null>(null)
  const [isMaximized, setIsMaximized] = useState(false)
  const [isResizing, setIsResizing] = useState(false)

  // Document & viewer state
  const [officePayload, setOfficePayload] = useState<OfficePdfPreviewPayload | null>(null)
  const [nativePdfData, setNativePdfData] = useState<Uint8Array | null>(null)
  const [isBusy, setIsBusy] = useState(true)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [zoomScale, setZoomScale] = useState<number>(1)
  const [numPages, setNumPages] = useState<number>(0)

  const officePayloadRef = useRef<OfficePdfPreviewPayload | null>(null)
  officePayloadRef.current = officePayload

  // Track window width for responsive clamping & narrow-viewport overlay switch
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Reset zoom and previous payload when switching files
  useEffect(() => {
    setZoomScale(1)
    setNumPages(0)
    setOfficePayload(null)
    setNativePdfData(null)
    setLoadError(undefined)
  }, [filePath, previewType])

  // Load Office -> PDF via LibreOfficeKit or read native PDF bytes
  useEffect(() => {
    let cancelled = false
    const forceFresh = reloadNonce > 0
    setIsBusy(true)
    setLoadError(undefined)
    if (forceFresh) {
      setOfficePayload(null)
      setNativePdfData(null)
      setNumPages(0)
    }

    if (previewType === 'office') {
      fetchOfficePdfPreview(
        (operation) => window.electronAPI.officePreview(operation),
        {
          filePath,
          sessionId,
          knownSha256: forceFresh ? undefined : officePayloadRef.current?.sha256,
          previous: forceFresh ? null : officePayloadRef.current,
        },
      )
        .then((next) => {
          if (cancelled) return
          setOfficePayload(next)
          setIsBusy(false)
        })
        .catch((err) => {
          if (cancelled) return
          setLoadError(err instanceof Error ? err.message : String(err))
          setIsBusy(false)
        })
    } else {
      loadPdfData(filePath)
        .then((bytes) => {
          if (cancelled) return
          setNativePdfData(bytes)
          setIsBusy(false)
        })
        .catch((err) => {
          if (cancelled) return
          setLoadError(err instanceof Error ? err.message : 'Failed to load PDF')
          setIsBusy(false)
        })
    }

    return () => {
      cancelled = true
    }
  }, [previewType, filePath, sessionId, loadPdfData, reloadNonce])

  // Escape closes the drawer (bubble phase so FontNotice's capture-phase Escape runs first)
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const layout = computeDocumentDrawerLayout(viewportWidth, preferredWidth, isMaximized)

  // Left-edge drag resize handler
  const handleResizePointerDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (layout.mode !== 'docked') return
      event.preventDefault()
      const startX = event.clientX
      const startWidth = layout.width
      setIsResizing(true)

      const prevCursor = document.body.style.cursor
      const prevUserSelect = document.body.style.userSelect
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      const handleMouseMove = (moveEvent: MouseEvent) => {
        const delta = startX - moveEvent.clientX
        const nextWidth = Math.max(
          layout.minWidth,
          Math.min(layout.maxWidth, startWidth + delta),
        )
        setPreferredWidth(nextWidth)
      }

      const handleMouseUp = () => {
        setIsResizing(false)
        document.body.style.cursor = prevCursor
        document.body.style.userSelect = prevUserSelect
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
      }

      window.addEventListener('mousemove', handleMouseMove)
      window.addEventListener('mouseup', handleMouseUp)
    },
    [layout.mode, layout.width, layout.minWidth, layout.maxWidth],
  )

  const handleResizeDoubleClick = useCallback(() => {
    setPreferredWidth(null)
  }, [])

  const handleReload = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  const handleOpenExternal = useCallback(() => {
    void onOpenExternal?.(filePath)
  }, [onOpenExternal, filePath])

  const handleZoomOut = useCallback(() => {
    setZoomScale((prev) => Math.max(PDF_MIN_ZOOM, Math.round((prev - PDF_ZOOM_STEP) * 100) / 100))
  }, [])

  const handleZoomIn = useCallback(() => {
    setZoomScale((prev) => Math.min(PDF_MAX_ZOOM, Math.round((prev + PDF_ZOOM_STEP) * 100) / 100))
  }, [])

  const handleZoomReset = useCallback(() => {
    setZoomScale(1)
  }, [])

  const handleToggleMaximize = useCallback(() => {
    setIsMaximized((prev) => !prev)
  }, [])

  const activePdfData = previewType === 'office' ? (officePayload?.pdfData ?? null) : nativePdfData
  const missingFonts = previewType === 'office' ? officePayload?.missingFonts : undefined
  const formatLabel =
    previewType === 'office' ? (getOfficeFormatLabel(filePath) ?? 'OFFICE') : 'PDF'
  const convertingLabel = t('preview.convertingOffice', {
    defaultValue: isZh ? '正在生成排版预览…' : 'Rendering document preview…',
  })

  const isOverlay = layout.mode === 'overlay'

  return (
    <aside
      data-testid="document-preview-drawer"
      data-preview-mode={layout.mode}
      aria-label={isZh ? '文档预览' : 'Document preview'}
      className={cn(
        'flex flex-col min-w-0 min-h-0 bg-background overflow-hidden',
        isOverlay
          ? 'absolute inset-0 z-modal border-t border-foreground/10 shadow-2xl'
          : 'relative shrink-0 h-full border-l border-foreground/10 shadow-[-4px_0_16px_rgba(0,0,0,0.06)] dark:shadow-[-4px_0_20px_rgba(0,0,0,0.35)]',
        !isResizing && !isOverlay && 'transition-[width] duration-150 ease-out',
      )}
      style={isOverlay ? undefined : { width: layout.width }}
    >
      {/* Left-edge drag resize handle (docked side-by-side mode only) */}
      {!isOverlay && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={isZh ? '调整预览栏宽度' : 'Resize preview panel'}
          data-testid="document-preview-resize-handle"
          onMouseDown={handleResizePointerDown}
          onDoubleClick={handleResizeDoubleClick}
          className="group absolute inset-y-0 left-0 z-20 w-2 -translate-x-1/2 cursor-col-resize flex items-center justify-center"
        >
          <div
            className={cn(
              'h-full w-[2px] transition-colors',
              isResizing
                ? 'bg-accent/70'
                : 'bg-transparent group-hover:bg-foreground/20',
            )}
          />
        </div>
      )}

      {/* Single-row compact header (40px, zero overlap, filename only) */}
      <DocumentPreviewHeader
        filePath={filePath}
        formatLabel={formatLabel}
        numPages={numPages}
        zoomScale={zoomScale}
        canZoom={Boolean(activePdfData && activePdfData.byteLength > 0 && !loadError)}
        onZoomOut={handleZoomOut}
        onZoomReset={handleZoomReset}
        onZoomIn={handleZoomIn}
        missingFonts={missingFonts}
        isBusy={isBusy}
        onReload={handleReload}
        onOpenExternal={handleOpenExternal}
        isMaximized={isMaximized}
        onToggleMaximize={handleToggleMaximize}
        onClose={onClose}
      />

      {/* Offline double-buffered PDF renderer */}
      <PdfDocumentViewer
        pdfData={activePdfData}
        zoomScale={zoomScale}
        onZoomChange={setZoomScale}
        onPageCountChange={setNumPages}
        isLoading={isBusy}
        loadingLabel={previewType === 'office' ? convertingLabel : undefined}
        error={loadError}
        onRetry={handleReload}
        onOpenExternal={handleOpenExternal}
        theme={theme}
      />
    </aside>
  )
}
