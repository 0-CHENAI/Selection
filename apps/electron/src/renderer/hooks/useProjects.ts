/**
 * useProjects
 *
 * Loads workspace-scoped projects and virtual directory tree metadata
 * (groups + pinned/starred session lists), keeping them in sync via
 * `projects:changed` and `projects:treeMetaChanged` broadcasts.
 */

import { useState, useEffect, useCallback } from 'react'
import { useSetAtom } from 'jotai'
import { EMPTY_PROJECT_TREE_META, projectsAtom, projectTreeMetaAtom } from '@/atoms/projects'
import type { LoadedProject, ProjectGroup, ProjectTreeMetadata } from '@craft-agent/shared/projects/types'

export interface UseProjectsResult {
  projects: LoadedProject[]
  projectGroups: ProjectGroup[]
  pinnedSessionIds: string[]
  starredSessionIds: string[]
  treeMeta: ProjectTreeMetadata
  refresh: () => Promise<void>
}

function normalizeTreeMeta(raw: unknown): ProjectTreeMetadata {
  if (!raw || typeof raw !== 'object') return EMPTY_PROJECT_TREE_META
  const obj = raw as Partial<ProjectTreeMetadata>
  return {
    version: 1,
    groups: Array.isArray(obj.groups) ? obj.groups : [],
    pinnedSessionIds: Array.isArray(obj.pinnedSessionIds) ? obj.pinnedSessionIds : [],
    starredSessionIds: Array.isArray(obj.starredSessionIds) ? obj.starredSessionIds : [],
  }
}

export function useProjects(activeWorkspaceId: string | null | undefined): UseProjectsResult {
  const [projects, setProjects] = useState<LoadedProject[]>([])
  const [treeMeta, setTreeMeta] = useState<ProjectTreeMetadata>(EMPTY_PROJECT_TREE_META)
  const setProjectsAtom = useSetAtom(projectsAtom)
  const setProjectTreeMetaAtom = useSetAtom(projectTreeMetaAtom)

  const refresh = useCallback(async () => {
    if (!activeWorkspaceId) {
      setProjects([])
      setProjectsAtom([])
      setTreeMeta(EMPTY_PROJECT_TREE_META)
      setProjectTreeMetaAtom(EMPTY_PROJECT_TREE_META)
      return
    }
    try {
      const [projectsResult, metaResult] = await Promise.all([
        window.electronAPI.getProjects(activeWorkspaceId),
        window.electronAPI.getProjectTreeMeta?.(activeWorkspaceId) ?? Promise.resolve(EMPTY_PROJECT_TREE_META),
      ])
      const list = Array.isArray(projectsResult) ? (projectsResult as LoadedProject[]) : []
      const meta = normalizeTreeMeta(metaResult)
      setProjects(list)
      setProjectsAtom(list)
      setTreeMeta(meta)
      setProjectTreeMetaAtom(meta)
    } catch (err) {
      console.error('[useProjects] Failed to load projects:', err)
      setProjects([])
      setProjectsAtom([])
      setTreeMeta(EMPTY_PROJECT_TREE_META)
      setProjectTreeMetaAtom(EMPTY_PROJECT_TREE_META)
    }
  }, [activeWorkspaceId, setProjectsAtom, setProjectTreeMetaAtom])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!activeWorkspaceId) return
    const offProjects = window.electronAPI.onProjectsChanged((wsId: string, list: unknown) => {
      if (wsId !== activeWorkspaceId) return
      const next = Array.isArray(list) ? (list as LoadedProject[]) : []
      setProjects(next)
      setProjectsAtom(next)
    })
    const offMeta = window.electronAPI.onProjectTreeMetaChanged?.((wsId: string, rawMeta: unknown) => {
      if (wsId !== activeWorkspaceId) return
      const meta = normalizeTreeMeta(rawMeta)
      setTreeMeta(meta)
      setProjectTreeMetaAtom(meta)
    })
    return () => {
      if (typeof offProjects === 'function') offProjects()
      if (typeof offMeta === 'function') offMeta()
    }
  }, [activeWorkspaceId, setProjectsAtom, setProjectTreeMetaAtom])

  return {
    projects,
    projectGroups: treeMeta.groups,
    pinnedSessionIds: treeMeta.pinnedSessionIds,
    starredSessionIds: treeMeta.starredSessionIds,
    treeMeta,
    refresh,
  }
}
