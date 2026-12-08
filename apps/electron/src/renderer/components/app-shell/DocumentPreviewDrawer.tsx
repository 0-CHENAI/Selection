/**
 * DocumentPreviewDrawer - Right-side expandable read-only Office & PDF preview panel.
 *
 * Modeled after DeepSeek Harness `SidebarRight` + `PreviewFrame`:
 * - Opens beside the conversation without obscuring chat scroll or input
 * - Sits cleanly below TopBar (`var(--topbar-height)`), never colliding with
 *   Windows min/max/close caption controls or macOS traffic lights
 * - Left-edge drag resize sash with comfortable defaults (48% viewport, 440–680px)
 *   and automatic narrow-window overlay fallback (< 900px)
 * - Header Maximize/Restore toggle (`⤢`/`⤡`), Esc to dismiss, responsive toolbar
 * - Pure read-only: no editing, no selection capsule, no conflict guard, no templates
 */

import * as React from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { motion, useIsPresent, useReducedMotion } from 'motion/react'
import {
  DocumentPreviewHeader,
  PdfDocumentViewer,
  PDF_MIN_ZOOM,
  PDF_MAX_ZOOM,
  PDF_ZOOM_STEP,
  getOfficeFormatLabel,
  panelPushTransition,
} from '@craft-agent/ui'
import { fetchOfficePdfPreview, type OfficePdfPreviewPayload } from '@/lib/office-pdf-preview'
import { cn } from '@/lib/utils'
import { PanelResizeHandle } from './PanelResizeHandle'
import { PANEL_EDGE_INSET, RADIUS_EDGE, RADIUS_INNER } from './panel-constants'
import {
  computeDocumentDrawerLayout,
  DRAWER_MIN_WIDTH,
  DRAWER_DEFAULT_MIN_WIDTH,
  DRAWER_DEFAULT_MAX_WIDTH,
  DRAWER_DEFAULT_RATIO,
  DRAWER_MIN_CHAT_WIDTH,
  DRAWER_OVERLAY_BREAKPOINT,
  type DrawerLayoutMetrics,
} from './document-preview-drawer-layout'

export {
  computeDocumentDrawerLayout,
  DRAWER_MIN_WIDTH,
  DRAWER_DEFAULT_MIN_WIDTH,
  DRAWER_DEFAULT_MAX_WIDTH,
  DRAWER_DEFAULT_RATIO,
  DRAWER_MIN_CHAT_WIDTH,
  DRAWER_OVERLAY_BREAKPOINT,
  type DrawerLayoutMetrics,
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
  /** Keep the split layout active until the exit animation finishes. */
  onMountedChange: (mounted: boolean) => void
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
  onMountedChange,
  theme,
}: DocumentPreviewDrawerProps) {
  const isPresent = useIsPresent()
  const reduceMotion = useReducedMotion()
  const drawerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (drawerRef.current) drawerRef.current.inert = !isPresent
  }, [isPresent])
  useLayoutEffect(() => {
    onMountedChange(true)
    return () => onMountedChange(false)
  }, [onMountedChange])
  const { t, i18n } = useTranslation()
  const isZh = (i18n.language || '').toLowerCase().startsWith('zh')

  // Viewport & drawer sizing state
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [preferredWidth, setPreferredWidth] = useState<number | null>(null)
  const [isMaximized, setIsMaximized] = useState(false)
  const [drag, setDrag] = useState<{ startX: number; startWidth: number } | null>(null)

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
    if (!isPresent) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isPresent, onClose])

  const layout = computeDocumentDrawerLayout(viewportWidth, preferredWidth, isMaximized)

  // Release the global drag state even if the window loses focus or navigation unmounts the drawer.
  useLayoutEffect(() => {
    if (!drag) return
    if (!isPresent || layout.mode !== 'docked') {
      setDrag(null)
      return
    }
    const { cursor, userSelect } = document.body.style
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const move = (event: MouseEvent) => {
      const width = drag.startWidth + drag.startX - event.clientX
      setPreferredWidth(Math.max(layout.minWidth, Math.min(layout.maxWidth, width)))
    }
    const stop = () => setDrag(null)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
    return () => {
      document.body.style.cursor = cursor
      document.body.style.userSelect = userSelect
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
    }
  }, [drag, isPresent, layout.mode, layout.minWidth, layout.maxWidth])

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
  // A negative trailing margin releases chat space while the document keeps its render width.
  const hidden = { marginRight: isOverlay ? 0 : -layout.width, x: isOverlay ? layout.width : 0, opacity: 0 }

  return (
    <motion.div
      initial={hidden}
      animate={{ marginRight: 0, x: 0, opacity: 1 }}
      exit={hidden}
      transition={panelPushTransition(reduceMotion)}
      ref={drawerRef}
      className={cn(
        'flex min-w-0 min-h-0',
        isOverlay ? 'absolute inset-0 z-modal' : 'relative shrink-0',
        !drag && !isOverlay && 'transition-[width] duration-150 ease-out',
      )}
      style={isOverlay ? undefined : {
        width: layout.width,
        paddingRight: PANEL_EDGE_INSET,
        paddingBottom: PANEL_EDGE_INSET,
      }}
    >
      {!isOverlay && (
        <PanelResizeHandle
          standalone
          className="z-panel"
          role="separator"
          aria-orientation="vertical"
          aria-label={isZh ? '调整预览栏宽度' : 'Resize preview panel'}
          data-testid="document-preview-resize-handle"
          onMouseDown={event => {
            if (event.button !== 0) return
            event.preventDefault()
            setDrag({ startX: event.clientX, startWidth: layout.width })
          }}
          onDoubleClick={handleResizeDoubleClick}
        />
      )}
      <aside
        data-testid="document-preview-drawer"
        data-preview-mode={layout.mode}
        aria-label={isZh ? '文档预览' : 'Document preview'}
        className={cn(
          'flex flex-1 flex-col min-w-0 min-h-0 bg-background overflow-hidden',
          isOverlay ? 'border-t border-foreground/10 shadow-strong' : 'shadow-middle',
        )}
        style={isOverlay ? undefined : {
          borderRadius: RADIUS_INNER,
          borderBottomRightRadius: RADIUS_EDGE,
        }}
      >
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
          formatLabel={formatLabel}
          filePath={filePath}
          onRetry={handleReload}
          onOpenExternal={handleOpenExternal}
          theme={theme}
        />
      </aside>
    </motion.div>
  )
}
