import * as React from "react"
import { X, Image as ImageIcon } from "lucide-react"
import { ATTACHMENT_CARD_CLASSES, Spinner, FileTypeIcon, getFileTypeLabel } from "@craft-agent/ui"
import { cn } from "@/lib/utils"
import type { FileAttachment } from "../../../shared/types"
import { motion, useReducedMotion } from 'motion/react'

// Re-export for backward compatibility
export { FileTypeIcon, getFileTypeLabel }

interface AttachmentPreviewProps {
  attachments: FileAttachment[]
  onRemove: (index: number) => void
  disabled?: boolean
  loadingCount?: number
}

/**
 * AttachmentPreview - ChatGPT-style attachment preview strip
 *
 * Shows attached files as small bubbles above the textarea:
 * - Image thumbnails for image files (48x48px)
 * - Icon + filename for text/PDF/code files
 * - X button on hover to remove
 * - Horizontally scrollable when many files
 * - Loading placeholders while files are being read
 */
export function AttachmentPreview({ attachments, onRemove, disabled, loadingCount = 0 }: AttachmentPreviewProps) {
  const reduced = useReducedMotion()
  if (attachments.length === 0 && loadingCount === 0) return null

  return (
    <div data-testid="composer-attachment-row" className="flex items-end gap-2 border-b border-border/50 px-4 overflow-x-auto" style={{ paddingTop: 12, paddingBottom: 12 }}>
      {attachments.map((attachment, index) => (
        <motion.div layout={!reduced} key={`${attachment.path}-${index}`} className="shrink-0 max-w-full" transition={{ duration: reduced ? 0 : .3 }}>
          <AttachmentBubble attachment={attachment} onRemove={() => onRemove(index)} disabled={disabled} />
        </motion.div>
      ))}
      {/* Loading placeholders */}
      {Array.from({ length: loadingCount }).map((_, i) => (
        <LoadingBubble key={`loading-${i}`} />
      ))}
    </div>
  )
}

function LoadingBubble() {
  return (
    <div className="h-16 w-16 rounded-[8px] bg-background shadow-minimal flex items-center justify-center shrink-0">
      <Spinner className="text-muted-foreground" />
    </div>
  )
}

interface AttachmentBubbleProps {
  attachment: FileAttachment
  onRemove: () => void
  disabled?: boolean
}

function AttachmentBubble({ attachment, onRemove, disabled }: AttachmentBubbleProps) {
  const isImage = attachment.type === 'image'
  const hasThumbnail = !!attachment.thumbnailBase64
  const hasImageBase64 = isImage && attachment.base64

  // For images, use full base64; for docs, use Quick Look thumbnail
  const imageSrc = hasImageBase64
    ? `data:${attachment.mimeType};base64,${attachment.base64}`
    : hasThumbnail
      ? `data:image/png;base64,${attachment.thumbnailBase64}`
      : null

  return (
    <div className="relative group shrink-0 max-w-full select-none">
      {/* Remove button - appears on hover */}
      {!disabled && (
        <button
          onClick={onRemove}
          data-touch-reveal="true"
          className={cn(
            "absolute -top-1.5 -right-1.5 z-10",
            "h-5 w-5 rounded-full",
            "bg-muted-foreground/90 text-background",
            "flex items-center justify-center",
            "opacity-0 group-hover:opacity-100 transition-opacity",
            "hover:bg-muted-foreground"
          )}
        >
          <X className="h-3 w-3" />
        </button>
      )}

      {isImage ? (
        /* IMAGE: Square thumbnail only */
        <div
          data-attachment-card="image"
          title={attachment.name}
          className={ATTACHMENT_CARD_CLASSES.composerImage}
        >
          {imageSrc ? (
            <img src={imageSrc} alt={attachment.name} className="h-full w-full object-cover" />
          ) : (
            <div className="h-full w-full flex items-center justify-center">
              <ImageIcon className="h-5 w-5 text-muted-foreground" />
            </div>
          )}
        </div>
      ) : (
        /* DOCUMENT: Uniform fixed-size bubble with thumbnail/icon + 2-line text */
        <div
          data-attachment-card="document"
          title={attachment.name}
          className={ATTACHMENT_CARD_CLASSES.composerDocument}
        >
          {/* A4-like preview */}
          <div className="h-12 w-9 rounded-[6px] overflow-hidden bg-background shadow-minimal flex items-center justify-center shrink-0">
            {hasThumbnail ? (
              <img
                src={`data:image/png;base64,${attachment.thumbnailBase64}`}
                alt={attachment.name}
                className="h-full w-full object-cover object-top"
              />
            ) : (
              <FileTypeIcon type={attachment.type} mimeType={attachment.mimeType} fileName={attachment.name} className="h-5 w-5" />
            )}
          </div>
          {/* 2-line filename + type */}
          <div className={ATTACHMENT_CARD_CLASSES.textColumn}>
            <span className={ATTACHMENT_CARD_CLASSES.fileName} title={attachment.name}>
              {attachment.name}
            </span>
            <span className={ATTACHMENT_CARD_CLASSES.fileType}>
              {getFileTypeLabel(attachment.type, attachment.mimeType, attachment.name)}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
