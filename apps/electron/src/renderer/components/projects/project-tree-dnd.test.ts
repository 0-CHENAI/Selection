import { describe, expect, it } from 'bun:test'
import type { ProjectGroup } from '@craft-agent/shared/projects/types'
import {
  computeReorderedPinnedKeys,
  makePinnedKey,
  orderPinnedItems,
  solveProjectTreeDropPlan,
  type MeasuredCol1RootTarget,
  type MeasuredPinnedRow,
  type MeasuredTreeRow,
  type RectLike,
} from './project-tree-dnd'

function rect(top: number, height: number, left = 200, width = 240): RectLike {
  return { top, bottom: top + height, left, right: left + width, width, height }
}

function makeGroup(id: string, name: string, parentId: string | null = null, sortOrder = 0): ProjectGroup {
  return { id, name, parentId, sortOrder, createdAt: 1, updatedAt: 1 }
}

describe('solveProjectTreeDropPlan (Feishu Bitable 3-zone DnD)', () => {
  const rootId = 'grp_root'
  const groups: ProjectGroup[] = [
    makeGroup(rootId, '这是一个测试', null, 0),
    makeGroup('grp_other', '另一个目录', null, 1),
    makeGroup('grp_1', '测试目录1', rootId, 0),
    makeGroup('grp_2', '测试目录2', rootId, 1),
    makeGroup('grp_l3', '三级子目录', 'grp_1', 0),
  ]

  const viewport: RectLike = rect(50, 700, 190, 260)

  // Mirrors the exact screenshot state: 测试目录1 (expanded empty), 测试目录2 (collapsed), Selection (expanded) -> 用户问候 (session)
  const rows: MeasuredTreeRow[] = [
    { kind: 'group', id: 'grp_1', name: '测试目录1', parentId: rootId, depth: 0, expanded: true, hasChildren: false, rect: rect(60, 28) },
    // 2px gap: 88..90
    { kind: 'group', id: 'grp_2', name: '测试目录2', parentId: rootId, depth: 0, expanded: false, hasChildren: false, rect: rect(90, 28) },
    // 2px gap: 118..120
    { kind: 'project', id: 'proj_sel', name: 'Selection', parentId: rootId, depth: 0, expanded: true, hasChildren: true, rect: rect(120, 28) },
    // 2px gap: 148..150
    { kind: 'session', id: 'sess_1', name: '用户问候', parentId: 'proj_sel', depth: 1, expanded: false, hasChildren: false, rect: rect(150, 28) },
  ]

  it('drops project inside subgroup when hovering middle 50%, and cleanly after an expanded empty subgroup on bottom 25%', () => {
    // Middle 50% of 测试目录1 (y = 74) -> inside
    const inside = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_sel',
      pointerX: 280,
      pointerY: 74,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(inside?.kind).toBe('inside')
    expect(inside?.newParentId).toBe('grp_1')
    expect(inside?.ok).toBe(true)

    // Bottom 25% of expanded EMPTY 测试目录1 (y = 85) -> sibling after 测试目录1 (not trapped inside!)
    const afterEmpty = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_sel',
      pointerX: 280,
      pointerY: 85,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(afterEmpty?.kind).toBe('after')
    expect(afterEmpty?.targetId).toBe('grp_1')
    expect(afterEmpty?.newParentId).toBe(rootId)
  })

  it('has ZERO dead zones: snaps cleanly in 2px inter-row gaps, over session rows, and in empty whitespace below the tree', () => {
    // 2px gap between 测试目录1 and 测试目录2 (y = 89)
    const gapPlan = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_sel',
      pointerX: 280,
      pointerY: 89,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(gapPlan).not.toBeNull()
    expect(gapPlan?.kind).toBe('before')
    expect(gapPlan?.targetId).toBe('grp_2')

    // Hovering over expanded session row 用户问候 (y = 164) while dragging 测试目录1 -> after Selection
    const overSessionPlan = solveProjectTreeDropPlan({
      dragKind: 'group',
      dragId: 'grp_1',
      pointerX: 280,
      pointerY: 164,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(overSessionPlan?.kind).toBe('after')
    expect(overSessionPlan?.targetId).toBe('proj_sel')

    // Hovering deep in the empty whitespace below 用户问候 (y = 500) -> tail (atEnd)
    const tailPlan = solveProjectTreeDropPlan({
      dragKind: 'group',
      dragId: 'grp_1',
      pointerX: 280,
      pointerY: 500,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(tailPlan?.kind).toBe('tail')
    expect(tailPlan?.newParentId).toBe(rootId)
    expect(tailPlan?.ok).toBe(true)
  })

  it('stays calm (returns null) when hovering over the dragged node itself instead of flashing an error', () => {
    const selfHover = solveProjectTreeDropPlan({
      dragKind: 'group',
      dragId: 'grp_1',
      pointerX: 280,
      pointerY: 74,
      viewportRect: viewport,
      rows,
      rootGroupId: rootId,
      groups,
    })
    expect(selfHover).toBeNull()
  })

  it('supports dragging a session onto another project row (and stays calm over its own project)', () => {
    const rowsWithTwoProjects: MeasuredTreeRow[] = [
      ...rows,
      { kind: 'project', id: 'proj_other', name: 'OtherProject', parentId: rootId, depth: 0, expanded: false, hasChildren: false, rect: rect(182, 28) },
    ]

    const ownProject = solveProjectTreeDropPlan({
      dragKind: 'session',
      dragId: 'sess_1',
      dragCurrentProjectId: 'proj_sel',
      pointerX: 280,
      pointerY: 132,
      viewportRect: viewport,
      rows: rowsWithTwoProjects,
      rootGroupId: rootId,
      groups,
    })
    expect(ownProject).toBeNull()

    const otherProject = solveProjectTreeDropPlan({
      dragKind: 'session',
      dragId: 'sess_1',
      dragCurrentProjectId: 'proj_sel',
      pointerX: 280,
      pointerY: 196,
      viewportRect: viewport,
      rows: rowsWithTwoProjects,
      rootGroupId: rootId,
      groups,
    })
    expect(otherProject?.kind).toBe('session-to-project')
    expect(otherProject?.newParentId).toBe('proj_other')
    expect(otherProject?.ok).toBe(true)
  })

  it('supports dragging a project or subgroup across to another L1 root directory in Column 1', () => {
    const col1Targets: MeasuredCol1RootTarget[] = [
      { id: rootId, name: '这是一个测试', rect: rect(100, 30, 12, 160) },
      { id: 'grp_other', name: '另一个目录', rect: rect(134, 30, 12, 160) },
    ]

    const crossCol = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_sel',
      pointerX: 80,
      pointerY: 148,
      viewportRect: viewport,
      rows,
      col1RootTargets: col1Targets,
      rootGroupId: rootId,
      groups,
    })
    expect(crossCol?.kind).toBe('inside')
    expect(crossCol?.isCol1Target).toBe(true)
    expect(crossCol?.newParentId).toBe('grp_other')
    expect(crossCol?.ok).toBe(true)
  })

  it('blocks nesting a subgroup past 3 levels (depth 4)', () => {
    const rowsWithL3: MeasuredTreeRow[] = [
      { kind: 'group', id: 'grp_1', name: '测试目录1', parentId: rootId, depth: 0, expanded: true, hasChildren: true, rect: rect(60, 28) },
      { kind: 'group', id: 'grp_l3', name: '三级子目录', parentId: 'grp_1', depth: 1, expanded: false, hasChildren: false, rect: rect(90, 28) },
      { kind: 'group', id: 'grp_2', name: '测试目录2', parentId: rootId, depth: 0, expanded: false, hasChildren: false, rect: rect(120, 28) },
    ]

    const illegal = solveProjectTreeDropPlan({
      dragKind: 'group',
      dragId: 'grp_2',
      pointerX: 280,
      pointerY: 104,
      viewportRect: viewport,
      rows: rowsWithL3,
      rootGroupId: rootId,
      groups,
    })
    expect(illegal?.kind).toBe('inside')
    expect(illegal?.ok).toBe(false)
    expect(illegal?.label).toEqual({ type: 'invalid', code: 'max_depth' })
  })

  it('supports reordering pinned projects & sessions, suppresses adjacent no-ops, and allows dragging pinned items into the tree', () => {
    const pinnedZoneRect: RectLike = rect(55, 118, 195, 250)
    const pinnedRows: MeasuredPinnedRow[] = [
      { kind: 'project', id: 'proj_train', name: '培训相关', rect: rect(78, 38) },
      { kind: 'project', id: 'proj_sel', name: 'Selection', rect: rect(118, 38) },
      { kind: 'session', id: 'sess_1', name: '助手能力咨询', rect: rect(158, 48) },
    ]
    const treeRowsBelow: MeasuredTreeRow[] = [
      { kind: 'group', id: 'grp_1', name: '测试目录1', parentId: rootId, depth: 0, expanded: false, hasChildren: false, rect: rect(230, 38) },
      { kind: 'project', id: 'proj_sel', name: 'Selection', parentId: rootId, depth: 0, expanded: false, hasChildren: false, rect: rect(270, 38) },
    ]

    // Drag Selection (index 1) onto top half of 培训相关 (index 0) -> pinned-before 培训相关
    const moveUp = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_sel',
      pointerX: 280,
      pointerY: 85,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(moveUp?.kind).toBe('pinned-before')
    expect(moveUp?.targetKind).toBe('project')
    expect(moveUp?.targetId).toBe('proj_train')
    expect(moveUp?.ok).toBe(true)

    // Drag 培训相关 (index 0) onto top half of Selection (index 1) -> adjacent no-op returns null
    const noopAdjacent = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_train',
      pointerX: 280,
      pointerY: 124,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(noopAdjacent).toBeNull()

    // Drag pinned session above 培训相关 -> pinned-before 培训相关 (mixed project + session ordering)
    const moveSessTop = solveProjectTreeDropPlan({
      dragKind: 'session',
      dragId: 'sess_1',
      dragCurrentProjectId: 'proj_sel',
      pointerX: 280,
      pointerY: 82,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(moveSessTop?.kind).toBe('pinned-before')
    expect(moveSessTop?.targetKind).toBe('project')
    expect(moveSessTop?.targetId).toBe('proj_train')

    // Drag unpinned project up into pinned zone -> pins before Selection
    const pinFromTree = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_new',
      pointerX: 280,
      pointerY: 124,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(pinFromTree?.kind).toBe('pinned-before')
    expect(pinFromTree?.targetId).toBe('proj_sel')

    // Hovering a folder (group) over pinned zone -> calm no-op (null)
    const groupOverPinned = solveProjectTreeDropPlan({
      dragKind: 'group',
      dragId: 'grp_1',
      pointerX: 280,
      pointerY: 100,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(groupOverPinned).toBeNull()

    // Dragging pinned project down past pinnedZone into 测试目录1 -> normal tree drop inside
    const pinnedIntoFolder = solveProjectTreeDropPlan({
      dragKind: 'project',
      dragId: 'proj_train',
      pointerX: 280,
      pointerY: 249,
      viewportRect: viewport,
      rows: treeRowsBelow,
      pinnedZoneRect,
      pinnedRows,
      rootGroupId: rootId,
      groups,
    })
    expect(pinnedIntoFolder?.kind).toBe('inside')
    expect(pinnedIntoFolder?.targetId).toBe('grp_1')
  })

  it('orders and reorders pinned keys deterministically across projects and sessions', () => {
    const items = [
      { kind: 'project' as const, id: 'p1' },
      { kind: 'project' as const, id: 'p2' },
      { kind: 'session' as const, id: 's1' },
    ]
    const saved = [makePinnedKey('session', 's1'), makePinnedKey('project', 'p2'), makePinnedKey('project', 'p1')]
    expect(orderPinnedItems(items, saved).map((i) => makePinnedKey(i.kind, i.id))).toEqual(saved)

    // Newly pinned item not in savedOrder appears at the top
    const withFresh = [...items, { kind: 'project' as const, id: 'p3' }]
    expect(orderPinnedItems(withFresh, saved).map((i) => makePinnedKey(i.kind, i.id))).toEqual([
      'project:p3',
      'session:s1',
      'project:p2',
      'project:p1',
    ])

    // Reorder existing item & insert new item
    expect(computeReorderedPinnedKeys(['project:p1', 'project:p2', 'session:s1'], 'session:s1', 'project:p1', 'before')).toEqual([
      'session:s1',
      'project:p1',
      'project:p2',
    ])
    expect(computeReorderedPinnedKeys(['project:p1', 'project:p2'], 'project:p3', 'project:p1', 'after')).toEqual([
      'project:p1',
      'project:p3',
      'project:p2',
    ])
  })
})
