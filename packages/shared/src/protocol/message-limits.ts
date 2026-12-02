/**
 * How big one RPC message may be, and what that means for attachments.
 *
 * The WebSocket server closes the connection on a message over its limit, and
 * the client then fails every pending request with "Connection lost". Node's
 * `ws` (Electron) is configured with NODE_WS_MAX_MESSAGE_BYTES; Bun's `ws`
 * replacement (headless server, WebUI) ignores `maxPayload` and stops at
 * 16 MiB (verified on Bun 1.3.10). The server advertises its limit in
 * `handshake_ack.maxMessageBytes`, and the composer checks attachments
 * against it before sending.
 *
 * Browser-safe: no Node imports.
 */

/** Desktop attachment size cap: 200 MiB (matches binary MB reported by Windows/OS file managers). */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024
/** Sized to carry a base64-encoded 200 MiB attachment (~267 MiB) plus metadata overhead. */
export const NODE_WS_MAX_MESSAGE_BYTES = 300 * 1024 * 1024
export const BUN_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
/** Assumed for a server that does not advertise its limit (older versions): the smaller one. */
export const DEFAULT_MAX_MESSAGE_BYTES = BUN_WS_MAX_MESSAGE_BYTES

/** The message limit of the runtime this code runs in (used by the server). */
export function runtimeMaxMessageBytes(): number {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
    ? BUN_WS_MAX_MESSAGE_BYTES
    : NODE_WS_MAX_MESSAGE_BYTES
}

/**
 * Images over this size are resized before they are sent (`storeAttachment`,
 * Claude API image limit); must equal IMAGE_LIMITS.MAX_SIZE in utils/files.ts
 * (Node-only, so not imported here; a test pins the two together).
 */
export const MAX_SENT_IMAGE_BYTES = 5 * 1024 * 1024

/**
 * Raw attachment bytes one message can carry. Capped at MAX_ATTACHMENT_BYTES
 * (200 MB) on desktop, and 70% of the WebSocket message limit on smaller
 * runtimes (e.g. Bun's 16 MiB frame cap) to leave room for base64 + metadata.
 */
export function maxAttachmentBytes(maxMessageBytes: number): number {
  return Math.min(MAX_ATTACHMENT_BYTES, Math.floor(maxMessageBytes * 0.7))
}

export interface AttachmentSizeInput {
  name: string
  size: number
  type?: string
}

export type AttachmentSizeProblem =
  | { kind: 'file'; name: string; size: number; limit: number }
  | { kind: 'total'; size: number; limit: number }

/**
 * Whether these attachments can be sent in one message to a server with this
 * limit. Every file must fit on its own (it is uploaded in one call), and
 * together they must fit (they are sent in one call); images count at most
 * their resized size.
 */
export function checkAttachmentSizes(
  attachments: readonly AttachmentSizeInput[],
  maxMessageBytes: number,
): AttachmentSizeProblem | null {
  const limit = maxAttachmentBytes(maxMessageBytes)
  const tooBig = attachments.find(attachment => attachment.size > limit)
  if (tooBig) return { kind: 'file', name: tooBig.name, size: tooBig.size, limit }
  const total = attachments.reduce(
    (sum, attachment) => sum + (attachment.type === 'image' ? Math.min(attachment.size, MAX_SENT_IMAGE_BYTES) : attachment.size),
    0,
  )
  return total > limit ? { kind: 'total', size: total, limit } : null
}

/** UTF-8 size without allocating a second copy of a large frame. */
export function utf8ByteLength(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xD800 && code <= 0xDBFF) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

/** "59.7 MB" style size for messages about attachment limits (1 MB = 1,000,000 bytes, as in Finder). */
export function formatAttachmentBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`
  return `${bytes} B`
}

/** Human-readable cap label: renders the 200 MiB desktop cap cleanly as "200MB". */
export function formatAttachmentLimit(limitBytes: number): string {
  if (limitBytes === MAX_ATTACHMENT_BYTES) return '200MB'
  return formatAttachmentBytes(limitBytes)
}
