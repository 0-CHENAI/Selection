import type { OfficeKitPreviewRenderRequest, OfficeKitPreviewResult } from './office-kit'

export interface ArtifactVersion {
  ordinal?: number; id: string; hash: string; size: number; createdAt: number; sourceRunId?: string; restoredFrom?: string; summary?: string; summaryOrigin?: 'assistant'
}
export interface BodyFeedbackRevision {
  requestMessageId: string; createdAt: number; instruction: string; sourceContentHash?: string; original?: string
  result?: { messageId: string; content: string; salvaged: boolean }
  userResolvedAt?: number
}
export interface ManagedArtifact {
  version: 1; id: string; hostId: string; workspaceId: string; path: string; currentVersion: string; versions: ArtifactVersion[]
  currentFileAvailable?: boolean
}
export type ArtifactOperation =
  | { type: 'register'; path: string; alternativePaths?: string[]; sessionId?: string; versionId?: string }
  | { type: 'read'; artifactId: string }
  | { type: 'restore'; artifactId: string; expectedVersion: string; versionId: string }
  | { type: 'restoreForSession'; sessionId: string; artifactId: string; expectedVersion: string; versionId: string }
  | { type: 'relocate'; artifactId: string; path: string; expectedVersion: string }
export interface ArtifactFeedback {
  officeSelection?: OfficeSelection
  revision?: number
  /** Stable receipt owner; inline NORM revisions share a session but not an execution. */
  executionId?: string
  version: 1; id: string; sessionId: string; artifactId: string; baseVersion: string; instruction: string
  validationInputs?: string[]
  anchor?: { hash: string; start: number; end: number; text: string }
  status: 'queued' | 'running' | 'validating' | 'applied' | 'conflict' | 'failed' | 'cancelled'
  createdAt: number; updatedAt: number; childSessionId?: string; appliedVersion?: string
  validation?: string[]; error?: string; userResolved?: boolean
}
export type ArtifactFeedbackOperation =
  | { type: 'create'; sessionId: string; requestId: string; artifactId: string; baseVersion: string; instruction: string; validationRoot?: string; validationInputs?: string[]; anchor?: ArtifactFeedback['anchor']; officeSelection?: OfficeSelection }
  | { type: 'get'; sessionId: string; feedbackId: string }
  | { type: 'resolve'; sessionId: string; feedbackId: string }
  | { type: 'cancel'; sessionId: string; feedbackId: string }

/** Host-captured, immutable Office targets. Never use the transient `selected` path to edit. */
export interface OfficeSelection {
  previewId: string; artifactId: string; baseVersion: string; hash: string; path: string
  elements: Array<{ path: string; type: string; summary: string; digest: string }>
}
export type OfficePreviewOperation =
  /** Wave 0 lightweight read-only Office -> PDF modal preview render request. */
  | ({ type: 'render'; sessionId: string } & Omit<OfficeKitPreviewRenderRequest, 'sessionId'>)
  | { type: 'open'; sessionId: string; path: string; previewId?: string }
  /** Copy a bundled Word / Excel case sample to a private read-only file. Returns its path for `open`. */
  | { type: 'prepareCase'; sessionId: string; caseId: string }
  | { type: 'select'; sessionId: string; previewId: string; paths: string[] }
  | { type: 'capture' | 'heartbeat' | 'refresh' | 'suspend' | 'close'; sessionId: string; previewId: string }
/** Preview scope for the empty Office home, which has no chat yet. Only case samples open there. */
export const OFFICE_CASE_PREVIEW_SESSION = '@office-case'
export const OFFICE_PREVIEW_MAX_OPEN = 5
export const OFFICE_PREVIEW_IDLE_TTL_MS = 6 * 60 * 60 * 1000
export const OFFICE_PREVIEW_MAX_SELECTION = 256
export interface OfficePreviewResult extends Partial<Omit<OfficeKitPreviewResult, 'path'>> {
  previewId: string; artifactId: string; baseVersion: string; path: string
  html?: string; selection?: OfficeSelection
  isDraft?: boolean
  /** Bundled case sample: view only. */
  readOnly?: boolean
}
