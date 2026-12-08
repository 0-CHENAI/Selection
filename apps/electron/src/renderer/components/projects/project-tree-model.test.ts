import { describe, expect, it } from 'bun:test'
import type { LoadedProject, ProjectGroup } from '@craft-agent/shared/projects/types'
import {
  buildGroupOptionList,
  canDropTreeNode,
  computeTreeReorderUpdates,
  getGroupAttention,
  getProjectBreadcrumbSegments,
  getRootGroupIdForProject,
  getRootProjectGroups,
  getSortedChildrenOfGroup,
  getStandaloneProjects,
} from './project-tree-model'

function makeGroup(id: string, name: string, parentId: string | null = null, sortOrder = 0): ProjectGroup {
  return { id, name, parentId, sortOrder, createdAt: 1, updatedAt: 10 }
}

function makeProject(id: string, name: string, groupId?: string, sortOrder?: number, updatedAt = 10): LoadedProject {
  return {
    config: {
      id,
      slug: id,
      name,
      groupId,
      sortOrder,
      createdAt: 1,
      updatedAt,
    },
    folderPath: `/ws/projects/${id}`,
    assetsPath: `/ws/projects/${id}/assets`,
    workspaceRootPath: '/ws',
    workspaceId: 'ws',
  }
}

describe('project-tree-model', () => {
  const groups: ProjectGroup[] = [
    makeGroup('g-2026', '2026 年度重点', null, 0),
    makeGroup('g-client', '客户交付', null, 1),
    makeGroup('g-ai', 'AI 竞赛与研发', 'g-2026', 0),
    makeGroup('g-report', '专项汇报', 'g-2026', 2),
    makeGroup('g-vision', '视觉算法', 'g-ai', 0), // L3
  ]

  const projects: LoadedProject[] = [
    makeProject('p-ai', '变电AI识图', 'g-ai', 1, 200),
    makeProject('p-bst', '国网百事通', 'g-vision', 0, 500),
    makeProject('p-bid', '标书助手', 'g-2026', 1, 300),
    makeProject('p-test', 'test', undefined, 0, 100),
    makeProject('p-orphan', 'orphan', 'missing-group', 1, 50),
  ]

  it('separates Column 1 root directories and standalone projects cleanly', () => {
    expect(getRootProjectGroups(groups).map((g) => g.id)).toEqual(['g-2026', 'g-client'])
    expect(getStandaloneProjects(projects, groups).map((p) => p.config.id)).toEqual(['p-test', 'p-orphan'])
  })

  it('bubbles up running and unread indicators from deep nested projects to L1 root directories', () => {
    const unread = new Set(['p-bid'])
    const running = new Set(['p-bst'])

    expect(getGroupAttention('g-2026', projects, groups, unread, running)).toEqual({
      hasUnread: true,
      isProcessing: true,
    })
    expect(getGroupAttention('g-ai', projects, groups, unread, running)).toEqual({
      hasUnread: false,
      isProcessing: true,
    })
    expect(getGroupAttention('g-client', projects, groups, unread, running)).toEqual({
      hasUnread: false,
      isProcessing: false,
    })
  })

  it('builds breadcrumbs, root resolution, and hierarchical select options', () => {
    const pBst = projects.find((p) => p.config.id === 'p-bst')!
    expect(getRootGroupIdForProject(pBst, groups)).toBe('g-2026')
    expect(getProjectBreadcrumbSegments(pBst, groups)).toEqual([
      '2026 年度重点',
      'AI 竞赛与研发',
      '视觉算法',
      '国网百事通',
    ])

    expect(buildGroupOptionList(groups)).toEqual([
      { id: 'g-2026', name: '2026 年度重点', pathLabel: '2026 年度重点', depth: 1 },
      { id: 'g-ai', name: 'AI 竞赛与研发', pathLabel: '2026 年度重点 / AI 竞赛与研发', depth: 2 },
      { id: 'g-vision', name: '视觉算法', pathLabel: '2026 年度重点 / AI 竞赛与研发 / 视觉算法', depth: 3 },
      { id: 'g-report', name: '专项汇报', pathLabel: '2026 年度重点 / 专项汇报', depth: 2 },
      { id: 'g-client', name: '客户交付', pathLabel: '客户交付', depth: 1 },
    ])
  })

  it('validates 3-level nesting, cycles, and self-drop in Feishu 3-zone DnD', () => {
    // Leaf subgroup g-report into L2 g-ai -> depth 3 (OK)
    expect(canDropTreeNode('group', 'g-report', 'g-ai', groups)).toEqual({ ok: true })
    // Leaf subgroup g-report into L3 g-vision -> depth 4 (BLOCKED)
    expect(canDropTreeNode('group', 'g-report', 'g-vision', groups)).toEqual({ ok: false, code: 'max_depth' })
    // Subgroup g-ai (height 1, has g-vision) into L2 g-report -> g-vision would become depth 4 (BLOCKED)
    expect(canDropTreeNode('group', 'g-ai', 'g-report', groups)).toEqual({ ok: false, code: 'max_depth' })
    // Cycle: g-ai into g-vision (BLOCKED)
    expect(canDropTreeNode('group', 'g-ai', 'g-vision', groups)).toEqual({ ok: false, code: 'cycle' })
    // Self: g-ai into g-ai (BLOCKED)
    expect(canDropTreeNode('group', 'g-ai', 'g-ai', groups)).toEqual({ ok: false, code: 'self' })
    // Project into L3 g-vision -> always allowed
    expect(canDropTreeNode('project', 'p-bid', 'g-vision', groups)).toEqual({ ok: true })
  })

  it('sorts children by manual, recent activity, and name', () => {
    const activity = new Map<string, number>([
      ['p-ai', 1000],
      ['p-bst', 5000],
      ['p-bid', 2000],
    ])
    expect(getSortedChildrenOfGroup('g-2026', groups, projects, 'manual', activity).map((n) => n.id)).toEqual([
      'g-ai',
      'p-bid',
      'g-report',
    ])
    expect(getSortedChildrenOfGroup('g-2026', groups, projects, 'recent', activity).map((n) => n.id)).toEqual([
      'g-ai', // has p-bst with 5000!
      'p-bid', // 2000
      'g-report', // 10
    ])
  })

  it('computes normalized sibling reorder payload for before/after/inside drops', () => {
    // Drag p-bid before g-ai inside g-2026
    const updates = computeTreeReorderUpdates({
      dragKind: 'project',
      dragId: 'p-bid',
      targetParentId: 'g-2026',
      placement: 'before',
      targetNodeKind: 'group',
      targetNodeId: 'g-ai',
      groups,
      projects,
    })
    expect(updates).toEqual([
      { kind: 'project', id: 'p-bid', parentId: 'g-2026', sortOrder: 0 },
      { kind: 'group', id: 'g-ai', parentId: 'g-2026', sortOrder: 1 },
      { kind: 'group', id: 'g-report', parentId: 'g-2026', sortOrder: 2 },
    ])

    // Drag p-bid inside g-ai
    const insideUpdates = computeTreeReorderUpdates({
      dragKind: 'project',
      dragId: 'p-bid',
      targetParentId: 'g-ai',
      placement: 'inside',
      groups,
      projects,
    })
    expect(insideUpdates).toEqual([
      { kind: 'group', id: 'g-vision', parentId: 'g-ai', sortOrder: 0 },
      { kind: 'project', id: 'p-ai', parentId: 'g-ai', sortOrder: 1 },
      { kind: 'project', id: 'p-bid', parentId: 'g-ai', sortOrder: 2 },
    ])
  })
})
