import type { Turn } from '@craft-agent/ui'
import { isCancelledTurnMarker } from '@craft-agent/shared/sessions/cancelled-turn'

/** Format elapsed time: "45s" under a minute, "1:02" for 1+ minutes. */
export function formatWorkElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`
}

/** Fixed tabular slot so 9s → 10s and 59s → 1:00 never shift the header. */
export const WORK_ELAPSED_SLOT_CLASS = 'ml-1 inline-block w-[5ch] shrink-0 tabular-nums text-muted-foreground/60'

/** Keep elapsed time next to the status copy instead of consuming the whole row. */
export const WORK_STATUS_CONTENT_CLASS = 'flex h-5 min-w-0 items-center'
export const WORK_STATUS_LABEL_CLASS = 'relative grid h-5 min-w-0'

/**
 * Collapsed TurnCard work header is h-8. Reserve that row in the tail
 * processing indicator so the first assistant card does not jump.
 */
export const TAIL_WORK_CHROME_RESERVE_CLASS = 'h-8 shrink-0'

export interface WorkTiming {
  startTime: number
  endTime: number
  outcome: 'completed' | 'cancelled' | 'failed'
  /** Backend execution clock, independent of the original user message time. */
  recorded?: boolean
}

/** One status above the last assistant card of each user request. */
export function getWorkTimings(
  turns: Turn[],
  completedRun?: { startedAt: number; completedAt: number },
  currentRun?: { startedAt: number },
): Map<number, WorkTiming> {
  const timings = new Map<number, WorkTiming>()
  let startTime: number | undefined
  let statusIndex = -1
  let endTime = 0
  let outcome: WorkTiming['outcome'] = 'completed'
  const save = (nextRequestAt = Infinity) => {
    if (statusIndex >= 0 && startTime !== undefined) {
      const recorded = completedRun
        && completedRun.startedAt >= startTime
        && completedRun.startedAt < nextRequestAt
        // A new attempt on the same prompt must not inherit the old usage.
        // Compare execution clocks, not renderer receipt/reveal timestamps.
        && !(currentRun && currentRun.startedAt >= startTime
          && currentRun.startedAt < nextRequestAt
          && currentRun.startedAt > completedRun.startedAt)
      timings.set(statusIndex, recorded
        ? { startTime: completedRun.startedAt, endTime: completedRun.completedAt, outcome, recorded: true }
        : { startTime, endTime, outcome })
    }
  }
  turns.forEach((turn, index) => {
    if (turn.type === 'user') {
      save(turn.timestamp)
      startTime = turn.timestamp
      statusIndex = -1
      endTime = turn.timestamp
      outcome = 'completed'
    } else if (turn.type === 'assistant') {
      startTime ??= turn.timestamp
      statusIndex = index
      // A later assistant turn can recover from an earlier error.
      outcome = 'completed'
      endTime = Math.max(endTime, turn.timestamp, turn.response?.timestamp ?? 0,
        turn.response?.completedRevealStartTime ?? 0)
      for (const activity of turn.activities) endTime = Math.max(endTime, activity.timestamp)
    } else if (turn.type === 'system' && (turn.message.role === 'error' || isCancelledTurnMarker(turn.message))) {
      outcome = turn.message.role === 'error' ? 'failed' : 'cancelled'
      endTime = Math.max(endTime, turn.timestamp)
      // A stop before the first token still retains its elapsed work status.
      if (statusIndex < 0 && startTime !== undefined) statusIndex = index
    }
  })
  save()
  return timings
}

/** The status row belongs to the user message that opened its request. */
export function workStatusOwnsUser(turns: readonly Turn[], statusIndex: number, userId: string): boolean {
  for (let index = statusIndex; index >= 0; index--) {
    const turn = turns[index]
    if (turn?.type === 'user') return turn.message.id === userId
  }
  return false
}
