/**
 * Project Tree Groups & Navigator Metadata Storage
 *
 * Persists virtual project directory groups (up to MAX_PROJECT_GROUP_DEPTH = 3 levels)
 * and workspace-scoped pinned/starred session lists in:
 *   {workspaceRootPath}/projects/groups.json
 *
 * Disk invariant:
 * - Project directories stay completely flat under {workspaceRootPath}/projects/{projectSlug}/.
 * - Regrouping, reordering, or disbanding a group NEVER moves or deletes project folders or sessions.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { atomicWriteFileSync, readJsonFileSync } from '../utils/files.ts';
import { debug } from '../utils/debug.ts';
import {
  ensureProjectsDir,
  getWorkspaceProjectsPath,
  loadWorkspaceProjects,
  saveProjectConfig,
} from './storage.ts';
import {
  MAX_PROJECT_GROUP_DEPTH,
  type CreateProjectGroupInput,
  type ProjectGroup,
  type ProjectTreeMetadata,
  type ProjectTreeReorderItem,
  type UpdateProjectGroupPatch,
} from './types.ts';

export const PROJECT_GROUPS_FILENAME = 'groups.json';

export function getProjectGroupsPath(workspaceRootPath: string): string {
  return join(getWorkspaceProjectsPath(workspaceRootPath), PROJECT_GROUPS_FILENAME);
}

export function createEmptyProjectTreeMetadata(): ProjectTreeMetadata {
  return {
    version: 1,
    groups: [],
    pinnedSessionIds: [],
    starredSessionIds: [],
  };
}

function dedupeStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string' || !item.trim() || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Pure graph helpers (reusable for validation without disk I/O).
 */

export function getProjectGroupDepth(
  groupsById: ReadonlyMap<string, Pick<ProjectGroup, 'id' | 'parentId'>>,
  groupId: string | null | undefined,
): number {
  if (!groupId) return 0;
  let depth = 0;
  const visited = new Set<string>();
  let cur: string | null | undefined = groupId;
  while (cur) {
    if (visited.has(cur)) break;
    visited.add(cur);
    const node = groupsById.get(cur);
    if (!node) break;
    depth++;
    cur = node.parentId ?? null;
  }
  return depth;
}

export function isProjectGroupDescendant(
  groupsById: ReadonlyMap<string, Pick<ProjectGroup, 'id' | 'parentId'>>,
  candidateDescendantId: string | null | undefined,
  ancestorId: string,
): boolean {
  if (!candidateDescendantId) return false;
  const visited = new Set<string>();
  let cur: string | null | undefined = candidateDescendantId;
  while (cur) {
    if (cur === ancestorId) return true;
    if (visited.has(cur)) break;
    visited.add(cur);
    cur = groupsById.get(cur)?.parentId ?? null;
  }
  return false;
}

/**
 * Height of a group's descendant subgroup subtree (0 = leaf group with no child groups).
 */
export function getProjectGroupSubtreeHeight(
  groups: readonly Pick<ProjectGroup, 'id' | 'parentId'>[],
  groupId: string,
  visited = new Set<string>(),
): number {
  if (visited.has(groupId)) return 0;
  visited.add(groupId);
  const children = groups.filter((g) => (g.parentId ?? null) === groupId);
  if (children.length === 0) return 0;
  let maxChild = 0;
  for (const child of children) {
    const h = 1 + getProjectGroupSubtreeHeight(groups, child.id, new Set(visited));
    if (h > maxChild) maxChild = h;
  }
  return maxChild;
}

export function validateGroupReparent(
  groups: readonly Pick<ProjectGroup, 'id' | 'parentId'>[],
  groupId: string,
  targetParentId: string | null,
  maxDepth = MAX_PROJECT_GROUP_DEPTH,
): { ok: true } | { ok: false; code: 'self' | 'cycle' | 'missing_parent' | 'max_depth' } {
  const byId = new Map(groups.map((g) => [g.id, g]));
  if (targetParentId === groupId) {
    return { ok: false, code: 'self' };
  }
  if (targetParentId !== null) {
    if (!byId.has(targetParentId)) {
      return { ok: false, code: 'missing_parent' };
    }
    if (isProjectGroupDescendant(byId, targetParentId, groupId)) {
      return { ok: false, code: 'cycle' };
    }
  }
  const parentDepth = getProjectGroupDepth(byId, targetParentId);
  const subtreeHeight = getProjectGroupSubtreeHeight(groups, groupId);
  if (parentDepth + 1 + subtreeHeight > maxDepth) {
    return { ok: false, code: 'max_depth' };
  }
  return { ok: true };
}

function sanitizeGroups(rawGroups: unknown): ProjectGroup[] {
  if (!Array.isArray(rawGroups)) return [];
  const valid: ProjectGroup[] = [];
  const seen = new Set<string>();
  const now = Date.now();

  for (let i = 0; i < rawGroups.length; i++) {
    const item = rawGroups[i] as Partial<ProjectGroup> | null | undefined;
    if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    seen.add(item.id);
    valid.push({
      id: item.id,
      name,
      parentId: typeof item.parentId === 'string' && item.parentId.trim() ? item.parentId : null,
      sortOrder: typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? item.sortOrder : i,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : now,
    });
  }

  // Repair dangling or cyclic parentIds defensively on read.
  const byId = new Map(valid.map((g) => [g.id, g]));
  for (const g of valid) {
    if (!g.parentId) continue;
    if (!byId.has(g.parentId) || g.parentId === g.id) {
      g.parentId = null;
      continue;
    }
    // Check for cycle
    const visited = new Set<string>([g.id]);
    let cur: string | null | undefined = g.parentId;
    let cyclic = false;
    while (cur) {
      if (visited.has(cur)) {
        cyclic = true;
        break;
      }
      visited.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
    if (cyclic) {
      g.parentId = null;
    }
  }

  return valid;
}

/**
 * Load workspace project tree metadata (groups + pinned/starred session IDs).
 */
export function loadProjectTreeMetadata(workspaceRootPath: string): ProjectTreeMetadata {
  const filePath = getProjectGroupsPath(workspaceRootPath);
  if (!existsSync(filePath)) {
    return createEmptyProjectTreeMetadata();
  }

  try {
    const raw = readJsonFileSync<Partial<ProjectTreeMetadata>>(filePath);
    return {
      version: 1,
      groups: sanitizeGroups(raw?.groups),
      pinnedSessionIds: dedupeStrings(raw?.pinnedSessionIds),
      starredSessionIds: dedupeStrings(raw?.starredSessionIds),
    };
  } catch (error) {
    debug('[loadProjectTreeMetadata] Failed to read groups.json:', error);
    return createEmptyProjectTreeMetadata();
  }
}

/**
 * Persist workspace project tree metadata atomically.
 */
export function saveProjectTreeMetadata(
  workspaceRootPath: string,
  metadata: ProjectTreeMetadata,
): ProjectTreeMetadata {
  ensureProjectsDir(workspaceRootPath);
  const normalized: ProjectTreeMetadata = {
    version: 1,
    groups: sanitizeGroups(metadata.groups),
    pinnedSessionIds: dedupeStrings(metadata.pinnedSessionIds),
    starredSessionIds: dedupeStrings(metadata.starredSessionIds),
  };
  atomicWriteFileSync(getProjectGroupsPath(workspaceRootPath), JSON.stringify(normalized, null, 2));
  return normalized;
}

/**
 * Create a new virtual project directory group (L1 root directory or nested subgroup up to depth 3).
 */
export function createProjectGroup(
  workspaceRootPath: string,
  input: CreateProjectGroupInput,
): { group: ProjectGroup; metadata: ProjectTreeMetadata } {
  const name = input.name?.trim() ?? '';
  if (!name) {
    throw new Error('Project group name is required');
  }

  const meta = loadProjectTreeMetadata(workspaceRootPath);
  const parentId = input.parentId?.trim() || null;

  if (parentId !== null) {
    const byId = new Map(meta.groups.map((g) => [g.id, g]));
    if (!byId.has(parentId)) {
      throw new Error(`Parent project group not found: ${parentId}`);
    }
    const parentDepth = getProjectGroupDepth(byId, parentId);
    if (parentDepth + 1 > MAX_PROJECT_GROUP_DEPTH) {
      throw new Error(`Maximum project group nesting depth (${MAX_PROJECT_GROUP_DEPTH}) exceeded`);
    }
  }

  const siblingOrders = meta.groups
    .filter((g) => (g.parentId ?? null) === parentId)
    .map((g) => g.sortOrder);
  const nextOrder = siblingOrders.length > 0 ? Math.max(...siblingOrders) + 1 : 0;
  const now = Date.now();

  const group: ProjectGroup = {
    id: `grp_${randomUUID().slice(0, 8)}`,
    name,
    parentId,
    sortOrder: nextOrder,
    createdAt: now,
    updatedAt: now,
  };

  const saved = saveProjectTreeMetadata(workspaceRootPath, {
    ...meta,
    groups: [...meta.groups, group],
  });

  return { group, metadata: saved };
}

/**
 * Rename, reparent, or reorder a single project group.
 */
export function updateProjectGroup(
  workspaceRootPath: string,
  groupId: string,
  patch: UpdateProjectGroupPatch,
): { group: ProjectGroup; metadata: ProjectTreeMetadata } {
  const meta = loadProjectTreeMetadata(workspaceRootPath);
  const index = meta.groups.findIndex((g) => g.id === groupId);
  if (index === -1) {
    throw new Error(`Project group not found: ${groupId}`);
  }

  const existing = meta.groups[index]!;
  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!nextName) {
    throw new Error('Project group name cannot be empty');
  }

  const nextParentId = patch.parentId !== undefined
    ? (patch.parentId?.trim() || null)
    : (existing.parentId ?? null);

  if (nextParentId !== (existing.parentId ?? null)) {
    const check = validateGroupReparent(meta.groups, groupId, nextParentId);
    if (!check.ok) {
      throw new Error(`Cannot move project group (${check.code})`);
    }
  }

  const updated: ProjectGroup = {
    ...existing,
    name: nextName,
    parentId: nextParentId,
    sortOrder: patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder,
    updatedAt: Date.now(),
  };

  const nextGroups = [...meta.groups];
  nextGroups[index] = updated;
  const saved = saveProjectTreeMetadata(workspaceRootPath, {
    ...meta,
    groups: nextGroups,
  });

  return { group: updated, metadata: saved };
}

/**
 * Non-destructively disband a project group:
 * - Direct child groups are promoted to the disbanded group's parent (or root level).
 * - Direct member projects are promoted to the disbanded group's parent (or standalone top-level).
 * - NO project folders, assets, MEMORY.md, or sessions are ever moved or deleted.
 */
export function disbandProjectGroup(
  workspaceRootPath: string,
  groupId: string,
): { metadata: ProjectTreeMetadata; updatedProjectsCount: number } {
  const meta = loadProjectTreeMetadata(workspaceRootPath);
  const target = meta.groups.find((g) => g.id === groupId);
  if (!target) {
    return { metadata: meta, updatedProjectsCount: 0 };
  }

  const fallbackParentId = target.parentId ?? null;
  const now = Date.now();

  const nextGroups = meta.groups
    .filter((g) => g.id !== groupId)
    .map((g) => ((g.parentId ?? null) === groupId
      ? { ...g, parentId: fallbackParentId, updatedAt: now }
      : g));

  const saved = saveProjectTreeMetadata(workspaceRootPath, {
    ...meta,
    groups: nextGroups,
  });

  let updatedProjectsCount = 0;
  const projects = loadWorkspaceProjects(workspaceRootPath);
  for (const project of projects) {
    if (project.config.groupId !== groupId) continue;
    const nextConfig = { ...project.config };
    if (fallbackParentId) {
      nextConfig.groupId = fallbackParentId;
    } else {
      delete nextConfig.groupId;
    }
    saveProjectConfig(workspaceRootPath, nextConfig);
    updatedProjectsCount++;
  }

  return { metadata: saved, updatedProjectsCount };
}

/**
 * Atomically apply drag-and-drop reorder / reparent mutations across groups and projects.
 * Validates the resulting group hierarchy against cycles and MAX_PROJECT_GROUP_DEPTH before writing.
 */
export function reorderProjectTree(
  workspaceRootPath: string,
  items: readonly ProjectTreeReorderItem[],
): { metadata: ProjectTreeMetadata; updatedProjectsCount: number } {
  const meta = loadProjectTreeMetadata(workspaceRootPath);
  const now = Date.now();

  const groupUpdates = new Map<string, ProjectTreeReorderItem>();
  const projectUpdates = new Map<string, ProjectTreeReorderItem>();
  for (const item of items) {
    if (item.kind === 'group') groupUpdates.set(item.id, item);
    else if (item.kind === 'project') projectUpdates.set(item.id, item);
  }

  // Build candidate next groups first and validate entire graph before persisting anything.
  const nextGroups = meta.groups.map((g) => {
    const update = groupUpdates.get(g.id);
    if (!update) return g;
    return {
      ...g,
      parentId: update.parentId || null,
      sortOrder: update.sortOrder,
      updatedAt: now,
    };
  });

  const nextById = new Map(nextGroups.map((g) => [g.id, g]));
  for (const g of nextGroups) {
    if (g.parentId) {
      if (!nextById.has(g.parentId)) {
        throw new Error(`Invalid target parent group: ${g.parentId}`);
      }
      if (g.parentId === g.id) {
        throw new Error(`Group cannot be its own parent: ${g.id}`);
      }
    }
    // Cycle detection + max depth validation
    const visited = new Set<string>();
    let cur: string | null | undefined = g.id;
    let depth = 0;
    while (cur) {
      if (visited.has(cur)) {
        throw new Error(`Cycle detected in project groups at ${g.id}`);
      }
      visited.add(cur);
      depth++;
      if (depth > MAX_PROJECT_GROUP_DEPTH) {
        throw new Error(`Maximum project group nesting depth (${MAX_PROJECT_GROUP_DEPTH}) exceeded`);
      }
      cur = nextById.get(cur)?.parentId ?? null;
    }
  }

  // Validate project target group IDs exist
  for (const update of projectUpdates.values()) {
    if (update.parentId && !nextById.has(update.parentId)) {
      throw new Error(`Invalid target project group: ${update.parentId}`);
    }
  }

  const saved = groupUpdates.size > 0
    ? saveProjectTreeMetadata(workspaceRootPath, { ...meta, groups: nextGroups })
    : meta;

  let updatedProjectsCount = 0;
  if (projectUpdates.size > 0) {
    const projects = loadWorkspaceProjects(workspaceRootPath);
    for (const project of projects) {
      const update = projectUpdates.get(project.config.id);
      if (!update) continue;
      const nextGroupId = update.parentId || undefined;
      if (project.config.groupId === nextGroupId && project.config.sortOrder === update.sortOrder) {
        continue;
      }
      const nextConfig = {
        ...project.config,
        sortOrder: update.sortOrder,
      };
      if (nextGroupId) {
        nextConfig.groupId = nextGroupId;
      } else {
        delete nextConfig.groupId;
      }
      saveProjectConfig(workspaceRootPath, nextConfig);
      updatedProjectsCount++;
    }
  }

  return { metadata: saved, updatedProjectsCount };
}

/**
 * Pin or unpin a session in the workspace navigator.
 */
export function setProjectTreeSessionPinned(
  workspaceRootPath: string,
  sessionId: string,
  pinned: boolean,
): ProjectTreeMetadata {
  const id = sessionId.trim();
  const meta = loadProjectTreeMetadata(workspaceRootPath);
  if (!id) return meta;
  const exists = meta.pinnedSessionIds.includes(id);
  if (pinned && exists) return meta;
  if (!pinned && !exists) return meta;

  const pinnedSessionIds = pinned
    ? [id, ...meta.pinnedSessionIds]
    : meta.pinnedSessionIds.filter((s) => s !== id);

  return saveProjectTreeMetadata(workspaceRootPath, {
    ...meta,
    pinnedSessionIds,
  });
}

/**
 * Star (favorite) or unstar a session in the workspace navigator.
 */
export function setProjectTreeSessionStarred(
  workspaceRootPath: string,
  sessionId: string,
  starred: boolean,
): ProjectTreeMetadata {
  const id = sessionId.trim();
  const meta = loadProjectTreeMetadata(workspaceRootPath);
  if (!id) return meta;
  const exists = meta.starredSessionIds.includes(id);
  if (starred && exists) return meta;
  if (!starred && !exists) return meta;

  const starredSessionIds = starred
    ? [id, ...meta.starredSessionIds]
    : meta.starredSessionIds.filter((s) => s !== id);

  return saveProjectTreeMetadata(workspaceRootPath, {
    ...meta,
    starredSessionIds,
  });
}
