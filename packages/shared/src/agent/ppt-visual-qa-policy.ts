/**
 * @deprecated // WAVE2-DELETE
 * Thin compatibility stub retained in Wave 1 B1 solely so legacy callers in
 * `packages/server-core/src/sessions/SessionManager.ts` and
 * `packages/pi-agent-server/src/tools/read/create-read-tool.ts` compile cleanly
 * until Wave 2 A4 deletes those callers alongside this file.
 */

export { PPT_VISUAL_QA_NO_OCR_NOTE } from './ppt-visual-qa-note.ts';

/** @deprecated // WAVE2-DELETE */
export function assertPptVisualQaTool(
  _toolName: string,
  _input: unknown,
  _metadata?: { intent?: string; displayName?: string },
  _supportsImages?: boolean,
): void {
  // No-op: legacy G4 / OfficeCLI visual QA gate removed in favor of the `office` skill.
}
