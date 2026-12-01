import * as React from 'react'
import { cubicBezier } from 'motion'

const androidStandard = cubicBezier(0.4, 0, 0.2, 1)
const scrollDurationMs = 360

/** Keep the question below the top fade, with room for a full screen of reply. */
export function QuestionScrollAnchor({ viewportRef, transcriptRef, pinned }: {
  viewportRef: React.RefObject<HTMLDivElement>
  transcriptRef: React.RefObject<HTMLDivElement>
  pinned: React.RefObject<boolean>
}) {
  const marker = React.useRef<HTMLSpanElement>(null)
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current
    const transcript = transcriptRef.current
    const row = marker.current?.closest<HTMLElement>('[data-index]')
    if (!viewport || !transcript || !row) return

    // Animate only the initial scroll. Later virtual-row measurements update
    // the destination without starting another transition during a reply.
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let target = 0
    let remaining = 0
    let started = false
    let frame = 0
    const align = () => {
      if (!viewport.clientHeight) return
      const top = row.getBoundingClientRect().top - 16
      // min-height lets the real reply consume the reserved space naturally,
      // including status rows outside the virtual list and the bottom padding.
      const height = Math.ceil(top - transcript.getBoundingClientRect().top + viewport.clientHeight)
      transcript.style.minHeight = `${height}px`
      target = Math.max(0, viewport.scrollTop + top - viewport.getBoundingClientRect().top)
      if (!pinned.current) return
      if (started) {
        // Compensate for a layout shift before paint, keeping the question at
        // its current visual offset even if the scroll destination has moved.
        viewport.scrollTop = target - remaining
        return
      }
      started = true
      const initialOffset = target - viewport.scrollTop
      if (reducedMotion.matches || Math.abs(initialOffset) <= 1) {
        viewport.scrollTop = target
        return
      }
      remaining = initialOffset
      let startTime: number | undefined
      const step = (now: number) => {
        frame = 0
        if (!pinned.current) return
        startTime ??= now
        const progress = reducedMotion.matches ? 1 : Math.min(1, (now - startTime) / scrollDurationMs)
        remaining = initialOffset * (1 - androidStandard(progress))
        viewport.scrollTop = target - remaining
        if (remaining !== 0) frame = requestAnimationFrame(step)
      }
      frame = requestAnimationFrame(step)
    }
    align()
    const resize = new ResizeObserver(align)
    resize.observe(viewport)
    // Earlier rows may settle to different heights after virtual measurement.
    const position = new MutationObserver(align)
    position.observe(row, { attributes: true, attributeFilter: ['style'] })
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      position.disconnect()
      transcript.style.minHeight = ''
    }
  }, [viewportRef, transcriptRef, pinned])
  return <span ref={marker} hidden />
}
