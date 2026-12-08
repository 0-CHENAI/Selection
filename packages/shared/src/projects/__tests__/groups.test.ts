import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createProject,
  getProjectPath,
  loadProject,
  loadWorkspaceProjects,
  updateProject,
} from '../storage.ts';
import {
  createProjectGroup,
  disbandProjectGroup,
  getProjectGroupsPath,
  loadProjectTreeMetadata,
  reorderProjectTree,
  setProjectTreeSessionPinned,
  setProjectTreeSessionStarred,
  updateProjectGroup,
  validateGroupReparent,
} from '../groups.ts';
import { MAX_PROJECT_GROUP_DEPTH } from '../types.ts';

let tempDir: string;
let workspaceRoot: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'project-groups-test-'));
  workspaceRoot = join(tempDir, 'workspace');
});

afterEach(() => {
  if (tempDir && existsSync(tempDir)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('project groups & flat storage invariants', () => {
  it('stores groups.json beside flat project directories without interfering with loadWorkspaceProjects', () => {
    const p1 = createProject(workspaceRoot, { name: 'Alpha', workingDirectory: join(tempDir, 'alpha') });
    const { group: root } = createProjectGroup(workspaceRoot, { name: '2026 Priorities' });
    const p2 = createProject(workspaceRoot, {
      name: 'Beta',
      workingDirectory: join(tempDir, 'beta'),
      groupId: root.id,
    });

    expect(existsSync(getProjectGroupsPath(workspaceRoot))).toBe(true);
    expect(existsSync(getProjectPath(workspaceRoot, p1.slug))).toBe(true);
    expect(existsSync(getProjectPath(workspaceRoot, p2.slug))).toBe(true);

    const loaded = loadWorkspaceProjects(workspaceRoot);
    expect(loaded.map((p) => p.config.slug).sort()).toEqual([p1.slug, p2.slug].sort());
    expect(loadProject(workspaceRoot, p2.slug)?.config.groupId).toBe(root.id);
  });

  it('enforces 3-level nesting limit (L1 -> L2 -> L3) and blocks L4 creation', () => {
    expect(MAX_PROJECT_GROUP_DEPTH).toBe(3);
    const { group: l1 } = createProjectGroup(workspaceRoot, { name: 'L1 Root' });
    const { group: l2 } = createProjectGroup(workspaceRoot, { name: 'L2 Sub', parentId: l1.id });
    const { group: l3 } = createProjectGroup(workspaceRoot, { name: 'L3 SubSub', parentId: l2.id });

    expect(l1.parentId).toBeNull();
    expect(l2.parentId).toBe(l1.id);
    expect(l3.parentId).toBe(l2.id);

    expect(() => createProjectGroup(workspaceRoot, { name: 'L4 Illegal', parentId: l3.id })).toThrow(
      /Maximum project group nesting depth/,
    );
  });

  it('prevents self-parenting, cycles, and depth overflow on reparent and reorder', () => {
    const { group: rootA } = createProjectGroup(workspaceRoot, { name: 'Root A' });
    const { group: subA } = createProjectGroup(workspaceRoot, { name: 'Sub A', parentId: rootA.id });
    const { group: rootB } = createProjectGroup(workspaceRoot, { name: 'Root B' });
    const { group: subB } = createProjectGroup(workspaceRoot, { name: 'Sub B', parentId: rootB.id });

    const meta = loadProjectTreeMetadata(workspaceRoot);
    expect(validateGroupReparent(meta.groups, rootA.id, rootA.id)).toEqual({ ok: false, code: 'self' });
    expect(validateGroupReparent(meta.groups, rootA.id, subA.id)).toEqual({ ok: false, code: 'cycle' });
    // Moving rootA (height 1: rootA -> subA) into subB (depth 2) would put subA at depth 4
    expect(validateGroupReparent(meta.groups, rootA.id, subB.id)).toEqual({ ok: false, code: 'max_depth' });
    // Moving rootA (height 1) into rootB (depth 1) puts rootA at depth 2 and subA at depth 3 -> allowed!
    expect(validateGroupReparent(meta.groups, rootA.id, rootB.id)).toEqual({ ok: true });

    expect(() => updateProjectGroup(workspaceRoot, rootA.id, { parentId: subA.id })).toThrow(/cycle/);
    expect(() => reorderProjectTree(workspaceRoot, [
      { kind: 'group', id: rootA.id, parentId: subB.id, sortOrder: 0 },
    ])).toThrow(/Maximum project group nesting depth/);
  });

  it('non-destructively disbands a group by promoting child groups and projects without touching project folders', () => {
    const { group: root } = createProjectGroup(workspaceRoot, { name: 'Root' });
    const { group: sub } = createProjectGroup(workspaceRoot, { name: 'Sub', parentId: root.id });
    const { group: leaf } = createProjectGroup(workspaceRoot, { name: 'Leaf', parentId: sub.id });
    const projInSub = createProject(workspaceRoot, {
      name: 'Sub Project',
      workingDirectory: join(tempDir, 'sub-proj'),
      groupId: sub.id,
    });
    const projInRoot = createProject(workspaceRoot, {
      name: 'Root Project',
      workingDirectory: join(tempDir, 'root-proj'),
      groupId: root.id,
    });

    // Disband L2 subgroup -> its child group (leaf) and project promote to L1 root
    const res1 = disbandProjectGroup(workspaceRoot, sub.id);
    expect(res1.updatedProjectsCount).toBe(1);
    expect(res1.metadata.groups.find((g) => g.id === sub.id)).toBeUndefined();
    expect(res1.metadata.groups.find((g) => g.id === leaf.id)?.parentId).toBe(root.id);
    expect(loadProject(workspaceRoot, projInSub.slug)?.config.groupId).toBe(root.id);
    expect(existsSync(getProjectPath(workspaceRoot, projInSub.slug))).toBe(true);

    // Disband L1 root -> projects become standalone (no groupId) and folders stay intact
    const res2 = disbandProjectGroup(workspaceRoot, root.id);
    expect(res2.updatedProjectsCount).toBe(2);
    expect(res2.metadata.groups.find((g) => g.id === leaf.id)?.parentId).toBeNull();
    expect(loadProject(workspaceRoot, projInSub.slug)?.config.groupId).toBeUndefined();
    expect(loadProject(workspaceRoot, projInRoot.slug)?.config.groupId).toBeUndefined();
    expect(existsSync(getProjectPath(workspaceRoot, projInSub.slug))).toBe(true);
    expect(existsSync(getProjectPath(workspaceRoot, projInRoot.slug))).toBe(true);
  });

  it('reorders groups and projects atomically while keeping project folders flat on disk', () => {
    const { group: root } = createProjectGroup(workspaceRoot, { name: 'Root' });
    const { group: sub } = createProjectGroup(workspaceRoot, { name: 'Sub', parentId: root.id });
    const p1 = createProject(workspaceRoot, { name: 'One', workingDirectory: join(tempDir, 'one'), groupId: root.id });
    const p2 = createProject(workspaceRoot, { name: 'Two', workingDirectory: join(tempDir, 'two'), groupId: sub.id });

    const folderBefore1 = getProjectPath(workspaceRoot, p1.slug);
    const folderBefore2 = getProjectPath(workspaceRoot, p2.slug);

    const res = reorderProjectTree(workspaceRoot, [
      { kind: 'project', id: p1.id, parentId: sub.id, sortOrder: 0 },
      { kind: 'project', id: p2.id, parentId: root.id, sortOrder: 1 },
      { kind: 'group', id: sub.id, parentId: root.id, sortOrder: 0 },
    ]);

    expect(res.updatedProjectsCount).toBe(2);
    expect(loadProject(workspaceRoot, p1.slug)?.config.groupId).toBe(sub.id);
    expect(loadProject(workspaceRoot, p1.slug)?.config.sortOrder).toBe(0);
    expect(loadProject(workspaceRoot, p2.slug)?.config.groupId).toBe(root.id);
    expect(loadProject(workspaceRoot, p2.slug)?.config.sortOrder).toBe(1);
    // Flat disk paths did not move
    expect(loadProject(workspaceRoot, p1.slug)?.folderPath).toBe(folderBefore1);
    expect(loadProject(workspaceRoot, p2.slug)?.folderPath).toBe(folderBefore2);
  });

  it('supports updating project pin/star/groupId clearing via updateProject and session pin/star persistence', () => {
    const { group: root } = createProjectGroup(workspaceRoot, { name: 'Root' });
    const p = createProject(workspaceRoot, { name: 'PinnedProj', workingDirectory: join(tempDir, 'p'), groupId: root.id });

    const pinned = updateProject(workspaceRoot, p.slug, { pinned: true, starred: true });
    expect(pinned.pinned).toBe(true);
    expect(pinned.starred).toBe(true);
    expect(pinned.groupId).toBe(root.id);

    const ungrouped = updateProject(workspaceRoot, p.slug, { groupId: null });
    expect(ungrouped.groupId).toBeUndefined();

    setProjectTreeSessionPinned(workspaceRoot, 'sess_1', true);
    setProjectTreeSessionPinned(workspaceRoot, 'sess_2', true);
    setProjectTreeSessionStarred(workspaceRoot, 'sess_1', true);
    let meta = loadProjectTreeMetadata(workspaceRoot);
    expect(meta.pinnedSessionIds).toEqual(['sess_2', 'sess_1']);
    expect(meta.starredSessionIds).toEqual(['sess_1']);

    meta = setProjectTreeSessionPinned(workspaceRoot, 'sess_2', false);
    expect(meta.pinnedSessionIds).toEqual(['sess_1']);
    meta = setProjectTreeSessionStarred(workspaceRoot, 'sess_1', false);
    expect(meta.starredSessionIds).toEqual([]);
  });
});
