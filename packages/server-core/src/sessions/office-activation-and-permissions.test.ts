import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '@craft-agent/shared/config'
import { shouldAllowToolInMode } from '@craft-agent/shared/agent/mode-manager'
import { getSessionToolProxyDefs } from '@craft-agent/shared/agent/backend/pi/session-tool-defs'
import {
  getSessionToolNames,
  OFFICE_ACTIVATION_GROUP,
  OFFICE_ACTIVATION_TOOL_NAMES,
} from '@craft-agent/session-tools-core'
import { createManagedSession, SessionManager } from './SessionManager'

type SessionManagerInternal = {
  isOfficeSkillReadPath(rawPath: unknown): boolean
  activateSkillGroup(managed: ReturnType<typeof createManagedSession>, group: string): void
  restoreActiveSkillGroupsFromHistory(managed: ReturnType<typeof createManagedSession>): void
  authorizeSessionOfficeReadPath(managed: ReturnType<typeof createManagedSession>, rawPath: string): Promise<string>
  authorizeSessionOfficeWritePath(managed: ReturnType<typeof createManagedSession>, rawPath: string): Promise<string>
}

describe('Office on-demand skill activation & safe-mode permission gating', () => {
  test('hides all 4 office tools before office skill activation and exposes them immediately after activation', () => {
    // 0-token default: neither core tool names nor Pi proxy defs include office tools
    const defaultCore = getSessionToolNames()
    const defaultProxy = new Set(getSessionToolProxyDefs().map(d => d.name))
    for (const tool of OFFICE_ACTIVATION_TOOL_NAMES) {
      expect(defaultCore.has(tool)).toBe(false)
      expect(defaultProxy.has(`mcp__session__${tool}`)).toBe(false)
      expect(defaultProxy.has(tool)).toBe(false)
    }

    // Active office skill group: all 4 tools immediately exposed
    const activeSet = new Set([OFFICE_ACTIVATION_GROUP])
    const activeCore = getSessionToolNames({ activeSkillGroups: activeSet })
    const activeProxy = new Set(getSessionToolProxyDefs({ activeSkillGroups: activeSet }).map(d => d.name))
    for (const tool of OFFICE_ACTIVATION_TOOL_NAMES) {
      expect(activeCore.has(tool)).toBe(true)
      expect(activeProxy.has(`mcp__session__${tool}`)).toBe(true)
    }
  })

  test('activates office skill group when reading apps/electron/resources/skills/office/SKILL.md (POSIX & Windows)', () => {
    const manager = new SessionManager() as unknown as SessionManagerInternal
    const synced: string[][] = []
    const managed = createManagedSession(
      { id: 'sess-office-activation' },
      { id: 'ws-act', name: 'Workspace', rootPath: tmpdir() } as never,
      { messagesLoaded: true },
    )
    managed.agent = {
      setActiveSkillGroups: (groups: ReadonlySet<string>) => synced.push(Array.from(groups)),
    } as never

    // Recognizes both POSIX and Windows skill paths, rejects unrelated files
    expect(manager.isOfficeSkillReadPath('apps/electron/resources/skills/office/SKILL.md')).toBe(true)
    expect(manager.isOfficeSkillReadPath('C:\\Users\\demo\\resources\\skills\\office\\SKILL.md')).toBe(true)
    expect(manager.isOfficeSkillReadPath('/workspace/notes/README.md')).toBe(false)

    // Before reading office skill: no active groups
    expect(managed.activeSkillGroups?.has(OFFICE_ACTIVATION_GROUP) ?? false).toBe(false)

    // Simulate reading office/SKILL.md triggering activation
    if (manager.isOfficeSkillReadPath('apps/electron/resources/skills/office/SKILL.md')) {
      manager.activateSkillGroup(managed, OFFICE_ACTIVATION_GROUP)
    }
    expect(managed.activeSkillGroups?.has(OFFICE_ACTIVATION_GROUP)).toBe(true)
    expect(synced).toEqual([[OFFICE_ACTIVATION_GROUP]])

    // Restoring from session history containing a Read of office/SKILL.md restores the group
    const reloaded = createManagedSession(
      { id: 'sess-office-restore' },
      { id: 'ws-act', name: 'Workspace', rootPath: tmpdir() } as never,
      { messagesLoaded: true },
    )
    reloaded.messages = [
      {
        id: 't1',
        role: 'tool',
        content: '',
        timestamp: 1,
        toolName: 'Read',
        toolInput: { file_path: 'C:\\app\\resources\\skills\\office\\SKILL.md' },
      },
    ]
    manager.restoreActiveSkillGroupsFromHistory(reloaded)
    expect(reloaded.activeSkillGroups?.has(OFFICE_ACTIVATION_GROUP)).toBe(true)
  })

  test('enforces Explore/Safe mode permission gate at both mode-manager and SessionManager write boundaries', async () => {
    // 1. Mode-manager gate: read-only tools allowed, mutating tools blocked
    expect(shouldAllowToolInMode('mcp__session__load_workspace_dependencies', {}, 'safe').allowed).toBe(true)
    expect(shouldAllowToolInMode('mcp__session__document_render', { path: 'deck.pptx' }, 'safe').allowed).toBe(true)

    const convertDecision = shouldAllowToolInMode('mcp__session__document_convert', { path: 'in.doc', target_format: 'docx' }, 'safe')
    expect(convertDecision.allowed).toBe(false)

    const recalcDecision = shouldAllowToolInMode('mcp__session__document_recalculate', { path: 'model.xlsx' }, 'safe')
    expect(recalcDecision.allowed).toBe(false)

    // 2. Host-side SessionManager defense-in-depth in safe mode
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'office-safe-mode-')))
    const workspace = { id: 'ws-safe-mode-qa', rootPath: root, name: 'QA Workspace' }
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(workspace as never)
    try {
      const manager = new SessionManager() as unknown as SessionManagerInternal
      const managed = createManagedSession(
        { id: 'sess-safe-mode', workingDirectory: root, permissionMode: 'safe' },
        workspace as never,
        { messagesLoaded: true },
      )
      managed.permissionMode = 'safe'

      // Read path succeeds in safe mode
      const readPath = await manager.authorizeSessionOfficeReadPath(managed, join(root, 'deck.pptx'))
      expect(readPath).toBe(join(root, 'deck.pptx'))

      // Write path (used by document_convert & document_recalculate) is explicitly blocked in safe mode
      await expect(
        manager.authorizeSessionOfficeWritePath(managed, join(root, 'out.pdf')),
      ).rejects.toThrow('Explore/Safe mode')
    } finally {
      lookup.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
