import { ArtifactVersions } from '../../reliability/artifact-versions'
import { OfficePreviewService } from '../../reliability/office-preview'
import { sessionArtifactRecord, withHistoricalAnswerTitles } from '../../reliability/conversation-artifact-versions'
import { fileFingerprint } from '../../../../shared/src/agent/backend/pi/file-operation-receipts'
import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { copyFile, readFile, writeFile, unlink, mkdir, readdir, stat } from 'fs/promises'
import { isAbsolute, join, resolve, dirname, parse as parsePath } from 'path'
import { homedir } from 'os'
import { validatePathFormat } from '../../utils/path-validation'
import { randomUUID } from 'crypto'
import { MAX_ATTACHMENT_BYTES, RPC_CHANNELS, type FileAttachment, type DirectoryListingResult, type FilePathStat } from '@craft-agent/shared/protocol'
import type { StoredAttachment } from '@craft-agent/core/types'
import { HeicPreviewUnavailableError, heicCacheKey, isHeicImage, readFileAttachment, resolveImageSendPolicy, tryConvertHeicToJpeg } from '@craft-agent/shared/utils'
import { getSessionAttachmentsPath, loadSession as loadStoredSession, validateSessionId } from '@craft-agent/shared/sessions'
import { getLlmConnection, getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { storeAttachmentImage } from './attachment-image'
import { sanitizeFilename, resolveWorkspaceIdForFileAccess, validateWorkspaceFilePath } from '@craft-agent/server-core/handlers'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { requestClientOpenFileDialog } from '@craft-agent/server-core/transport'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.artifacts.OFFICE_FILES,
  RPC_CHANNELS.artifacts.OFFICE_PREVIEW,
  RPC_CHANNELS.artifacts.BODY_FEEDBACK,
  RPC_CHANNELS.artifacts.MANAGE,
  RPC_CHANNELS.artifacts.FEEDBACK,
  RPC_CHANNELS.artifacts.FEEDBACK_LIST,
  RPC_CHANNELS.artifacts.FEEDBACK_CONTEXT,
  RPC_CHANNELS.artifacts.CLEANUP,
  RPC_CHANNELS.artifacts.PREVIEW,
  RPC_CHANNELS.file.READ,
  RPC_CHANNELS.file.READ_DATA_URL,
  RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  RPC_CHANNELS.file.READ_BINARY,
  RPC_CHANNELS.file.OPEN_DIALOG,
  RPC_CHANNELS.file.READ_ATTACHMENT,
  RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT,
  RPC_CHANNELS.file.GENERATE_THUMBNAIL,
  RPC_CHANNELS.fs.SEARCH,
  RPC_CHANNELS.fs.STAT_PATH,
  RPC_CHANNELS.fs.LIST_DIRECTORY,
] as const

export function registerFilesHandlers(server: RpcServer, deps: HandlerDeps): void {
  server.handle(RPC_CHANNELS.artifacts.OFFICE_FILES, async (ctx, sessionId: string) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const session = typeof sessionId === 'string' && await deps.sessionManager.getSession(sessionId)
    if (!workspaceId || !session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.getOfficeFiles) throw new Error('Office discovery is unavailable')
    return deps.sessionManager.getOfficeFiles(sessionId)
  })
  server.handle(RPC_CHANNELS.artifacts.OFFICE_PREVIEW, async (ctx, operation: import('@craft-agent/shared/protocol').OfficePreviewOperation) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    if (!workspaceId) throw new Error('Workspace required')
    if (operation?.type === 'render') {
      if (operation.sessionId) {
        const session = await deps.sessionManager.getSession(operation.sessionId)
        if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
        if (!deps.sessionManager.officePreview) throw new Error('Office preview is unavailable')
        return deps.sessionManager.officePreview(operation, ctx.clientId)
      }
      const safePath = await validateWorkspaceFilePath(operation.path, workspaceId)
      return new OfficePreviewService().render({
        path: safePath,
        ...(operation.knownSha256 ? { knownSha256: operation.knownSha256 } : {}),
      })
    }
    const session = operation && await deps.sessionManager.getSession(operation.sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.officePreview) throw new Error('Office preview is unavailable')
    return deps.sessionManager.officePreview(operation, ctx.clientId)
  })
  server.handle(RPC_CHANNELS.artifacts.BODY_FEEDBACK, async (ctx, sessionId: string, sourceMessageId: string, annotationId: string) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const session = await deps.sessionManager.getSession(sessionId)
    if (!workspaceId || !session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.getBodyFeedbackDetails) throw new Error('Body feedback history is unavailable')
    if (typeof sourceMessageId !== 'string' || typeof annotationId !== 'string') throw new Error('Invalid feedback identity')
    return deps.sessionManager.getBodyFeedbackDetails(sessionId, sourceMessageId, annotationId)
  })
  server.handle(RPC_CHANNELS.artifacts.CLEANUP, async (ctx, sessionId: string, artifactId: string, expectedVersion: string, versionIds: string[], requestId: string) => {
    if (typeof requestId !== 'string' || !requestId.trim() || !Array.isArray(versionIds)
      || !versionIds.length || versionIds.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid cleanup request')
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    if (!workspaceId) throw new Error('Workspace required')
    const session = await deps.sessionManager.getSession(sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.cleanupArtifactVersions) throw new Error('Artifact cleanup is unavailable')
    return deps.sessionManager.cleanupArtifactVersions(sessionId, artifactId, expectedVersion, versionIds, requestId)
  })
  server.handle(RPC_CHANNELS.artifacts.FEEDBACK_CONTEXT, async (ctx, sessionId: string, artifactId: string) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const session = await deps.sessionManager.getSession(sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.getArtifactFeedbackContext) throw new Error('Feedback input declarations are unavailable')
    return deps.sessionManager.getArtifactFeedbackContext(sessionId, artifactId)
  })
  server.handle(RPC_CHANNELS.artifacts.PREVIEW, async (ctx, artifactId: string, versionId: string) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    if (!workspaceId) throw new Error('Workspace required')
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error('Workspace not found')
    const store = new ArtifactVersions(join(workspace.rootPath, 'artifacts', 'versions'), hostname(), workspaceId)
    const record = store.read(artifactId)
    await validateWorkspaceFilePath(record.path, workspaceId)
    return store.preview(artifactId, versionId)
  })
  server.handle(RPC_CHANNELS.artifacts.FEEDBACK_LIST, async (ctx, sessionId: string, artifactId: string) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const session = await deps.sessionManager.getSession(sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.listArtifactFeedback) throw new Error('Artifact feedback history is unavailable')
    return deps.sessionManager.listArtifactFeedback(sessionId, artifactId)
  })
  server.handle(RPC_CHANNELS.artifacts.FEEDBACK, async (ctx, operation: import('@craft-agent/shared/protocol').ArtifactFeedbackOperation) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const session = await deps.sessionManager.getSession(operation.sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
    if (!deps.sessionManager.artifactFeedback) throw new Error('Artifact feedback is unavailable')
    return deps.sessionManager.artifactFeedback(operation)
  })
  server.handle(RPC_CHANNELS.artifacts.MANAGE, async (ctx, operation: import('@craft-agent/shared/protocol').ArtifactOperation) => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    if (!workspaceId) throw new Error('Workspace required')
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error('Workspace not found')
    if (operation.type === 'restoreForSession') {
      const session = await deps.sessionManager.getSession(operation.sessionId)
      if (!session || session.workspaceId !== workspaceId) throw new Error('Session does not belong to this workspace')
      if (!deps.sessionManager.restoreArtifactVersionForSession) throw new Error('Artifact restoration is unavailable')
      return deps.sessionManager.restoreArtifactVersionForSession(operation.sessionId, operation.artifactId,
        operation.expectedVersion, operation.versionId)
    }
    const store = new ArtifactVersions(join(workspace.rootPath, 'artifacts', 'versions'), hostname(), workspaceId)
    const titled = (record: import('../../reliability/artifact-versions').ArtifactRecord) => {
      const sessions = new Map<string, ReturnType<typeof loadStoredSession>>()
      return withHistoricalAnswerTitles(record, (sourceRunId, versionId) => {
        const separator = sourceRunId.lastIndexOf('/')
        const sessionId = separator < 1 ? sourceRunId : sourceRunId.slice(0, separator)
        try { validateSessionId(sessionId) } catch { return undefined }
        if (!sessions.has(sessionId)) {
          try { sessions.set(sessionId, loadStoredSession(workspace.rootPath, sessionId)) }
          catch { sessions.set(sessionId, null) }
        }
        const session = sessions.get(sessionId)
        if (separator < 1) return session?.hidden && session.parentSessionId
          ? session.messages.findLast(message => message.type === 'assistant' && !message.isIntermediate && message.phase !== 'intermediate')?.content
          : undefined
        return session?.messages.find(message => message.type === 'assistant'
          && message.artifactVersions?.some(ref => ref.versionId === versionId))?.content
      })
    }
    if (operation.type === 'register') {
      if (operation.alternativePaths !== undefined && (!Array.isArray(operation.alternativePaths)
        || operation.alternativePaths.some(path => typeof path !== 'string' || !path))) throw new Error('Invalid artifact paths')
      const session = operation.sessionId ? await deps.sessionManager.getSession(operation.sessionId) : undefined
      if (operation.sessionId && (!session || session.workspaceId !== workspaceId)) throw new Error('Session does not belong to this workspace')
      if (operation.versionId && (!session || !session.messages.some(message =>
        message.artifactVersions?.some(ref => ref.versionId === operation.versionId)))) throw new Error('Version is not referenced by this session')
      let record: import('../../reliability/artifact-versions').ArtifactRecord
      if (operation.versionId) {
        const referenced = store.findByVersionId(operation.versionId)
        if (!referenced) throw new Error('Artifact version not found')
        await validateWorkspaceFilePath(referenced.path, workspaceId)
        record = store.refreshMovedRecord(referenced.id)
        await validateWorkspaceFilePath(record.path, workspaceId)
      } else {
        const paths = []
        for (const path of [operation.path, ...(operation.alternativePaths ?? [])]) paths.push(await validateWorkspaceFilePath(path, workspaceId))
        record = store.register(paths[0]!, undefined, paths.slice(1))
      }
      const titledRecord = titled(record)
      const shown = session ? sessionArtifactRecord(titledRecord, session.messages) : titledRecord
      return { ...shown, currentFileAvailable: store.hasCurrentFile(record.id) }
    }
    const record = store.read(operation.artifactId)
    if (operation.type === 'relocate') {
      const relocated = store.relocate(record.id, await validateWorkspaceFilePath(operation.path, workspaceId), operation.expectedVersion)
      // A location change also invalidates consumers retaining the old path.
      if (relocated.path !== record.path || relocated.currentVersion !== record.currentVersion) deps.sessionManager.notifyArtifactApplied?.(workspaceId)
      return relocated
    }
    if (operation.type === 'read') {
      await validateWorkspaceFilePath(record.path, workspaceId)
      const current = store.refreshMovedRecord(record.id)
      await validateWorkspaceFilePath(current.path, workspaceId)
      return { ...titled(store.reconcile(current.id)), currentFileAvailable: store.hasCurrentFile(current.id) }
    }
    await validateWorkspaceFilePath(record.path, workspaceId)
    if (operation.type === 'restore') {
      const restored = store.restore(record.id, operation.expectedVersion, operation.versionId)
      deps.sessionManager.notifyArtifactApplied?.(workspaceId)
      return restored
    }
    throw new Error('Unknown artifact operation')
  })
  // Exact lookup for generated links. Search results are ranked and capped, so
  // they cannot reliably prove that a particular file or directory exists.
  server.handle(RPC_CHANNELS.fs.STAT_PATH, async (ctx, requestedPath: string): Promise<FilePathStat | null> => {
    const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
    const safePath = await validateWorkspaceFilePath(requestedPath, workspaceId)
    try {
      const info = await stat(safePath)
      const type = info.isFile() ? 'file' : info.isDirectory() ? 'directory' : null
      return type ? { path: safePath, type } : null
    } catch (error) {
      if (error instanceof Error && 'code' in error
        && ((error as NodeJS.ErrnoException).code === 'ENOENT'
          || (error as NodeJS.ErrnoException).code === 'ENOTDIR')) {
        const workspace = workspaceId ? getWorkspaceByNameOrId(workspaceId) : undefined
        const storage = workspace && join(workspace.rootPath, 'artifacts', 'versions')
        if (!workspace || !storage || !existsSync(storage)) return null
        const store = new ArtifactVersions(storage, hostname(), workspace.id)
        const registered = store.findByPath(safePath)
        if (registered) await validateWorkspaceFilePath(registered.path, workspaceId)
        const record = registered && store.refreshMovedRecord(registered.id)
        if (!record || record.path === safePath) return null
        const currentPath = await validateWorkspaceFilePath(record.path, workspaceId)
        const currentVersion = record.versions.find(version => version.id === record.currentVersion)!
        const fingerprint = fileFingerprint(currentPath)
        if (!fingerprint || fingerprint.hash !== currentVersion.hash || fingerprint.size !== currentVersion.size) {
          throw new Error('Artifact content changed; inspect its versions before opening the relocated file')
        }
        return { path: currentPath, type: 'file' }
      }
      throw error
    }
  })

  // Read a file (with path validation to prevent traversal attacks)
  server.handle(RPC_CHANNELS.file.READ, async (ctx, path: string) => {
    try {
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      const safePath = await validateWorkspaceFilePath(path, workspaceId)
      const content = await readFile(safePath, 'utf-8')
      return content
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      // ENOENT is expected for optional config files (e.g. automations.json)
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        deps.platform.logger.debug('readFile: file not found:', path)
      } else {
        deps.platform.logger.error('readFile error:', path, message)
      }
      throw new Error(`Failed to read file: ${message}`)
    }
  })

  // Read an image file as a data URL for in-app image preview overlays.
  // Returns data:{mime};base64,{content} — used by ImagePreviewOverlay and markdown image blocks.
  server.handle(RPC_CHANNELS.file.READ_DATA_URL, async (ctx, path: string) => {
    try {
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      const safePath = await validateWorkspaceFilePath(path, workspaceId)
      const buffer = await readFile(safePath)
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''

      // Map previewable image extensions to MIME types.
      // HEIC/HEIF are transcoded to JPEG so Chromium can preview them.
      const mimeMap: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        bmp: 'image/bmp',
        ico: 'image/x-icon',
        avif: 'image/avif',
      }
      if (isHeicImage({ mimeType: mimeMap[ext], name: safePath, bytes: buffer })) {
        const jpeg = await tryConvertHeicToJpeg(buffer, undefined, heicCacheKey(safePath, buffer))
        if (!jpeg) throw new HeicPreviewUnavailableError()
        return `data:image/jpeg;base64,${jpeg.toString('base64')}`
      }
      const mime = mimeMap[ext] || 'application/octet-stream'
      const base64 = buffer.toString('base64')
      return `data:${mime};base64,${base64}`
    } catch (error) {
      if (error instanceof HeicPreviewUnavailableError) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileDataUrl error:', message)
      throw new Error(`Failed to read file as data URL: ${message}`)
    }
  })

  // Read an image file as a small preview data URL for lightweight thumbnail rendering.
  // Returns a PNG data URL resized to fit within maxSize×maxSize.
  server.handle(RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, async (ctx, path: string, maxSize = 64) => {
    try {
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      const safePath = await validateWorkspaceFilePath(path, workspaceId)
      const size = Number.isFinite(maxSize) ? Math.max(16, Math.min(256, Math.floor(maxSize))) : 64
      let source: Buffer | string = safePath
      const original = await readFile(safePath)
      if (isHeicImage({ name: safePath, bytes: original })) {
        const jpeg = await tryConvertHeicToJpeg(original, undefined, heicCacheKey(safePath, original))
        if (jpeg) source = jpeg
      }
      const preview = await deps.platform.imageProcessor.process(source, {
        resize: { width: size, height: size },
        fit: 'inside',
        format: 'png',
      })
      return `data:image/png;base64,${preview.toString('base64')}`
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFilePreviewDataUrl error:', message)
      throw new Error(`Failed to read file preview: ${message}`)
    }
  })

  // Read a file as raw binary (Uint8Array) for react-pdf.
  // The WS transport codec preserves Uint8Array payloads over JSON envelopes.
  server.handle(RPC_CHANNELS.file.READ_BINARY, async (ctx, path: string) => {
    try {
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      const safePath = await validateWorkspaceFilePath(path, workspaceId)
      const buffer = await readFile(safePath)
      // Return as Uint8Array (serializes to ArrayBuffer over IPC)
      return new Uint8Array(buffer)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileBinary error:', message)
      throw new Error(`Failed to read file as binary: ${message}`)
    }
  })

  // Open native file dialog for selecting files to attach (routed to client)
  server.handle(RPC_CHANNELS.file.OPEN_DIALOG, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        // Allow all files by default - the agent can figure out how to handle them
        { name: 'All Files', extensions: ['*'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif', 'heic', 'heif'] },
        { name: 'Documents', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'txt', 'md', 'rtf'] },
        { name: 'Code', extensions: ['js', 'ts', 'tsx', 'jsx', 'py', 'json', 'css', 'html', 'xml', 'yaml', 'yml', 'sh', 'sql', 'go', 'rs', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'swift', 'kt'] },
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  // Read file and return as FileAttachment with Quick Look thumbnail
  server.handle(RPC_CHANNELS.file.READ_ATTACHMENT, async (ctx, path: string) => {
    try {
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      const safePath = await validateWorkspaceFilePath(path, workspaceId)
      // Use shared utility that handles file type detection, encoding, etc.
      const attachment = await readFileAttachment(safePath)
      if (!attachment) return null

      let thumbSource: Buffer | string = safePath
      if (attachment.base64 && isHeicImage({ mimeType: attachment.mimeType, name: attachment.name })) {
        const original = Buffer.from(attachment.base64, 'base64')
        const jpeg = await tryConvertHeicToJpeg(original, undefined, heicCacheKey(safePath, original))
        if (jpeg) {
          attachment.base64 = jpeg.toString('base64')
          attachment.mimeType = 'image/jpeg'
          attachment.size = jpeg.length
          thumbSource = jpeg
        }
      }

      // Generate thumbnail for image preview
      // Only works for image formats the processor supports — PDFs/Office files get icon fallback
      try {
        const thumbBuffer = await deps.platform.imageProcessor.process(thumbSource, {
          resize: { width: 200, height: 200 },
          format: 'png',
        })
        ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = thumbBuffer.toString('base64')
      } catch (thumbError) {
        // Thumbnail generation failed (non-image file or corrupt) — icon fallback
        deps.platform.logger.info('Thumbnail generation failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
      }

      return attachment
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileAttachment error:', message)
      return null
    }
  })

  // Read a user-attached file (bypasses workspace-dir validation).
  // Used only by renderer draft hydration: the path was written to drafts.json by a
  // previous user-initiated OS-picker / Finder-drag attach, so the path implies consent.
  // NOT exposed to agent code — no equivalent MCP tool. Kept separate from readFileAttachment
  // on purpose to preserve the agent-facing read's narrow trust boundary.
  const USER_ATTACHMENT_MAX_BYTES = MAX_ATTACHMENT_BYTES
  server.handle(
    RPC_CHANNELS.file.READ_USER_ATTACHMENT,
    async (_ctx, path: string, options?: { includeFullBytes?: boolean }) => {
      try {
        if (!path || typeof path !== 'string' || !isAbsolute(path)) return null
        const info = await stat(path).catch(() => null)
        if (!info || !info.isFile()) return null
        if (info.size > USER_ATTACHMENT_MAX_BYTES) {
          deps.platform.logger.warn(`[readUserAttachment] file exceeds ${USER_ATTACHMENT_MAX_BYTES} bytes, skipping: ${path}`)
          return null
        }
        const includeFullBytes = options?.includeFullBytes === true
        // Local desktop drafts keep non-image attachments (including large text files)
        // path-backed so STORE_ATTACHMENT copies exact bytes directly from disk without
        // 100KB text truncation or huge renderer base64 strings. Remote workspaces must
        // receive full bytes because the remote server cannot read desktop filesystem paths.
        const attachment = readFileAttachment(path, {
          includeBinaryBase64: includeFullBytes,
          includeTextContent: false,
        })
        if (!attachment) return null
        if (includeFullBytes && attachment.type !== 'image' && !attachment.base64) {
          const rawBytes = await readFile(path)
          attachment.base64 = rawBytes.toString('base64')
        }
        if (attachment.type === 'image') {
          try {
            const thumbBuffer = await deps.platform.imageProcessor.process(path, {
              resize: { width: 200, height: 200 },
              format: 'png',
            })
            ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = thumbBuffer.toString('base64')
          } catch {
            // Non-image or corrupt — icon fallback, same as readFileAttachment
          }
        }
        return attachment
      } catch (error) {
        deps.platform.logger.error('readUserAttachment error:', error instanceof Error ? error.message : error)
        return null
      }
    },
  )

  // Generate thumbnail from base64 data (for drag-drop files where we don't have a path)
  server.handle(RPC_CHANNELS.file.GENERATE_THUMBNAIL, async (_ctx, base64: string, _mimeType: string): Promise<string | null> => {
    try {
      const buffer = Buffer.from(base64, 'base64')
      const thumbBuffer = await deps.platform.imageProcessor.process(buffer, {
        resize: { width: 200, height: 200 },
        format: 'png',
      })
      return thumbBuffer.toString('base64')
    } catch (error) {
      deps.platform.logger.info('generateThumbnail failed:', error instanceof Error ? error.message : error)
      return null
    }
  })

  // Store an attachment to disk and generate image thumbnails when applicable.
  // This is the core of the persistent file attachment system
  server.handle(RPC_CHANNELS.file.STORE_ATTACHMENT, async (ctx, sessionId: string, attachment: FileAttachment): Promise<StoredAttachment> => {
    // Track files we've written for cleanup on error
    const filesToCleanup: string[] = []

    try {
      // Reject empty or oversized files early
      if (attachment.size === 0) {
        throw new Error('Cannot attach empty file')
      }
      if (attachment.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`Attachment exceeds 200MB limit (${attachment.size} bytes)`)
      }

      // Get workspace slug from the calling window
      const workspaceId = resolveWorkspaceIdForFileAccess(ctx, deps.windowManager)
      if (!workspaceId) {
        throw new Error('Cannot determine workspace for attachment storage')
      }
      const workspace = getWorkspaceByNameOrId(workspaceId)
      if (!workspace) {
        throw new Error(`Workspace not found: ${workspaceId}`)
      }
      const workspaceRootPath = workspace.rootPath

      // SECURITY: Validate sessionId to prevent path traversal attacks
      // This must happen before using sessionId in any file path operations
      validateSessionId(sessionId)

      // Create attachments directory if it doesn't exist
      const attachmentsDir = getSessionAttachmentsPath(workspaceRootPath, sessionId)
      await mkdir(attachmentsDir, { recursive: true })

      // Generate unique ID for this attachment
      const id = randomUUID()
      const safeName = sanitizeFilename(attachment.name)
      const storedFileName = `${id}_${safeName}`
      const storedPath = join(attachmentsDir, storedFileName)

      // Track if image was resized (for return value)
      let wasResized = false
      let finalSize = attachment.size
      let resizedBase64: string | undefined
      let originalPath: string | undefined
      let originalWidth: number | undefined
      let originalHeight: number | undefined
      let sentWidth: number | undefined
      let sentHeight: number | undefined
      let outputMimeType: string | undefined

      // 1. Save the file (with image validation and resizing)
      if (attachment.base64) {
        // Images, PDFs, Office files - decode from base64
        const decoded: Buffer = Buffer.from(attachment.base64, 'base64')
        if (decoded.length > MAX_ATTACHMENT_BYTES) {
          throw new Error(`Attachment exceeds 200MB limit (${decoded.length} bytes)`)
        }
        // Validate decoded size matches expected (allow small variance for encoding overhead)
        if (Math.abs(decoded.length - attachment.size) > 100) {
          throw new Error(`Attachment corrupted: size mismatch (expected ${attachment.size}, got ${decoded.length})`)
        }

        // Images are validated and maybe downscaled. The model payload stays the
        // downscaled file; the original sibling is written only when that happens.
        if (attachment.type === 'image') {
          const storedSession = loadStoredSession(workspaceRootPath, sessionId)
          const connection = storedSession?.llmConnection
            ? getLlmConnection(storedSession.llmConnection)
            : null
          const saved = await storeAttachmentImage({
            bytes: decoded,
            mimeType: attachment.mimeType,
            declaredSize: attachment.size,
            attachmentsDir,
            storedFileName,
            processor: deps.platform.imageProcessor,
            logger: deps.platform.logger,
            policy: resolveImageSendPolicy(connection),
          })
          wasResized = saved.wasResized
          finalSize = saved.finalSize
          resizedBase64 = saved.resizedBase64
          originalPath = saved.originalPath
          originalWidth = saved.originalWidth
          originalHeight = saved.originalHeight
          sentWidth = saved.sentWidth
          sentHeight = saved.sentHeight
          outputMimeType = saved.outputMimeType
          filesToCleanup.push(...saved.writtenPaths)
        } else {
          await writeFile(storedPath, decoded)
          filesToCleanup.push(storedPath)
        }
      } else if (attachment.text) {
        // Text files - save as UTF-8
        const textBytes = Buffer.byteLength(attachment.text, 'utf-8')
        if (textBytes > MAX_ATTACHMENT_BYTES) {
          throw new Error(`Attachment exceeds 200MB limit (${textBytes} bytes)`)
        }
        finalSize = textBytes
        await writeFile(storedPath, attachment.text, 'utf-8')
        filesToCleanup.push(storedPath)
      } else if (attachment.path && isAbsolute(attachment.path)) {
        // SECURITY: Only allow path-backed disk copies for verified local Electron
        // desktop windows. Remote / headless clients must upload attachment bytes
        // over RPC so they cannot coerce the server into copying arbitrary host files.
        const isLocalDesktopWindow = ctx.webContentsId != null
          && Boolean(deps.windowManager?.getWindowByWebContentsId(ctx.webContentsId))
        if (!isLocalDesktopWindow) {
          throw new Error('Path-backed attachment storage is only available for local desktop windows')
        }
        // Path-backed local desktop attachment (avoids base64-encoding large files up to 200MB in the renderer)
        const sourceInfo = await stat(attachment.path)
        if (!sourceInfo.isFile()) {
          throw new Error('Attachment source path is not a file')
        }
        if (sourceInfo.size === 0) {
          throw new Error('Cannot attach empty file')
        }
        if (sourceInfo.size > MAX_ATTACHMENT_BYTES) {
          throw new Error(`Attachment exceeds 200MB limit (${sourceInfo.size} bytes)`)
        }
        finalSize = sourceInfo.size
        if (attachment.type === 'image') {
          const decoded = await readFile(attachment.path)
          const storedSession = loadStoredSession(workspaceRootPath, sessionId)
          const connection = storedSession?.llmConnection
            ? getLlmConnection(storedSession.llmConnection)
            : null
          const saved = await storeAttachmentImage({
            bytes: decoded,
            mimeType: attachment.mimeType,
            declaredSize: sourceInfo.size,
            attachmentsDir,
            storedFileName,
            processor: deps.platform.imageProcessor,
            logger: deps.platform.logger,
            policy: resolveImageSendPolicy(connection),
          })
          wasResized = saved.wasResized
          finalSize = saved.finalSize
          resizedBase64 = saved.resizedBase64
          originalPath = saved.originalPath
          originalWidth = saved.originalWidth
          originalHeight = saved.originalHeight
          sentWidth = saved.sentWidth
          sentHeight = saved.sentHeight
          outputMimeType = saved.outputMimeType
          filesToCleanup.push(...saved.writtenPaths)
        } else {
          await copyFile(attachment.path, storedPath)
          filesToCleanup.push(storedPath)
        }
      } else {
        throw new Error('Attachment has no content (neither base64, text, nor local path)')
      }

      // 2. Generate thumbnails for real images only. PDFs and Office files use
      // their UI icon fallback without attempting an image decode.
      let thumbnailPath: string | undefined
      let thumbnailBase64: string | undefined
      if (attachment.type === 'image') {
        const thumbFileName = `${id}_thumb.png`
        const thumbPath = join(attachmentsDir, thumbFileName)
        try {
          const pngBuffer = await deps.platform.imageProcessor.process(storedPath, {
            resize: { width: 200, height: 200 },
            format: 'png',
          })
          await writeFile(thumbPath, pngBuffer)
          thumbnailPath = thumbPath
          thumbnailBase64 = pngBuffer.toString('base64')
          filesToCleanup.push(thumbPath)
        } catch (thumbError) {
          // Corrupt or unsupported images use the standard icon fallback.
          deps.platform.logger.info('Image thumbnail generation failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
        }
      }

      // Office documents stay as the original binary. Do not eagerly generate a
      // Markdown sidecar here: it adds upload latency. The agent can read Office
      // files directly with bundled Python libraries or markitdown on demand.

      // Return StoredAttachment metadata
      // Include wasResized flag so UI can show notification
      // Include resizedBase64 so renderer uses resized image for Claude API
      return {
        id,
        type: attachment.type,
        name: attachment.name,
        mimeType: outputMimeType ?? attachment.mimeType,
        size: finalSize, // Use final size (may differ if resized)
        originalSize: wasResized ? attachment.size : undefined, // Track original if resized
        storedPath,
        thumbnailPath,
        thumbnailBase64,
        wasResized,
        resizedBase64, // Only set when wasResized=true, used for Claude API
        ...(originalPath ? { originalPath, originalWidth, originalHeight, sentWidth, sentHeight } : {}),
      }
    } catch (error) {
      // Clean up any files we've written before the error
      if (filesToCleanup.length > 0) {
        deps.platform.logger.info(`Cleaning up ${filesToCleanup.length} orphaned file(s) after storage error`)
        await Promise.all(filesToCleanup.map(f => unlink(f).catch(() => {})))
      }

      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('storeAttachment error:', message)
      throw new Error(`Failed to store attachment: ${message}`)
    }
  })

  // Filesystem search for @ mention file selection.
  // Parallel BFS walk that skips ignored directories BEFORE entering them,
  // avoiding reading node_modules/etc. contents entirely. Uses withFileTypes
  // to get entry types without separate stat calls.
  //
  // Ranking (higher first): exact name → name prefix → name contains → path
  // contains. We walk more candidates than we return so a short query does not
  // fill the budget with shallow weak matches and hide a better deeper hit.
  server.handle(RPC_CHANNELS.fs.SEARCH, async (_ctx, basePath: string, query: string) => {
    deps.platform.logger.info('[FS_SEARCH] called:', basePath, query)
    const MAX_RESULTS = 50
    // Soft cap on how many candidates to score before early-stopping the walk.
    // Higher than MAX_RESULTS so weak shallow matches can be displaced by
    // stronger deeper ones (e.g. "app.tsx" when query is "app").
    const MAX_CANDIDATES = 400
    // Limit tree breadth for very short *ASCII* queries (1–2 chars) so we don't
    // walk the entire monorepo. CJK characters are far more selective even at
    // length 1, so allow a full-depth walk for non-ASCII queries.
    const trimmedQuery = query.trim()
    const isAsciiShort = /^[\x00-\x7F]{1,2}$/.test(trimmedQuery)
    const MAX_DIRS = isAsciiShort ? 200 : 2000

    // Directories to never recurse into
    const SKIP_DIRS = new Set([
      'node_modules', '.git', '.svn', '.hg', 'dist', 'build',
      '.next', '.nuxt', '.cache', '__pycache__', 'vendor',
      '.idea', '.vscode', 'coverage', '.nyc_output', '.turbo', 'out',
    ])

    const lowerQuery = query.trim().toLowerCase()

    type Scored = {
      name: string
      path: string
      type: 'file' | 'directory'
      relativePath: string
      score: number
    }

    // Empty query: seed the @ menu with a short alphabetical listing of the
    // working directory so the popup is not blank before the user types.
    // Prefer root-level entries; if the root is sparse, walk one level deeper.
    if (!lowerQuery) {
      const DEFAULT_LIMIT = 20
      try {
        const collectLevel = async (relDir: string) => {
          const absDir = relDir ? join(basePath, relDir) : basePath
          let entries: import('fs').Dirent[] = []
          try {
            entries = await readdir(absDir, { withFileTypes: true })
          } catch {
            return [] as Scored[]
          }
          const items: Scored[] = []
          for (const entry of entries) {
            const name = entry.name
            if (name.startsWith('.') || SKIP_DIRS.has(name)) continue
            const relativePath = relDir ? `${relDir}/${name}` : name
            items.push({
              name,
              path: join(basePath, relativePath),
              type: entry.isDirectory() ? 'directory' : 'file',
              relativePath,
              score: 0,
            })
          }
          return items
        }

        let items = await collectLevel('')
        // If root is mostly empty (or only a couple of dirs), add children of
        // top-level directories so the menu has enough to show.
        if (items.length < DEFAULT_LIMIT) {
          const rootDirs = items.filter(i => i.type === 'directory').slice(0, 8)
          const nested = await Promise.all(rootDirs.map(d => collectLevel(d.relativePath)))
          items = items.concat(nested.flat())
        }

        items.sort((a, b) => {
          // Files first for a denser "pick a file" feel, then A–Z by name
          if (a.type !== b.type) return a.type === 'file' ? -1 : 1
          return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
        })

        const results = items.slice(0, DEFAULT_LIMIT).map(({ score: _score, ...rest }) => rest)
        deps.platform.logger.info('[FS_SEARCH] empty-query default listing:', results.length, 'results')
        return results
      } catch (err) {
        deps.platform.logger.error('[FS_SEARCH] empty-query error:', err)
        return []
      }
    }

    /** 5 exact, 4 name-prefix, 3 name-contains, 2 path-contains, 0 no match */
    const scoreMatch = (name: string, relativePath: string): number => {
      const lowerName = name.toLowerCase()
      const lowerRelative = relativePath.toLowerCase()
      if (lowerName === lowerQuery) return 5
      if (lowerName.startsWith(lowerQuery)) return 4
      if (lowerName.includes(lowerQuery)) return 3
      if (lowerRelative.includes(lowerQuery)) return 2
      return 0
    }

    const candidates: Scored[] = []
    let dirsVisited = 0

    try {
      // BFS queue: each entry is a relative path prefix ('' for root)
      let queue = ['']

      while (queue.length > 0 && candidates.length < MAX_CANDIDATES && dirsVisited < MAX_DIRS) {
        // Process current level: read all directories in parallel
        const nextQueue: string[] = []

        const dirResults = await Promise.all(
          queue.map(async (relDir) => {
            const absDir = relDir ? join(basePath, relDir) : basePath
            try {
              return { relDir, entries: await readdir(absDir, { withFileTypes: true }) }
            } catch {
              // Skip dirs we can't read (permissions, broken symlinks, etc.)
              return { relDir, entries: [] as import('fs').Dirent[] }
            }
          })
        )

        for (const { relDir, entries } of dirResults) {
          if (candidates.length >= MAX_CANDIDATES || dirsVisited >= MAX_DIRS) break
          dirsVisited++

          for (const entry of entries) {
            if (candidates.length >= MAX_CANDIDATES) break

            const name = entry.name
            // Skip hidden files/dirs and ignored directories
            if (name.startsWith('.') || SKIP_DIRS.has(name)) continue

            const relativePath = relDir ? `${relDir}/${name}` : name
            const isDir = entry.isDirectory()

            // Queue subdirectories for next BFS level
            if (isDir) {
              nextQueue.push(relativePath)
            }

            const score = scoreMatch(name, relativePath)
            if (score > 0) {
              candidates.push({
                name,
                path: join(basePath, relativePath),
                type: isDir ? 'directory' : 'file',
                relativePath,
                score,
              })
            }
          }
        }

        queue = nextQueue
      }

      // Prefer stronger matches, then shorter names, then files over dirs of equal score
      candidates.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        if (a.name.length !== b.name.length) return a.name.length - b.name.length
        if (a.type !== b.type) return a.type === 'file' ? -1 : 1
        return a.name.localeCompare(b.name)
      })

      const results = candidates.slice(0, MAX_RESULTS).map(({ score: _score, ...rest }) => rest)

      deps.platform.logger.info('[FS_SEARCH] returning', results.length, 'results of', candidates.length, 'candidates')
      return results
    } catch (err) {
      deps.platform.logger.error('[FS_SEARCH] error:', err)
      return []
    }
  })

  // List directories in a given path (for remote directory browsing).
  // Returns only directories (not files) — this is a folder picker.
  server.handle(RPC_CHANNELS.fs.LIST_DIRECTORY, async (_ctx, dirPath: string) => {
    // Resolve ~ to server's home directory (thin clients don't know the server's home)
    if (dirPath === '~' || dirPath.startsWith('~/')) {
      dirPath = dirPath === '~' ? homedir() : join(homedir(), dirPath.slice(2))
    }

    // Reject cross-platform and relative paths before resolve() can concatenate with cwd
    const pathCheck = validatePathFormat(dirPath)
    if (!pathCheck.valid) {
      throw new Error(pathCheck.reason!)
    }

    // Normalize (collapses .. segments, trailing slashes, etc.)
    const resolved = resolve(dirPath)

    // Read entries, filter to directories
    const raw = await readdir(resolved, { withFileTypes: true })

    const entries: Array<{ name: string; path: string; isSymlink: boolean }> = []
    for (const entry of raw) {
      const fullPath = join(resolved, entry.name)
      const isSymlink = entry.isSymbolicLink()

      if (entry.isDirectory()) {
        entries.push({ name: entry.name, path: fullPath, isSymlink: false })
      } else if (isSymlink) {
        // Follow symlink — check if target is a directory
        try {
          const target = await stat(fullPath)
          if (target.isDirectory()) {
            entries.push({ name: entry.name, path: fullPath, isSymlink: true })
          }
        } catch {
          // Broken symlink — skip silently
        }
      }
    }

    // Sort alphabetically (case-insensitive), cap at 500
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    const totalEntries = entries.length
    const truncated = totalEntries > 500
    if (truncated) entries.length = 500

    // Compute parent path
    const parentPath = resolved === parsePath(resolved).root ? null : dirname(resolved)

    // Compute breadcrumbs server-side
    const breadcrumbs: Array<{ name: string; path: string }> = []
    let current = resolved
    while (true) {
      const parsed = parsePath(current)
      const name = parsed.base || parsed.root
      breadcrumbs.unshift({ name, path: current })
      if (current === parsed.root) break
      current = dirname(current)
    }

    return {
      currentPath: resolved,
      parentPath,
      breadcrumbs,
      platform: process.platform as DirectoryListingResult['platform'],
      truncated,
      totalEntries,
      entries,
    } satisfies DirectoryListingResult
  })
}
