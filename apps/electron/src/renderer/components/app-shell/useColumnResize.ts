import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export type ColumnResizeTarget = 'sidebar' | 'session-list'

export interface ColumnResizeDrag {
  target: ColumnResizeTarget
  startX: number
  startWidth: number
}

export const SIDEBAR_WIDTH_BOUNDS = { min: 180, max: 320 } as const
export const SESSION_LIST_WIDTH_BOUNDS = { min: 240, max: 480 } as const

export function computeColumnResizeWidth(drag: ColumnResizeDrag, clientX: number): number {
  const bounds = drag.target === 'sidebar' ? SIDEBAR_WIDTH_BOUNDS : SESSION_LIST_WIDTH_BOUNDS
  return Math.min(Math.max(drag.startWidth + (clientX - drag.startX), bounds.min), bounds.max)
}

interface UseColumnResizeOptions {
  sidebarWidth: number
  setSidebarWidth: (width: number) => void
  sessionListWidth: number
  setSessionListWidth: (width: number) => void
  onPersistSidebarWidth: (width: number) => void
  onPersistSessionListWidth: (width: number) => void
  resizeHandleRef: RefObject<HTMLDivElement | null>
  sessionListHandleRef: RefObject<HTMLDivElement | null>
  setSidebarHandleY: (y: number | null) => void
  setSessionListHandleY: (y: number | null) => void
}

/**
 * Delta-based column resize hook for the desktop sidebar and navigator sashes.
 * Snapshots the pointer origin and initial column width on mouse-down so layout
 * transitions mid-drag (such as collapsing split navigation past its breakpoint)
 * never shift the width baseline or persist an inflated width on release.
 */
export function useColumnResize({
  sidebarWidth,
  setSidebarWidth,
  sessionListWidth,
  setSessionListWidth,
  onPersistSidebarWidth,
  onPersistSessionListWidth,
  resizeHandleRef,
  sessionListHandleRef,
  setSidebarHandleY,
  setSessionListHandleY,
}: UseColumnResizeOptions) {
  const [resizeDrag, setResizeDrag] = useState<ColumnResizeDrag | null>(null)
  const latestWidthRef = useRef<number | null>(null)
  const callbacksRef = useRef({
    setSidebarWidth,
    setSessionListWidth,
    onPersistSidebarWidth,
    onPersistSessionListWidth,
    setSidebarHandleY,
    setSessionListHandleY,
  })
  callbacksRef.current = {
    setSidebarWidth,
    setSessionListWidth,
    onPersistSidebarWidth,
    onPersistSessionListWidth,
    setSidebarHandleY,
    setSessionListHandleY,
  }

  const startResize = useCallback((target: ColumnResizeTarget, clientX: number) => {
    const startWidth = target === 'sidebar' ? sidebarWidth : sessionListWidth
    latestWidthRef.current = startWidth
    setResizeDrag({ target, startX: clientX, startWidth })
  }, [sidebarWidth, sessionListWidth])

  useEffect(() => {
    if (!resizeDrag) return

    const handleMouseMove = (e: MouseEvent) => {
      const nextWidth = computeColumnResizeWidth(resizeDrag, e.clientX)
      latestWidthRef.current = nextWidth
      if (resizeDrag.target === 'sidebar') {
        callbacksRef.current.setSidebarWidth(nextWidth)
        if (resizeHandleRef.current) {
          const rect = resizeHandleRef.current.getBoundingClientRect()
          callbacksRef.current.setSidebarHandleY(e.clientY - rect.top)
        }
      } else {
        callbacksRef.current.setSessionListWidth(nextWidth)
        if (sessionListHandleRef.current) {
          const rect = sessionListHandleRef.current.getBoundingClientRect()
          callbacksRef.current.setSessionListHandleY(e.clientY - rect.top)
        }
      }
    }

    const finishDrag = () => {
      const finalWidth = latestWidthRef.current ?? resizeDrag.startWidth
      if (resizeDrag.target === 'sidebar') {
        callbacksRef.current.onPersistSidebarWidth(finalWidth)
        callbacksRef.current.setSidebarHandleY(null)
      } else {
        callbacksRef.current.onPersistSessionListWidth(finalWidth)
        callbacksRef.current.setSessionListHandleY(null)
      }
      latestWidthRef.current = null
      setResizeDrag(null)
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', finishDrag)
    window.addEventListener('blur', finishDrag)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', finishDrag)
      window.removeEventListener('blur', finishDrag)
    }
  }, [resizeDrag, resizeHandleRef, sessionListHandleRef])

  return {
    isResizing: resizeDrag?.target ?? null,
    startResize,
  }
}
