/**
 * Jotai atoms for the active workspace's projects and virtual directory tree metadata.
 * Read on workspace switch and kept in sync via `projects:changed` and `projects:treeMetaChanged`.
 */

import { atom } from 'jotai'
import type { LoadedProject, ProjectTreeMetadata } from '@craft-agent/shared/projects/types'

export const EMPTY_PROJECT_TREE_META: ProjectTreeMetadata = {
  version: 1,
  groups: [],
  pinnedSessionIds: [],
  starredSessionIds: [],
}

export const projectsAtom = atom<LoadedProject[]>([])

export const projectTreeMetaAtom = atom<ProjectTreeMetadata>(EMPTY_PROJECT_TREE_META)
