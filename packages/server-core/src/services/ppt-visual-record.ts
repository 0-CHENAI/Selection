/**
 * Host record of native visual checks. The model reads the images; this file only remembers which pages were rendered.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const VISUAL_QA_ROUND_LIMIT = 3

export interface VisualPageRecord {
  label: string
  sha256: string
}

export interface VisualRound {
  at: string
  renderer: string
  file: string
  sourceSha256?: string
  pages: VisualPageRecord[]
}

interface VisualLog {
  rounds: VisualRound[]
}

function logPath(sessionDir: string): string {
  return join(sessionDir, 'data', 'visual-qa.json')
}

function readLog(sessionDir: string): VisualLog {
  try {
    const parsed = JSON.parse(readFileSync(logPath(sessionDir), 'utf8')) as VisualLog
    return Array.isArray(parsed.rounds) ? { rounds: parsed.rounds.slice(-12) } : { rounds: [] }
  } catch {
    return { rounds: [] }
  }
}

export function recordVisualInspection(
  sessionDir: string,
  file: string,
  renderer: string,
  images: Array<{ label: string; path?: string; bytes?: Uint8Array }>,
  sourceSha256?: string,
): { rounds: number; atLimit: boolean } {
  const pages: VisualPageRecord[] = images.map(image => {
    const bytes = image.bytes ?? (image.path && existsSync(image.path) ? readFileSync(image.path) : new Uint8Array())
    return { label: image.label, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  const log = readLog(sessionDir)
  const sameFileRounds = log.rounds.filter(round => round.file === file)
  const latest = sameFileRounds[sameFileRounds.length - 1]
  // Multi-batch inspection of the same saved PPTX revision (e.g. pages 1-6 then 7-11
  // because office_render caps each call at 6 images) belongs to one visual QA round.
  const canMergeBatch = Boolean(
    sourceSha256
    && latest
    && latest.sourceSha256 === sourceSha256
    && latest.renderer === renderer
    && pages.length > 0
    && pages.every(page => !latest.pages.some(existing => existing.label === page.label)),
  )
  let rounds: number
  if (canMergeBatch && latest) {
    latest.at = new Date().toISOString()
    latest.pages.push(...pages)
    rounds = sameFileRounds.length
  } else {
    log.rounds.push({
      at: new Date().toISOString(),
      renderer,
      file,
      ...(sourceSha256 ? { sourceSha256 } : {}),
      pages,
    })
    rounds = sameFileRounds.length + 1
  }
  mkdirSync(join(sessionDir, 'data'), { recursive: true })
  writeFileSync(logPath(sessionDir), `${JSON.stringify(log, null, 2)}\n`)
  return { rounds, atLimit: rounds >= VISUAL_QA_ROUND_LIMIT }
}
