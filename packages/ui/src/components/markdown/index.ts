/**
 * Markdown component exports for @craft-agent/ui
 */

export { Markdown, MemoizedMarkdown, type MarkdownProps, type RenderMode, type DisablablePreviewBlock } from './Markdown'
export { CodeBlock, InlineCode, type CodeBlockProps } from './CodeBlock'
export { preprocessLinks, detectLinks, hasLinks, isFilePathTarget } from './linkify'
export {
  resolveMarkdownLinkTarget,
  classifyMarkdownLinkTarget,
  classifyLocalPathTarget,
  decodeFilePath,
  type ResolvedMarkdownLinkTarget,
  type LocalPathTargetClassification,
} from './link-target'
export { CollapsibleSection } from './CollapsibleSection'
export { CollapsibleMarkdownProvider, useCollapsibleMarkdown } from './CollapsibleMarkdownContext'
export { MarkdownDatatableBlock, type MarkdownDatatableBlockProps } from './MarkdownDatatableBlock'
export { MarkdownSpreadsheetBlock, type MarkdownSpreadsheetBlockProps } from './MarkdownSpreadsheetBlock'
export { MarkdownImage, type MarkdownImageProps } from './MarkdownImage'
export { MarkdownImageBlock, type MarkdownImageBlockProps } from './MarkdownImageBlock'
export {
  resolveMarkdownImageSource,
  type MarkdownImageSource,
} from './markdown-image-source'
export { MarkdownDocBlock, type MarkdownDocBlockProps } from './MarkdownDocBlock'
export {
  MarkdownHtmlBlock,
  DeliveredArtifactPathsProvider,
  type MarkdownHtmlBlockProps,
} from './MarkdownHtmlBlock'
export {
  parseMarkdownPreviewSpec,
  normalizePreviewItems,
  isHtmlPreviewCoveredByArtifacts,
  type MarkdownPreviewItem,
  type MarkdownPreviewSpec,
} from './markdown-preview-helpers'
export { promoteBarePreviewBlocks } from './promote-preview-blocks'
export { ImageCardStack, type ImageCardStackProps, type ImageCardStackItem } from './ImageCardStack'
export { TiptapMarkdownEditor, type TiptapMarkdownEditorProps, type MarkdownEngine } from './TiptapMarkdownEditor'
