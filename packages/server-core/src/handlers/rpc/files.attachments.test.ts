import { describe, expect, test, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS, type FileAttachment } from '@craft-agent/shared/protocol'
import type { StoredAttachment } from '@craft-agent/core/types'
import { registerFilesHandlers } from './files'
import type { HandlerFn, RequestContext, RpcServer } from '../../transport'
import type { HandlerDeps } from '../handler-deps'

function setupFilesRpc(depsOverrides: Partial<HandlerDeps> = {}) {
  const handlers = new Map<string, HandlerFn>()
  const server = {
    handle(channel: string, handler: HandlerFn) {
      handlers.set(channel, handler)
    },
  } as RpcServer
  const deps = {
    sessionManager: {},
    platform: {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      imageProcessor: { process: async () => Buffer.from('') },
    },
    ...depsOverrides,
  } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)
  return {
    readUserAttachment: handlers.get(RPC_CHANNELS.file.READ_USER_ATTACHMENT)!,
    storeAttachment: handlers.get(RPC_CHANNELS.file.STORE_ATTACHMENT)!,
  }
}

describe('attachment RPC security and large-file round-trip', () => {
  test('STORE_ATTACHMENT rejects path-only attachments from remote or headless clients', async () => {
    const root = mkdtempSync(join(tmpdir(), 'attachment-rpc-sec-'))
    const workspace = { id: 'ws-remote', rootPath: root, name: 'Remote Workspace' }
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(workspace as never)
    try {
      const secretFile = join(root, 'outside-secret.txt')
      writeFileSync(secretFile, 'top-secret-host-data', 'utf-8')

      // Headless / remote server (no windowManager)
      const headless = setupFilesRpc()
      const pathOnlyAttachment: FileAttachment = {
        type: 'text',
        path: secretFile,
        name: 'outside-secret.txt',
        mimeType: 'text/plain',
        size: 20,
      }
      await expect(
        headless.storeAttachment(
          { clientId: 'remote-client', workspaceId: workspace.id, webContentsId: null } as RequestContext,
          'session-1',
          pathOnlyAttachment,
        ),
      ).rejects.toThrow('Path-backed attachment storage is only available for local desktop windows')

      // Even if windowManager exists, an unregistered webContentsId is rejected
      const desktop = setupFilesRpc({
        windowManager: {
          getWorkspaceForWindow: () => workspace.id,
          getWindowByWebContentsId: (id: number) => (id === 42 ? {} : null),
          updateWindowWorkspace: () => true,
        } as never,
      })
      await expect(
        desktop.storeAttachment(
          { clientId: 'spoof-client', workspaceId: workspace.id, webContentsId: 999 } as RequestContext,
          'session-1',
          pathOnlyAttachment,
        ),
      ).rejects.toThrow('Path-backed attachment storage is only available for local desktop windows')
    } finally {
      lookup.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('local draft hydration + STORE_ATTACHMENT preserves full bytes of large text files without 100KB truncation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'attachment-rpc-local-text-'))
    const workspace = { id: 'ws-local', rootPath: root, name: 'Local Workspace' }
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(workspace as never)
    try {
      const sourcePath = join(root, 'large-log.txt')
      const fullText = `${'0123456789abcdef\n'.repeat(8000)}END-MARKER\n`
      expect(Buffer.byteLength(fullText, 'utf-8')).toBeGreaterThan(100 * 1024)
      writeFileSync(sourcePath, fullText, 'utf-8')

      const desktop = setupFilesRpc({
        windowManager: {
          getWorkspaceForWindow: (id: number) => (id === 7 ? workspace.id : null),
          getWindowByWebContentsId: (id: number) => (id === 7 ? {} : null),
          updateWindowWorkspace: () => true,
        } as never,
      })

      const ctx: RequestContext = { clientId: 'local-win', workspaceId: workspace.id, webContentsId: 7 }
      const hydrated = (await desktop.readUserAttachment(ctx, sourcePath)) as FileAttachment | null
      expect(hydrated).not.toBeNull()
      expect(hydrated!.type).toBe('text')
      expect(hydrated!.path).toBe(sourcePath)
      expect(hydrated!.text).toBeUndefined()
      expect(hydrated!.base64).toBeUndefined()

      const stored = (await desktop.storeAttachment(ctx, 'session-local', hydrated!)) as StoredAttachment
      expect(stored.size).toBe(Buffer.byteLength(fullText, 'utf-8'))
      const storedContent = readFileSync(stored.storedPath, 'utf-8')
      expect(storedContent).toBe(fullText)
    } finally {
      lookup.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('remote draft hydration includes full bytes so remote STORE_ATTACHMENT stores PDF and large text files intact', async () => {
    const localDir = mkdtempSync(join(tmpdir(), 'attachment-rpc-client-fs-'))
    const remoteRoot = mkdtempSync(join(tmpdir(), 'attachment-rpc-remote-ws-'))
    const remoteWorkspace = { id: 'ws-remote-2', rootPath: remoteRoot, name: 'Remote Workspace 2' }
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(remoteWorkspace as never)
    try {
      const pdfPath = join(localDir, 'report.pdf')
      const pdfBytes = Buffer.from('%PDF-1.7\nfake-binary-pdf-payload-1234567890')
      writeFileSync(pdfPath, pdfBytes)

      const textPath = join(localDir, 'build.txt')
      const largeText = `${'line-of-log-output\n'.repeat(7000)}FINAL-LINE\n`
      writeFileSync(textPath, largeText, 'utf-8')

      // Local Electron server hydrates drafts from the desktop filesystem with includeFullBytes=true
      const localRpc = setupFilesRpc()
      // Remote headless server stores attachments without local windowManager
      const remoteRpc = setupFilesRpc()
      const remoteCtx: RequestContext = { clientId: 'remote-electron', workspaceId: remoteWorkspace.id, webContentsId: null }

      const hydratedPdf = (await localRpc.readUserAttachment(
        { clientId: 'local-electron', workspaceId: null, webContentsId: 1 } as RequestContext,
        pdfPath,
        { includeFullBytes: true },
      )) as FileAttachment | null
      expect(hydratedPdf).not.toBeNull()
      expect(hydratedPdf!.base64).toBe(pdfBytes.toString('base64'))

      const storedPdf = (await remoteRpc.storeAttachment(remoteCtx, 'session-remote', hydratedPdf!)) as StoredAttachment
      expect(readFileSync(storedPdf.storedPath)).toEqual(pdfBytes)

      const hydratedText = (await localRpc.readUserAttachment(
        { clientId: 'local-electron', workspaceId: null, webContentsId: 1 } as RequestContext,
        textPath,
        { includeFullBytes: true },
      )) as FileAttachment | null
      expect(hydratedText).not.toBeNull()
      expect(hydratedText!.text).toBeUndefined()
      expect(hydratedText!.base64).toBe(Buffer.from(largeText, 'utf-8').toString('base64'))

      const storedText = (await remoteRpc.storeAttachment(remoteCtx, 'session-remote', hydratedText!)) as StoredAttachment
      expect(storedText.size).toBe(Buffer.byteLength(largeText, 'utf-8'))
      expect(readFileSync(storedText.storedPath, 'utf-8')).toBe(largeText)
    } finally {
      lookup.mockRestore()
      rmSync(localDir, { recursive: true, force: true })
      rmSync(remoteRoot, { recursive: true, force: true })
    }
  })
})
