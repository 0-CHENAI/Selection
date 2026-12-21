import { expect, test } from 'bun:test'
import { join, resolve, sep } from 'node:path'
import { getSessionPath } from '../../../sessions/storage'
import { PromptBuilder } from '../prompt-builder'

const rootPath = resolve('workspace')
const sessionRoot = getSessionPath(rootPath, 'chat')

function context(workingDirectory?: string, shellCwd?: string) {
  const builder = new PromptBuilder({
    workspace: { id: 'workspace', name: 'workspace', slug: 'workspace', rootPath, createdAt: 1 },
    session: { id: 'chat', workspaceRootPath: rootPath, workingDirectory, sdkCwd: rootPath, createdAt: 1, lastUsedAt: 1 },
  })
  return builder.getWorkingDirectoryContext(shellCwd)
}

test('a restarted shell uses the current directory even when the transcript stays in the old one', () => {
  const selected = join(rootPath, '新目录')
  expect(context(selected, selected)).not.toContain('different directory')
  expect(context(selected, rootPath)).toContain('different directory')
})

test('implicit and persisted no-folder sessions use the same single outputs directory', () => {
  for (const path of [undefined, sessionRoot, sessionRoot + sep]) {
    expect(context(path)).toContain("session's root folder")
    expect(context(path)).toContain('outputs/')
    expect(context(path)).not.toContain('user selected this directory')
  }
})

test('selecting a folder, including outputs itself, never asks for a nested output directory', () => {
  for (const path of [join(rootPath, '会议准备', '输出文件'), join(sessionRoot, 'outputs')]) {
    expect(context(path)).toContain('Default to this directory directly')
    expect(context(path)).not.toContain('outputs/')
  }
})
