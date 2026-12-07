// Rail TOC from rare-ui (swamimalode07/rare-ui/rail-toc).
// Display only: task status parks the plane. The original section links are omitted.

import * as React from "react"
import {
  animate,
  motion,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useSpring,
} from "motion/react"

import { cn } from "../../lib/utils"

export type RailTocStatus = "pending" | "in_progress" | "completed" | "interrupted"

export type RailTocItem = {
  id: string
  label: string
  depth?: number
  status?: RailTocStatus
  statusLabel?: string
}

const RAIL_X = 5
const LABEL_GAP = 14
const TRAVEL_SPRING = { stiffness: 140, damping: 26, mass: 0.6 }
const TURN_SPRING = { stiffness: 260, damping: 30 }
const DOWNWARD_HEADING = 180
const TANGENT_EPSILON = 1e-6

const PLANE = "M12 2 20.5 21 12 17.5 3.5 21z"
// the plane is narrower than a dot, so the rail and dots under it are cut away
const PLANE_HOLE = 4

const useIsoLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect

export type RailTocPoint = { x: number; y: number }
export type RailPathSample = { getPointAtLength(distance: number): RailTocPoint }
export type RailPlanePose = { x: number; y: number; heading: number; filled: number }
type Geometry = { nodes: RailTocPoint[]; d: string; width: number; height: number }

export function buildRailPath(nodes: readonly RailTocPoint[]) {
  const first = nodes[0]
  if (!first) return ""
  const commands = [`M${first.x} 0`, `L${first.x} ${first.y}`]
  for (let i = 1; i < nodes.length; i++) {
    const from = nodes[i - 1]
    const to = nodes[i]
    if (!from || !to) continue
    if (from.x === to.x) {
      commands.push(`L${to.x} ${to.y}`)
      continue
    }
    // Vertical at each node, horizontal through the middle: the S in the reference.
    const mid = from.y + (to.y - from.y) * 0.5
    commands.push(`C${from.x} ${mid} ${to.x} ${mid} ${to.x} ${to.y}`)
  }
  return commands.join(" ")
}

/**
 * Forward tangent angle (degrees, 0 = up, 180 = straight down) along a
 * downward-flowing task rail. Always stays in [90, 270] so layout shrinkage,
 * resize reflow, or step resets never flip the arrow upside down.
 */
export function railForwardHeading(behind: RailTocPoint, ahead: RailTocPoint): number {
  const dx = ahead.x - behind.x
  const dy = ahead.y - behind.y
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return DOWNWARD_HEADING
  // Positive-only guard also normalizes IEEE-754 -0 to +0 so atan2 stays in [0, pi].
  const safeDy = dy > 0 ? dy : 0
  if (Math.hypot(dx, safeDy) < TANGENT_EPSILON) return DOWNWARD_HEADING
  return (Math.atan2(safeDy, dx) * 180) / Math.PI + 90
}

/** Sample plane position, forward heading, and progress fill with clamped rail length. */
export function sampleRailPlanePose(
  path: RailPathSample,
  length: number,
  rawDistance: number,
): RailPlanePose | null {
  if (!Number.isFinite(length) || !(length > 0)) return null
  const clamped = Number.isFinite(rawDistance)
    ? Math.min(length, Math.max(0, rawDistance))
    : 0
  const at = path.getPointAtLength(clamped)
  const behind = path.getPointAtLength(Math.max(0, clamped - 1))
  const ahead = path.getPointAtLength(Math.min(length, clamped + 1))
  return {
    x: at.x,
    y: at.y,
    heading: railForwardHeading(behind, ahead),
    filled: clamped / length,
  }
}

// the rail only ever runs downward, so y is monotonic along its length
function lengthAtY(path: SVGPathElement, total: number, y: number) {
  let lo = 0
  let hi = total
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (path.getPointAtLength(mid).y < y) lo = mid
    else hi = mid
  }
  return hi
}

/** In-progress step, or the last step when every item is completed. Otherwise none. */
export function railTocActiveIndex(items: readonly { status?: RailTocStatus }[]): number {
  if (items.length === 0) return -1
  const current = items.findIndex((item) => item.status === "in_progress")
  if (current !== -1) return current
  if (items.every((item) => item.status === "completed")) return items.length - 1
  return -1
}

/** Same curve as Tailwind ease-out, so the line and the arrow stay in step. */
const RAIL_FADE_S = 0.25
const RAIL_FADE_EASE = [0, 0, 0.2, 1] as const

function prefersReducedMotion() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

/**
 * Crossfade only after this rail has painted, and only on incomplete → all-complete.
 * Mounting already complete (`mounted` false, or previous already true) shows the
 * solid line immediately. Leaving the complete state snaps back. Reduced motion
 * is always instant.
 */
export function railSolidTween(input: {
  mounted: boolean
  previousComplete: boolean
  allComplete: boolean
  reduceMotion: boolean | null
}): boolean {
  if (!input.mounted || input.reduceMotion) return false
  return !input.previousComplete && input.allComplete
}

export type RailTocProps = Omit<React.ComponentProps<"section">, "title"> & {
  items: RailTocItem[]
  indent?: number
  title?: string
  /** Floating task card hides the heading so the current step is not repeated. */
  showTitle?: boolean
  liveSummary?: string
}

const RailToc = ({
  className,
  items,
  indent = 14,
  title = "On this page",
  showTitle = true,
  liveSummary,
  ...props
}: RailTocProps) => {
  const reduceMotion = useReducedMotion()
  const titleId = React.useId()
  const maskId = `rail-toc-${titleId.replace(/[^\w-]/g, "")}`

  const listRef = React.useRef<HTMLUListElement>(null)
  const rowRefs = React.useRef<(HTMLLIElement | null)[]>([])
  const pathRef = React.useRef<SVGPathElement>(null)
  const solidRef = React.useRef<SVGPathElement>(null)
  const progressRef = React.useRef<SVGGElement>(null)
  const holeRefs = React.useRef<(SVGCircleElement | null)[]>([])
  const signatureRef = React.useRef("")

  const [geometry, setGeometry] = React.useState<Geometry>()

  const lengths = React.useRef<number[]>([])
  const total = React.useRef(0)
  const placed = React.useRef(false)

  const target = useMotionValue(0)
  const travel = useSpring(target, TRAVEL_SPRING)
  const distance = reduceMotion ? target : travel

  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const heading = useMotionValue(DOWNWARD_HEADING)
  const turn = useSpring(heading, TURN_SPRING)
  const filled = useMotionValue(0)

  const activeIndex = railTocActiveIndex(items)
  const allComplete = items.length > 0 && items.every((item) => item.status === "completed")
  const mountedRef = React.useRef(false)
  const previousComplete = React.useRef(allComplete)
  const dashOpacity = useMotionValue(allComplete ? 0 : 1)
  const solidOpacity = useMotionValue(allComplete ? 1 : 0)
  const motionOff = Boolean(reduceMotion) || prefersReducedMotion()
  const solidTween = railSolidTween({
    mounted: mountedRef.current,
    previousComplete: previousComplete.current,
    allComplete,
    reduceMotion: motionOff,
  })

  useIsoLayoutEffect(() => {
    const tween = railSolidTween({
      mounted: mountedRef.current,
      previousComplete: previousComplete.current,
      allComplete,
      reduceMotion: motionOff,
    })
    mountedRef.current = true
    previousComplete.current = allComplete
    const dash = allComplete ? 0 : 1
    const solid = allComplete ? 1 : 0
    if (!tween) {
      dashOpacity.set(dash)
      solidOpacity.set(solid)
      return
    }
    const fade = { duration: RAIL_FADE_S, ease: RAIL_FADE_EASE }
    const dashAnim = animate(dashOpacity, dash, fade)
    const solidAnim = animate(solidOpacity, solid, fade)
    return () => {
      dashAnim.stop()
      solidAnim.stop()
    }
  }, [allComplete, dashOpacity, motionOff, solidOpacity])

  const paintDash = React.useCallback((opacity: number) => {
    const value = String(opacity)
    pathRef.current?.setAttribute("opacity", value)
    progressRef.current?.setAttribute("opacity", value)
  }, [])
  const paintSolid = React.useCallback((opacity: number) => {
    solidRef.current?.setAttribute("opacity", String(opacity))
  }, [])
  useMotionValueEvent(dashOpacity, "change", paintDash)
  useMotionValueEvent(solidOpacity, "change", paintSolid)

  const pose = React.useCallback(
    (l: number) => {
      const path = pathRef.current
      const sampled = path ? sampleRailPlanePose(path, total.current, l) : null
      if (!sampled) return
      x.set(sampled.x)
      holeRefs.current.forEach((hole) => {
        hole?.setAttribute("cx", `${sampled.x}`)
        hole?.setAttribute("cy", `${sampled.y}`)
      })
      y.set(sampled.y)
      heading.set(sampled.heading)
      filled.set(sampled.filled)
    },
    [x, y, heading, filled],
  )

  useMotionValueEvent(distance, "change", pose)

  useIsoLayoutEffect(() => {
    const list = listRef.current
    if (!list || !items.length) return
    let active = true

    const measure = () => {
      if (!active || list.offsetHeight <= 0) return
      const nodes: RailTocPoint[] = []
      for (let i = 0; i < items.length; i++) {
        const row = rowRefs.current[i]
        const item = items[i]
        // A missing or collapsed row would pin later nodes to the wrong step.
        if (!row || !item || row.offsetHeight <= 0) return
        nodes.push({
          x: RAIL_X + (item.depth ?? 0) * indent,
          y: row.offsetTop + row.offsetHeight / 2,
        })
      }
      const signature = `${list.offsetWidth}x${list.offsetHeight}|${nodes.map((node) => `${node.x},${node.y}`).join(";")}`
      if (signature === signatureRef.current) return
      signatureRef.current = signature
      setGeometry({
        nodes,
        d: buildRailPath(nodes),
        width: Math.max(...nodes.map((n) => n.x)) + RAIL_X + 4,
        height: list.offsetHeight,
      })
    }

    measure()
    if (typeof ResizeObserver === "undefined") {
      return () => {
        active = false
      }
    }
    const ro = new ResizeObserver(measure)
    ro.observe(list)
    if (typeof document !== "undefined") {
      document.fonts?.ready.then(measure).catch(() => {})
    }
    return () => {
      active = false
      ro.disconnect()
    }
  }, [items, indent])

  useIsoLayoutEffect(() => {
    const path = pathRef.current
    if (!path || !geometry) return
    const length = path.getTotalLength()
    total.current = length
    lengths.current = geometry.nodes.map((node) => lengthAtY(path, length, node.y))
    if (!lengths.current.length || !(length > 0)) return
    const next = activeIndex >= 0
      ? lengths.current[Math.min(activeIndex, lengths.current.length - 1)] ?? 0
      : 0
    if (!placed.current || reduceMotion) {
      placed.current = true
      target.jump(next)
      travel.jump(next)
      pose(next)
      turn.jump(heading.get())
      return
    }
    const current = travel.get()
    const clamped = Math.min(length, Math.max(0, current))
    if (clamped !== current) {
      travel.jump(clamped)
    }
    pose(distance.get())
    if (target.get() !== next) {
      target.set(next)
    } else if (clamped !== current && travel.get() !== next) {
      // travel.jump stopped an in-flight spring while target stayed unchanged; resume toward next.
      travel.set(next)
    }
  }, [activeIndex, distance, geometry, heading, pose, reduceMotion, target, travel, turn])

  if (items.length === 0) return null

  // Green is all-or-nothing: the whole track and the arrow, only when every step is done.
  // A same-width solid line sits on the dashed one and they crossfade. strokeDasharray
  // stays "2 5" on the dashed layer so the pattern never swaps in place.

  const railColor =
    "[--rail:color-mix(in_oklab,var(--foreground)_45%,var(--background))]"

  return (
    <section
      data-slot="rail-toc"
      aria-labelledby={showTitle ? titleId : undefined}
      aria-label={showTitle ? undefined : title}
      data-rail-complete={allComplete ? "true" : "false"}
      data-rail-solid-motion={solidTween ? "tween" : "instant"}
      className={cn("w-max text-sm", railColor, className)}
      {...props}
    >
      {liveSummary ? (
        <p className="sr-only" aria-live="polite">{liveSummary}</p>
      ) : null}
      {showTitle ? (
        <p
          id={titleId}
          data-slot="rail-toc-title"
          className="mb-3 flex items-center gap-2 font-medium text-foreground/70"
        >
          <svg
            viewBox="0 0 16 16"
            className="-ml-0.5 h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            aria-hidden
          >
            <path d="M2 4h12M2 8h8M2 12h10" />
          </svg>
          {title}
        </p>
      ) : null}

      <ul ref={listRef} data-slot="rail-toc-list" className="relative">
        {geometry && (
          <svg
            className="pointer-events-none absolute left-0 top-0 overflow-visible"
            width={geometry.width}
            height={geometry.height}
            aria-hidden
          >
            <linearGradient
              id={`${maskId}-fade`}
              gradientUnits="userSpaceOnUse"
              x1={0}
              y1={0}
              x2={0}
              y2={(geometry.nodes[0]?.y ?? 4) - 4}
            >
              <stop offset="0" stopColor="black" />
              <stop offset="1" stopColor="white" />
            </linearGradient>
            <mask
              id={maskId}
              maskUnits="userSpaceOnUse"
              x={-8}
              y={-8}
              width={geometry.width + 16}
              height={geometry.height + 16}
            >
              <rect
                x={-8}
                y={-8}
                width={geometry.width + 16}
                height={geometry.height + 16}
                fill={`url(#${maskId}-fade)`}
              />
              {geometry.nodes.map((node, i) => (
                <circle key={i} cx={node.x} cy={node.y} r={4} fill="black" />
              ))}
              <circle
                ref={(el) => {
                  holeRefs.current[0] = el
                }}
                r={PLANE_HOLE}
                fill="black"
              />
            </mask>
            <mask
              id={`${maskId}-nodes`}
              maskUnits="userSpaceOnUse"
              x={-8}
              y={-8}
              width={geometry.width + 16}
              height={geometry.height + 16}
            >
              <rect
                x={-8}
                y={-8}
                width={geometry.width + 16}
                height={geometry.height + 16}
                fill="white"
              />
              <circle
                ref={(el) => {
                  holeRefs.current[1] = el
                }}
                r={PLANE_HOLE}
                fill="black"
              />
            </mask>
            <g mask={`url(#${maskId})`}>
              <path
                ref={pathRef}
                d={geometry.d}
                fill="none"
                data-rail-track=""
                strokeWidth="1.25"
                strokeDasharray="2 5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="stroke-foreground/25"
                opacity={dashOpacity.get()}
              />
              <g ref={progressRef} data-rail-progress="" opacity={dashOpacity.get()}>
                <motion.path
                  d={geometry.d}
                  fill="none"
                  strokeWidth="1.25"
                  stroke="var(--rail)"
                  strokeLinejoin="round"
                  style={{ pathLength: filled }}
                />
              </g>
              <path
                ref={solidRef}
                d={geometry.d}
                fill="none"
                data-rail-solid=""
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="stroke-success"
                opacity={solidOpacity.get()}
              />
            </g>
            <g mask={`url(#${maskId}-nodes)`}>
              {geometry.nodes.map((node, i) => {
                const status = items[i]?.status
                const stopped = status === "interrupted"
                return (
                  <circle
                    key={items[i]?.id ?? i}
                    cx={node.x}
                    cy={node.y}
                    r={3.25}
                    strokeWidth="1.25"
                    data-task-node={status}
                    className={cn(
                      "fill-transparent transition-[stroke] duration-200 motion-reduce:transition-none",
                      stopped ? "stroke-destructive" : "stroke-foreground/30",
                    )}
                  />
                )
              })}
            </g>
          </svg>
        )}

        {geometry && (
          <motion.div
            data-slot="rail-toc-plane"
            className={cn(
              "pointer-events-none absolute left-0 top-0 -ml-2 -mt-2 h-4 w-4 transition-colors duration-[250ms] ease-out motion-reduce:transition-none [filter:drop-shadow(0_0_2px_rgb(0_0_0/0.35))]",
              allComplete ? "text-success" : "text-foreground",
            )}
            style={{
              x,
              y,
              rotate: reduceMotion ? heading : turn,
              // The color transition is always armed so incomplete → complete eases.
              // Leaving complete snaps with the line instead of playing that fade backwards.
              transitionDuration: mountedRef.current && previousComplete.current && !allComplete ? "0s" : undefined,
            }}
            aria-hidden
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4 overflow-visible">
              <path
                d={PLANE}
                fill="currentColor"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </motion.div>
        )}

        {items.map((item, i) => {
          const isActive = i === activeIndex
          const stopped = item.status === "interrupted"
          return (
            <li
              key={item.id}
              ref={(el) => {
                rowRefs.current[i] = el
              }}
              data-task-status={item.status}
              data-task-depth={item.depth ?? 0}
            >
              <span
                aria-current={isActive ? "step" : undefined}
                className={cn(
                  "block w-full py-1.5 pr-2 text-left leading-5 whitespace-pre-wrap break-words transition-colors duration-200 motion-reduce:transition-none",
                  stopped
                    ? "line-through decoration-destructive/50 text-destructive/70"
                    : isActive
                      ? "font-medium text-foreground"
                      : "text-foreground/50",
                )}
                style={{
                  paddingLeft: RAIL_X + (item.depth ?? 0) * indent + LABEL_GAP,
                }}
              >
                {item.statusLabel ? <span className="sr-only">{item.statusLabel}. </span> : null}
                {item.label}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

export { RailToc }
export default RailToc
