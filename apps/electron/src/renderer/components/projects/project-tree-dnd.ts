/**
 * Pure geometry & drop-plan solver for Feishu Bitable-style 3-zone drag-and-drop
 * in the Project Directory Tree (Column 2, plus cross-root drop targets in Column 1).
 *
 * Design invariants:
 * - Zero dead zones: row gaps, expanded session rows, and empty whitespace below the
 *   tree all resolve smoothly to deterministic insertion positions.
 * - Calm self-hover: hovering over the dragged node itself returns null instead of
 *   flashing a false red error or no-op line.
 * - Expanded empty subgroup: middle 50% drops inside, top 25% drops before, bottom 25%
 *   drops after as sibling (whereas expanded non-empty subgroup's bottom 25% places first inside).
 * - Session drag: dragging a session highlights any other project row to reassign its project.
 */

import type { ProjectGroup } from '@craft-agent/shared/projects/types'
import { canDropTreeNode } from './project-tree-model'

export type TreeDragKind = 'group' | 'project' | 'session'
export type PinnedDragKind = 'project' | 'session'

export function makePinnedKey(kind: PinnedDragKind, id: string): string {
  return `${kind}:${id}`
}

/**
 * Orders pinned items (projects & sessions) according to the persisted workspace order.
 * - When `savedOrder` is empty, preserves input order.
 * - When `savedOrder` is non-empty, newly pinned items not yet in `savedOrder` appear at the top
 *   in their input order, followed by previously ordered items in exact `savedOrder` sequence.
 */
export function orderPinnedItems<T extends { kind: PinnedDragKind; id: string }>(
  items: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (items.length <= 1 || savedOrder.length === 0) return items.slice()
  const orderIndex = new Map<string, number>()
  for (let i = 0; i < savedOrder.length; i++) {
    const key = savedOrder[i]!
    if (!orderIndex.has(key)) orderIndex.set(key, i)
  }
  const fresh: T[] = []
  const known: Array<{ item: T; idx: number }> = []
  for (const item of items) {
    const idx = orderIndex.get(makePinnedKey(item.kind, item.id))
    if (idx === undefined) fresh.push(item)
    else known.push({ item, idx })
  }
  known.sort((a, b) => a.idx - b.idx)
  return [...fresh, ...known.map((entry) => entry.item)]
}

/**
 * Computes the next ordered list of pinned keys after dropping `dragKey`
 * before or after `targetKey`. Works both for reordering already-pinned items
 * and for inserting a newly pinned item dropped from the tree into the pinned section.
 */
export function computeReorderedPinnedKeys(
  currentKeys: readonly string[],
  dragKey: string,
  targetKey: string,
  placement: 'before' | 'after',
): string[] {
  if (dragKey === targetKey) return currentKeys.slice()
  const withoutDrag = currentKeys.filter((k) => k !== dragKey)
  const targetIdx = withoutDrag.indexOf(targetKey)
  if (targetIdx === -1) {
    return placement === 'before' ? [dragKey, ...withoutDrag] : [...withoutDrag, dragKey]
  }
  const insertIdx = placement === 'before' ? targetIdx : targetIdx + 1
  const next = withoutDrag.slice()
  next.splice(insertIdx, 0, dragKey)
  return next
}

export interface RectLike {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

export interface MeasuredTreeRow {
  kind: 'group' | 'project' | 'session'
  id: string
  name: string
  /** For group/project: parent group ID. For session: owning project ID. */
  parentId: string
  /** 0-based visual depth in Column 2. */
  depth: number
  expanded: boolean
  hasChildren: boolean
  rect: RectLike
}

export interface MeasuredCol1RootTarget {
  id: string
  name: string
  rect: RectLike
}

export interface MeasuredPinnedRow {
  kind: PinnedDragKind
  id: string
  name: string
  rect: RectLike
}

export type DropLabelKey =
  | { type: 'into'; name: string }
  | { type: 'firstIn'; name: string }
  | { type: 'before'; name: string }
  | { type: 'after'; name: string }
  | { type: 'outdentRoot' }
  | { type: 'atEnd' }
  | { type: 'invalid'; code: 'self' | 'cycle' | 'max_depth' }

export interface ComputedDropPlan {
  kind: 'inside' | 'before' | 'after' | 'tail' | 'session-to-project' | 'pinned-before' | 'pinned-after'
  targetKind?: 'group' | 'project' | 'session'
  targetId: string | null
  /** Target parent group ID (for group/project moves) or target project ID (for session moves). */
  newParentId: string
  /** True when dropping onto another L1 root directory in Column 1. */
  isCol1Target?: boolean
  lineTop?: number
  lineLeft?: number
  lineWidth?: number
  ok: boolean
  label: DropLabelKey
}

export interface SolveDropPlanInput {
  dragKind: TreeDragKind
  dragId: string
  /** For session drags: the session's current projectId (so hovering its own project is a calm no-op). */
  dragCurrentProjectId?: string | null
  pointerX: number
  pointerY: number
  viewportRect: RectLike
  rows: readonly MeasuredTreeRow[]
  /** Bounding rect of the "Pinned" section, when visible in Column 2. */
  pinnedZoneRect?: RectLike | null
  /** Measured pinned project & session rows in visual order. */
  pinnedRows?: readonly MeasuredPinnedRow[]
  col1RootTargets?: readonly MeasuredCol1RootTarget[]
  rootGroupId: string
  groups: readonly ProjectGroup[]
}

const INDENT_STEP_PX = 16

function structuralRowsOnly(rows: readonly MeasuredTreeRow[]): MeasuredTreeRow[] {
  return rows.filter((r) => r.kind === 'group' || r.kind === 'project')
}

export function solveProjectTreeDropPlan(input: SolveDropPlanInput): ComputedDropPlan | null {
  const {
    dragKind,
    dragId,
    dragCurrentProjectId,
    pointerX,
    pointerY,
    viewportRect,
    rows,
    pinnedZoneRect,
    pinnedRows = [],
    col1RootTargets = [],
    rootGroupId,
    groups,
  } = input

  // 1. Cross-root drop onto another L1 root directory in Column 1 (for groups & projects)
  if (dragKind !== 'session') {
    for (const target of col1RootTargets) {
      if (target.id === rootGroupId) continue
      const r = target.rect
      if (pointerX >= r.left && pointerX <= r.right && pointerY >= r.top && pointerY <= r.bottom) {
        const check = canDropTreeNode(dragKind, dragId, target.id, groups)
        return {
          kind: 'inside',
          targetKind: 'group',
          targetId: target.id,
          newParentId: target.id,
          isCol1Target: true,
          ok: check.ok,
          label: check.ok ? { type: 'into', name: target.name } : { type: 'invalid', code: check.code },
        }
      }
    }
  }

  // Must be within Column 2 scroll viewport (generous horizontal forgiveness)
  if (
    pointerX < viewportRect.left - 24
    || pointerX > viewportRect.right + 40
    || pointerY < viewportRect.top - 12
    || pointerY > viewportRect.bottom + 24
  ) {
    return null
  }

  // 1b. Pinned section zone (reordering pinned projects/sessions, or dragging unpinned items up to pin)
  if (
    pinnedZoneRect
    && pinnedRows.length > 0
    && pointerY >= pinnedZoneRect.top - 4
    && pointerY <= pinnedZoneRect.bottom + 4
  ) {
    // Folders cannot be pinned — stay calm when hovering a group over the pinned section
    if (dragKind === 'group') return null

    const dragIndex = pinnedRows.findIndex((r) => r.kind === dragKind && r.id === dragId)

    const buildPinnedPlan = (
      targetIndex: number,
      isBefore: boolean,
      customLineTop?: number,
    ): ComputedDropPlan | null => {
      const target = pinnedRows[targetIndex]
      if (!target) return null
      // Calm self-hover & adjacent no-op suppression
      if (targetIndex === dragIndex) return null
      if (dragIndex !== -1) {
        if (isBefore && targetIndex === dragIndex + 1) return null
        if (!isBefore && targetIndex === dragIndex - 1) return null
      }
      return {
        kind: isBefore ? 'pinned-before' : 'pinned-after',
        targetKind: target.kind,
        targetId: target.id,
        newParentId: rootGroupId,
        lineTop: customLineTop ?? (isBefore ? target.rect.top : target.rect.bottom),
        lineLeft: target.rect.left + 12,
        lineWidth: Math.max(48, target.rect.width - 24),
        ok: true,
        label: isBefore ? { type: 'before', name: target.name } : { type: 'after', name: target.name },
      }
    }

    // Direct hit on any pinned row
    for (let i = 0; i < pinnedRows.length; i++) {
      const row = pinnedRows[i]!
      if (pointerY < row.rect.top || pointerY > row.rect.bottom) continue
      const relY = row.rect.height > 0 ? (pointerY - row.rect.top) / row.rect.height : 0.5
      return buildPinnedPlan(i, relY < 0.5)
    }

    // Above the first pinned row (e.g. over the "已置顶" header)
    if (pointerY < pinnedRows[0]!.rect.top) {
      return buildPinnedPlan(0, true, pinnedRows[0]!.rect.top - 1)
    }

    // Below the last pinned row (within bottom padding of pinned zone)
    const lastIdx = pinnedRows.length - 1
    if (pointerY > pinnedRows[lastIdx]!.rect.bottom) {
      return buildPinnedPlan(lastIdx, false, pinnedRows[lastIdx]!.rect.bottom + 1)
    }

    // Inter-row gap between pinnedRows[i] and pinnedRows[i + 1]
    for (let i = 0; i < pinnedRows.length - 1; i++) {
      const prev = pinnedRows[i]!
      const next = pinnedRows[i + 1]!
      if (pointerY > prev.rect.bottom && pointerY < next.rect.top) {
        const midY = (prev.rect.bottom + next.rect.top) / 2
        return buildPinnedPlan(i + 1, true, midY) ?? buildPinnedPlan(i, false, midY)
      }
    }

    return null
  }

  // 2. Session drag -> highlight target project row to move session into that project
  if (dragKind === 'session') {
    const projectRows = rows.filter((r) => r.kind === 'project')
    const projectById = new Map(projectRows.map((p) => [p.id, p]))

    for (const row of rows) {
      if (pointerY < row.rect.top || pointerY > row.rect.bottom) continue
      const targetProj = row.kind === 'project'
        ? row
        : row.kind === 'session'
          ? projectById.get(row.parentId)
          : undefined
      if (!targetProj) return null
      if (targetProj.id === dragCurrentProjectId) return null
      return {
        kind: 'session-to-project',
        targetKind: 'project',
        targetId: targetProj.id,
        newParentId: targetProj.id,
        ok: true,
        label: { type: 'into', name: targetProj.name },
      }
    }
    return null
  }

  // 3. Group / Project drag inside Column 2
  const structRows = structuralRowsOnly(rows)
  if (structRows.length === 0) {
    const check = canDropTreeNode(dragKind, dragId, rootGroupId, groups)
    return {
      kind: 'tail',
      targetId: null,
      newParentId: rootGroupId,
      lineTop: viewportRect.top + 8,
      lineLeft: viewportRect.left + 12,
      lineWidth: Math.max(60, viewportRect.width - 24),
      ok: check.ok,
      label: check.ok ? { type: 'atEnd' } : { type: 'invalid', code: check.code },
    }
  }

  // Helper to build a line-placement plan relative to a structural row
  const buildSiblingPlan = (
    target: MeasuredTreeRow,
    isBefore: boolean,
    customLineTop?: number,
  ): ComputedDropPlan | null => {
    // Calm self-hover: no fake insertion line against yourself
    if (target.kind === dragKind && target.id === dragId) return null

    let newParentId = target.parentId || rootGroupId
    let lineDepth = target.depth
    let outdented = false

    // Pull left on bottom edge of a nested item to outdent back to root directory
    if (!isBefore && newParentId !== rootGroupId && pointerX < target.rect.left + 28) {
      newParentId = rootGroupId
      lineDepth = 0
      outdented = true
    }

    const check = canDropTreeNode(dragKind, dragId, newParentId, groups)
    const indent = 10 + lineDepth * INDENT_STEP_PX
    return {
      kind: outdented ? 'tail' : (isBefore ? 'before' : 'after'),
      targetKind: outdented ? undefined : (target.kind as 'group' | 'project'),
      targetId: outdented ? null : target.id,
      newParentId,
      lineTop: customLineTop ?? (isBefore ? target.rect.top : target.rect.bottom),
      lineLeft: target.rect.left + indent,
      lineWidth: Math.max(48, target.rect.width - indent - 6),
      ok: check.ok,
      label: !check.ok
        ? { type: 'invalid', code: check.code }
        : outdented
          ? { type: 'outdentRoot' }
          : isBefore
            ? { type: 'before', name: target.name }
            : { type: 'after', name: target.name },
    }
  }

  // First check direct hit on ANY rendered row (including session rows)
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (pointerY < row.rect.top || pointerY > row.rect.bottom) continue

    // Hovering over a session row -> snap cleanly to "after" its owning project (using the last session's bottom)
    if (row.kind === 'session') {
      const ownerProject = structRows.find((s) => s.kind === 'project' && s.id === row.parentId)
      if (!ownerProject) return null
      // Find the last consecutive session row belonging to this project
      let lastBottom = row.rect.bottom
      for (let j = i + 1; j < rows.length; j++) {
        if (rows[j]!.kind === 'session' && rows[j]!.parentId === ownerProject.id) {
          lastBottom = rows[j]!.rect.bottom
        } else {
          break
        }
      }
      return buildSiblingPlan(ownerProject, false, lastBottom + 1)
    }

    // Calm self-hover on the dragged node itself
    if (row.kind === dragKind && row.id === dragId) {
      return null
    }

    const relY = row.rect.height > 0 ? (pointerY - row.rect.top) / row.rect.height : 0.5

    // Subgroup 3-zone split: top 25% before | middle 50% inside | bottom 25% firstIn (if expanded+hasChildren) or after
    if (row.kind === 'group') {
      if (relY > 0.25 && relY < 0.75) {
        const check = canDropTreeNode(dragKind, dragId, row.id, groups)
        return {
          kind: 'inside',
          targetKind: 'group',
          targetId: row.id,
          newParentId: row.id,
          ok: check.ok,
          label: check.ok ? { type: 'into', name: row.name } : { type: 'invalid', code: check.code },
        }
      }

      const isBefore = relY <= 0.25
      if (!isBefore && row.expanded && row.hasChildren) {
        const check = canDropTreeNode(dragKind, dragId, row.id, groups)
        const indent = 10 + (row.depth + 1) * INDENT_STEP_PX
        return {
          kind: 'before',
          targetKind: undefined,
          targetId: null,
          newParentId: row.id,
          lineTop: row.rect.bottom,
          lineLeft: row.rect.left + indent,
          lineWidth: Math.max(48, row.rect.width - indent - 6),
          ok: check.ok,
          label: check.ok ? { type: 'firstIn', name: row.name } : { type: 'invalid', code: check.code },
        }
      }

      return buildSiblingPlan(row, isBefore)
    }

    // Project 2-zone split: top 50% before | bottom 50% after
    return buildSiblingPlan(row, relY <= 0.5)
  }

  // Not directly inside any row rect: handle top margin, inter-row gaps, and bottom empty space (ZERO dead zones!)
  const firstRow = rows[0]!
  const lastRow = rows[rows.length - 1]!

  // Above the first row -> place before first structural row
  if (pointerY < firstRow.rect.top) {
    const firstStruct = structRows[0]!
    return buildSiblingPlan(firstStruct, true, firstStruct.rect.top - 1)
  }

  // Below the last row (anywhere down to the bottom of Column 2!) -> move to end of root directory
  if (pointerY > lastRow.rect.bottom) {
    const check = canDropTreeNode(dragKind, dragId, rootGroupId, groups)
    return {
      kind: 'tail',
      targetId: null,
      newParentId: rootGroupId,
      lineTop: lastRow.rect.bottom + 2,
      lineLeft: lastRow.rect.left + 10,
      lineWidth: Math.max(60, lastRow.rect.width - 16),
      ok: check.ok,
      label: check.ok ? { type: 'atEnd' } : { type: 'invalid', code: check.code },
    }
  }

  // Inside a 2px gap between row[i] and row[i+1] -> snap smoothly to row[i+1] (before) or row[i] (after)
  for (let i = 0; i < rows.length - 1; i++) {
    const prev = rows[i]!
    const next = rows[i + 1]!
    if (pointerY > prev.rect.bottom && pointerY < next.rect.top) {
      if (next.kind === 'group' || next.kind === 'project') {
        const plan = buildSiblingPlan(next, true, (prev.rect.bottom + next.rect.top) / 2)
        if (plan) return plan
      }
      if (prev.kind === 'group' || prev.kind === 'project') {
        return buildSiblingPlan(prev, false, (prev.rect.bottom + next.rect.top) / 2)
      }
    }
  }

  return null
}
