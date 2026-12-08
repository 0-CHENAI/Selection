/**
 * Pure data & drag-and-drop model for the three-column Project Tree.
 *
 * Hierarchy:
 * - Column 1 (left sidebar): L1 root directories (parentId === null) + standalone projects (no valid groupId).
 * - Column 2 (middle navigator): Internal tree of the selected L1 root directory:
 *     L1 root -> L2 subgroup -> L3 subgroup -> Project -> Sessions
 * - Maximum group nesting depth is MAX_PROJECT_GROUP_DEPTH = 3 (L1 -> L2 -> L3).
 */

import {
  MAX_PROJECT_GROUP_DEPTH,
  type LoadedProject,
  type ProjectGroup,
  type ProjectTreeReorderItem,
} from '@craft-agent/shared/projects/types'

export type ProjectTreeSortMode = 'manual' | 'recent' | 'name'

export type ProjectTreeChildNode =
  | { kind: 'group'; id: string; group: ProjectGroup; sortOrder: number; name: string }
  | { kind: 'project'; id: string; project: LoadedProject; sortOrder: number; name: string }

export interface ProjectGroupOption {
  id: string
  name: string
  /** Full slash-joined breadcrumb label, e.g. "2026 年度重点 / AI 竞赛与研发". */
  pathLabel: string
  /** 1-based depth (1 = L1 root, 2 = L2 subgroup, 3 = L3 subgroup). */
  depth: number
}

export type DropValidationResult =
  | { ok: true }
  | { ok: false; code: 'self' | 'cycle' | 'max_depth' }

function compareManual(a: { sortOrder?: number; name: string }, b: { sortOrder?: number; name: string }): number {
  const ao = typeof a.sortOrder === 'number' ? a.sortOrder : Number.MAX_SAFE_INTEGER
  const bo = typeof b.sortOrder === 'number' ? b.sortOrder : Number.MAX_SAFE_INTEGER
  if (ao !== bo) return ao - bo
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

export function getGroupDepth(
  groupsById: ReadonlyMap<string, ProjectGroup>,
  groupId: string | null | undefined,
): number {
  if (!groupId) return 0
  let depth = 0
  const visited = new Set<string>()
  let cur: string | null | undefined = groupId
  while (cur) {
    if (visited.has(cur)) break
    visited.add(cur)
    const node = groupsById.get(cur)
    if (!node) break
    depth++
    cur = node.parentId ?? null
  }
  return depth
}

export function isGroupDescendant(
  groupsById: ReadonlyMap<string, ProjectGroup>,
  candidateDescendantId: string | null | undefined,
  ancestorId: string,
): boolean {
  if (!candidateDescendantId) return false
  const visited = new Set<string>()
  let cur: string | null | undefined = candidateDescendantId
  while (cur) {
    if (cur === ancestorId) return true
    if (visited.has(cur)) break
    visited.add(cur)
    cur = groupsById.get(cur)?.parentId ?? null
  }
  return false
}

export function getGroupSubtreeHeight(
  groups: readonly ProjectGroup[],
  groupId: string,
  visited = new Set<string>(),
): number {
  if (visited.has(groupId)) return 0
  visited.add(groupId)
  const children = groups.filter((g) => (g.parentId ?? null) === groupId)
  if (children.length === 0) return 0
  let maxChild = 0
  for (const child of children) {
    const h = 1 + getGroupSubtreeHeight(groups, child.id, new Set(visited))
    if (h > maxChild) maxChild = h
  }
  return maxChild
}

/** Return top-level (L1) root directories sorted in manual order. */
export function getRootProjectGroups(groups: readonly ProjectGroup[]): ProjectGroup[] {
  return groups
    .filter((g) => !g.parentId)
    .slice()
    .sort((a, b) => compareManual(a, b))
}

/** Return projects that do not belong to any existing directory group (standalone in Column 1). */
export function getStandaloneProjects(
  projects: readonly LoadedProject[],
  groups: readonly ProjectGroup[],
): LoadedProject[] {
  const validGroupIds = new Set(groups.map((g) => g.id))
  return projects
    .filter((p) => !p.config.groupId || !validGroupIds.has(p.config.groupId))
    .slice()
    .sort((a, b) => compareManual(
      { sortOrder: a.config.sortOrder, name: a.config.name },
      { sortOrder: b.config.sortOrder, name: b.config.name },
    ))
}

/** Return set containing `groupId` and every nested subgroup ID inside it. */
export function getDescendantGroupIds(
  groups: readonly ProjectGroup[],
  groupId: string,
): Set<string> {
  const result = new Set<string>([groupId])
  let added = true
  while (added) {
    added = false
    for (const g of groups) {
      if (g.parentId && result.has(g.parentId) && !result.has(g.id)) {
        result.add(g.id)
        added = true
      }
    }
  }
  return result
}

/** Return all projects residing anywhere inside `groupId`'s subtree. */
export function getProjectsInGroupSubtree(
  projects: readonly LoadedProject[],
  groups: readonly ProjectGroup[],
  groupId: string,
): LoadedProject[] {
  const ids = getDescendantGroupIds(groups, groupId)
  return projects.filter((p) => !!p.config.groupId && ids.has(p.config.groupId))
}

/** Resolve the L1 root directory ID that owns `groupId` (or `null` if invalid). */
export function getRootGroupIdForGroup(
  groups: readonly ProjectGroup[],
  groupId: string | null | undefined,
): string | null {
  if (!groupId) return null
  const byId = new Map(groups.map((g) => [g.id, g]))
  const visited = new Set<string>()
  let cur: string | null | undefined = groupId
  let lastValid: string | null = null
  while (cur) {
    if (visited.has(cur)) break
    visited.add(cur)
    const g = byId.get(cur)
    if (!g) break
    lastValid = g.id
    cur = g.parentId ?? null
  }
  return lastValid
}

/** Resolve the L1 root directory ID for a project, or `null` for standalone projects. */
export function getRootGroupIdForProject(
  project: LoadedProject,
  groups: readonly ProjectGroup[],
): string | null {
  return getRootGroupIdForGroup(groups, project.config.groupId)
}

/** Build breadcrumb segments for a group (L1 -> ... -> group). */
export function getGroupPathSegments(
  groups: readonly ProjectGroup[],
  groupId: string | null | undefined,
): string[] {
  if (!groupId) return []
  const byId = new Map(groups.map((g) => [g.id, g]))
  const segments: string[] = []
  const visited = new Set<string>()
  let cur: string | null | undefined = groupId
  while (cur) {
    if (visited.has(cur)) break
    visited.add(cur)
    const g = byId.get(cur)
    if (!g) break
    segments.unshift(g.name)
    cur = g.parentId ?? null
  }
  return segments
}

/** Build breadcrumb segments for a project (L1 -> ... -> project.name). */
export function getProjectBreadcrumbSegments(
  project: LoadedProject,
  groups: readonly ProjectGroup[],
): string[] {
  return [...getGroupPathSegments(groups, project.config.groupId), project.config.name]
}

/** Build a flat ordered list of group options for selects/menus, depth-first. */
export function buildGroupOptionList(
  groups: readonly ProjectGroup[],
  maxDepth = MAX_PROJECT_GROUP_DEPTH,
): ProjectGroupOption[] {
  const options: ProjectGroupOption[] = []

  const walk = (parentId: string | null, prefix: string[], depth: number) => {
    if (depth > maxDepth) return
    const children = groups
      .filter((g) => (g.parentId ?? null) === parentId)
      .slice()
      .sort((a, b) => compareManual(a, b))
    for (const child of children) {
      const nextPath = [...prefix, child.name]
      options.push({
        id: child.id,
        name: child.name,
        pathLabel: nextPath.join(' / '),
        depth,
      })
      walk(child.id, nextPath, depth + 1)
    }
  }

  walk(null, [], 1)
  return options
}

/** Roll up running & unread attention from descendant projects to a directory group. */
export function getGroupAttention(
  groupId: string,
  projects: readonly LoadedProject[],
  groups: readonly ProjectGroup[],
  unreadProjectIds: ReadonlySet<string>,
  runningProjectIds: ReadonlySet<string>,
): { hasUnread: boolean; isProcessing: boolean } {
  const subtreeProjects = getProjectsInGroupSubtree(projects, groups, groupId)
  let hasUnread = false
  let isProcessing = false
  for (const p of subtreeProjects) {
    if (runningProjectIds.has(p.config.id)) isProcessing = true
    if (unreadProjectIds.has(p.config.id)) hasUnread = true
    if (hasUnread && isProcessing) break
  }
  return { hasUnread, isProcessing }
}

/** Return direct child groups & projects under `parentId`, sorted by `sortMode`. */
export function getSortedChildrenOfGroup(
  parentId: string,
  groups: readonly ProjectGroup[],
  projects: readonly LoadedProject[],
  sortMode: ProjectTreeSortMode,
  projectActivityMs: ReadonlyMap<string, number>,
): ProjectTreeChildNode[] {
  const childGroups: ProjectTreeChildNode[] = groups
    .filter((g) => (g.parentId ?? null) === parentId)
    .map((g) => ({
      kind: 'group' as const,
      id: g.id,
      group: g,
      sortOrder: g.sortOrder,
      name: g.name,
    }))

  const childProjects: ProjectTreeChildNode[] = projects
    .filter((p) => (p.config.groupId ?? null) === parentId)
    .map((p, idx) => ({
      kind: 'project' as const,
      id: p.config.id,
      project: p,
      sortOrder: typeof p.config.sortOrder === 'number' ? p.config.sortOrder : 10000 + idx,
      name: p.config.name,
    }))

  const combined = [...childGroups, ...childProjects]

  if (sortMode === 'manual') {
    return combined.sort((a, b) => compareManual(a, b))
  }

  if (sortMode === 'name') {
    return combined.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
  }

  // 'recent': sort by latest descendant session activity (fallback to config/group updatedAt)
  const activityOf = (node: ProjectTreeChildNode): number => {
    if (node.kind === 'project') {
      return Math.max(projectActivityMs.get(node.id) ?? 0, node.project.config.updatedAt ?? 0)
    }
    const subtreeProjects = getProjectsInGroupSubtree(projects, groups, node.id)
    let latest = node.group.updatedAt ?? 0
    for (const p of subtreeProjects) {
      const ts = Math.max(projectActivityMs.get(p.config.id) ?? 0, p.config.updatedAt ?? 0)
      if (ts > latest) latest = ts
    }
    return latest
  }

  return combined.sort((a, b) => activityOf(b) - activityOf(a))
}

/** Validate dropping a subgroup or project into `targetParentId`. */
export function canDropTreeNode(
  dragKind: 'group' | 'project',
  dragId: string,
  targetParentId: string | null,
  groups: readonly ProjectGroup[],
): DropValidationResult {
  if (dragKind === 'project') {
    return { ok: true }
  }
  const byId = new Map(groups.map((g) => [g.id, g]))
  if (targetParentId === dragId) {
    return { ok: false, code: 'self' }
  }
  if (targetParentId && isGroupDescendant(byId, targetParentId, dragId)) {
    return { ok: false, code: 'cycle' }
  }
  const parentDepth = getGroupDepth(byId, targetParentId)
  const subtreeHeight = getGroupSubtreeHeight(groups, dragId)
  if (parentDepth + 1 + subtreeHeight > MAX_PROJECT_GROUP_DEPTH) {
    return { ok: false, code: 'max_depth' }
  }
  return { ok: true }
}

export interface ComputeTreeReorderInput {
  dragKind: 'group' | 'project'
  dragId: string
  targetParentId: string | null
  placement: 'inside' | 'before' | 'after' | 'tail'
  targetNodeKind?: 'group' | 'project'
  targetNodeId?: string | null
  groups: readonly ProjectGroup[]
  projects: readonly LoadedProject[]
}

/**
 * Compute normalized sibling `sortOrder` updates for a drag-and-drop move.
 * Returns null if the drop is invalid (cycle, self, or depth > 3).
 */
export function computeTreeReorderUpdates(
  input: ComputeTreeReorderInput,
): ProjectTreeReorderItem[] | null {
  const { dragKind, dragId, targetParentId, placement, targetNodeKind, targetNodeId, groups, projects } = input

  const check = canDropTreeNode(dragKind, dragId, targetParentId, groups)
  if (!check.ok) return null

  const keyOf = (kind: 'group' | 'project', id: string) => `${kind}:${id}`
  const draggedKey = keyOf(dragKind, dragId)

  // Current siblings in targetParentId in manual order, excluding the dragged node itself
  const siblings: Array<{ kind: 'group' | 'project'; id: string; sortOrder?: number; name: string }> = [
    ...groups
      .filter((g) => (g.parentId ?? null) === targetParentId && keyOf('group', g.id) !== draggedKey)
      .map((g) => ({ kind: 'group' as const, id: g.id, sortOrder: g.sortOrder, name: g.name })),
    ...projects
      .filter((p) => (p.config.groupId ?? null) === targetParentId && keyOf('project', p.config.id) !== draggedKey)
      .map((p, idx) => ({
        kind: 'project' as const,
        id: p.config.id,
        sortOrder: typeof p.config.sortOrder === 'number' ? p.config.sortOrder : 10000 + idx,
        name: p.config.name,
      })),
  ].sort((a, b) => compareManual(a, b))

  const draggedEntry = { kind: dragKind, id: dragId, sortOrder: 0, name: '' }
  let insertIndex = siblings.length

  if ((placement === 'before' || placement === 'after') && targetNodeId && targetNodeKind) {
    const idx = siblings.findIndex((s) => s.kind === targetNodeKind && s.id === targetNodeId)
    if (idx !== -1) {
      insertIndex = placement === 'before' ? idx : idx + 1
    }
  } else if (placement === 'before' && !targetNodeId) {
    insertIndex = 0
  }

  siblings.splice(insertIndex, 0, draggedEntry)

  return siblings.map((entry, idx) => ({
    kind: entry.kind,
    id: entry.id,
    parentId: targetParentId,
    sortOrder: idx,
  }))
}
