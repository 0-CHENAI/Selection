import {
  checkAttachmentSizes,
  DEFAULT_MAX_MESSAGE_BYTES,
  formatAttachmentBytes,
  formatAttachmentLimit,
  type AttachmentSizeInput,
  type AttachmentSizeProblem,
} from '@craft-agent/shared/protocol'
import { alertNotice } from '@/lib/confirmation'
type Translate = (key: string, defaultValue: string, options?: Record<string, unknown>) => string

export function currentMaxMessageBytes(): number {
  const advertised = window.electronAPI?.getMaxMessageBytes?.()
  return typeof advertised === 'number' && advertised > 0 ? advertised : DEFAULT_MAX_MESSAGE_BYTES
}

export function attachmentSizeInput(file: { name: string; size: number; type?: string; mimeType?: string }): AttachmentSizeInput {
  const mime = file.mimeType || (file.type?.includes('/') ? file.type : '')
  const isImage = file.type === 'image' || mime.startsWith('image/')
  return { name: file.name, size: file.size, ...(isImage ? { type: 'image' } : {}) }
}

export function findAttachmentSizeProblem(
  files: readonly { name: string; size: number; type?: string; mimeType?: string }[],
): AttachmentSizeProblem | null {
  return checkAttachmentSizes(files.map(attachmentSizeInput), currentMaxMessageBytes())
}

export function formatAttachmentSizeProblem(problem: AttachmentSizeProblem, t: Translate): string {
  const limit = formatAttachmentLimit(problem.limit)
  if (problem.kind === 'file') {
    return t('chat.attachmentFileTooLarge', 'Attachments must be <{{limit}}', {
      name: problem.name,
      size: formatAttachmentBytes(problem.size),
      limit,
    })
  }
  return t('chat.attachmentsTotalTooLarge', 'Total attachments must be <{{limit}}', {
    size: formatAttachmentBytes(problem.size),
    limit,
  })
}

export function showAttachmentSizeAlert(problem: AttachmentSizeProblem, t: Translate): void {
  const message = formatAttachmentSizeProblem(problem, t)
  const detail = problem.kind === 'file'
    ? `${problem.name} (${formatAttachmentBytes(problem.size)})`
    : formatAttachmentBytes(problem.size)
  void alertNotice(message, {
    title: t('chat.attachmentTooLargeTitle', 'Attachment Too Large'),
    detail,
    confirmLabel: t('common.ok', 'OK'),
    warning: true,
    destructive: false,
  })
}
