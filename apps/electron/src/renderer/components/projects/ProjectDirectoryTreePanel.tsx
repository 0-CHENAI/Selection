/**
 * ProjectDirectoryTreePanel — Column 2 internal directory tree navigator.
 *
 * Shown in the middle column when a top-level (L1) root directory is selected
 * in Column 1. Displays up to 3 total directory levels (Col 1 L1 -> Col 2 L2 -> Col 2 L3),
 * projects (monochrome Box, visually distinct from Folder/FolderOpen), and expandable sessions,
 * with:
 * - Top bar: directory title, Search, Sort (manual / recent / name), Favorites-only filter, Add menu
 * - Pinned section ("已置顶" — plain text label, hover-only unpin controls)
 * - Hover-only pin & star controls on projects and sessions
 * - Feishu Bitable-style 3-zone pointer-event drag-and-drop:
 *   - Direct whole-row drag without visible drag handles or invisible action-area dead walls
 *   - Zero dead zones across row gaps, expanded session rows, and whitespace below the list
 *   - Blue/accent insertion line with leading circle dot, folder drop-inside highlight box,
 *     450ms hover auto-expand on collapsed subgroups, session-to-project drag, cross-root
 *     drop onto Column 1 directories, viewport edge auto-scroll, and Esc to cancel
 */

import * as React from 'react'
import { createPortal } from 'react-dom'
import { formatDistanceToNowStrict } from 'date-fns'
import type { Locale } from 'date-fns'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeft,
  Box,
  Folder,
  FolderOpen,
  FolderPlus,
  ListTree,
  MessageSquare,
  MoreHorizontal,
  Pin,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  SquarePen,
  Star,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  MAX_PROJECT_GROUP_DEPTH,
  type LoadedProject,
  type ProjectGroup,
} from '@craft-agent/shared/projects/types'
import type { SessionMeta } from '@/atoms/sessions'
import { cn } from '@/lib/utils'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
  StyledContextMenuItem,
} from '@/components/ui/styled-context-menu'
import { ContextMenuProvider, DropdownMenuProvider } from '@/components/ui/menu-context'
import { RenameDialog } from '@/components/ui/rename-dialog'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { SessionSearchHeader } from '@/components/app-shell/SessionSearchHeader'
import { SessionMenu, type SessionMenuProjectOption } from '@/components/app-shell/SessionMenu'
import { CompletionUnreadMark, SessionRunningMark } from '@/components/app-shell/CompletionUnreadMark'
import { getSessionTitle, shortTimeLocale } from '@/utils/session'
import * as storage from '@/lib/local-storage'
import { ProjectGroupActions, ProjectGroupMenuItems } from './ProjectGroupActions'
import { ProjectFolderActions, ProjectFolderMenuItems } from './ProjectFolderActions'
import {
  computeTreeReorderUpdates,
  getDescendantGroupIds,
  getGroupAttention,
  getGroupPathSegments,
  getProjectsInGroupSubtree,
  getSortedChildrenOfGroup,
  type ProjectTreeSortMode,
} from './project-tree-model'
import {
  computeReorderedPinnedKeys,
  makePinnedKey,
  orderPinnedItems,
  solveProjectTreeDropPlan,
  type ComputedDropPlan,
  type DropLabelKey,
  type MeasuredCol1RootTarget,
  type MeasuredPinnedRow,
  type MeasuredTreeRow,
  type PinnedDragKind,
  type TreeDragKind,
} from './project-tree-dnd'

const DEFAULT_VISIBLE_SESSIONS = 3
const HOVER_EXPAND_DELAY_MS = 450
const DRAG_THRESHOLD_PX = 4
const AUTO_SCROLL_EDGE_PX = 36
const AUTO_SCROLL_SPEED_PX = 8

type ProjectTreeViewMode = 'tree' | 'explorer'

type ExplorerLocation =
  | { kind: 'group'; groupId: string }
  | { kind: 'project'; projectId: string }

interface DragOverlayState {
  dragKind: TreeDragKind
  dragId: string
  dragName: string
  dragSource: 'tree' | 'pinned'
  x: number
  y: number
  plan: ComputedDropPlan | null
  labelText: string
}

type PinnedListItem =
  | { kind: 'project'; id: string; project: LoadedProject }
  | { kind: 'session'; id: string; session: SessionMeta }

export interface ProjectDirectoryTreePanelProps {
  workspaceId: string
  rootGroup: ProjectGroup
  projectGroups: readonly ProjectGroup[]
  projects: readonly LoadedProject[]
  sessions: readonly SessionMeta[]
  pinnedSessionIds: readonly string[]
  starredSessionIds: readonly string[]
  activeSessionId?: string | null
  activeProjectId?: string | null
  unreadProjectIds: ReadonlySet<string>
  runningProjectIds: ReadonlySet<string>
  compensateForStoplight?: boolean
  searchFocusRequest?: number
  projectMenuOptions: SessionMenuProjectOption[]
  hasTransferTargets?: boolean
  onSelectSession: (sessionId: string) => void
  onNewSessionInProject: (projectId: string) => void
  onOpenProjectSettings: (slug: string) => void
  onCreateSubgroup: (parentGroupId: string) => void
  onCreateProjectInGroup: (groupId: string) => void
  onRenameSession: (sessionId: string, name: string) => void
  onMarkSessionUnread: (sessionId: string) => void
  onOpenSessionInNewWindow: (session: SessionMeta) => void
  onSendSessionToWorkspace: (sessionIds: string[]) => void
  onSetSessionProjectId: (sessionId: string, projectId: string | null) => void
  onDeleteSession: (sessionId: string) => Promise<boolean>
}

export function ProjectDirectoryTreePanel({
  workspaceId,
  rootGroup,
  projectGroups,
  projects,
  sessions,
  pinnedSessionIds,
  starredSessionIds,
  activeSessionId,
  activeProjectId,
  unreadProjectIds,
  runningProjectIds,
  compensateForStoplight = false,
  searchFocusRequest = 0,
  projectMenuOptions,
  hasTransferTargets = false,
  onSelectSession,
  onNewSessionInProject,
  onOpenProjectSettings,
  onCreateSubgroup,
  onCreateProjectInGroup,
  onRenameSession,
  onMarkSessionUnread,
  onOpenSessionInNewWindow,
  onSendSessionToWorkspace,
  onSetSessionProjectId,
  onDeleteSession,
}: ProjectDirectoryTreePanelProps) {
  const { t } = useTranslation()

  // Search, sort, and favorites-only controls
  const [searchOpen, setSearchOpen] = React.useState(false)
  const [searchQuery, setSearchQuery] = React.useState('')
  const [favOnly, setFavOnly] = React.useState(false)
  const [sortMode, setSortMode] = React.useState<ProjectTreeSortMode>(() =>
    storage.get<ProjectTreeSortMode>(storage.KEYS.projectTreeSort, 'manual', workspaceId),
  )
  const [viewMode, setViewMode] = React.useState<ProjectTreeViewMode>(() =>
    storage.get<ProjectTreeViewMode>(storage.KEYS.projectTreeViewMode, 'tree', workspaceId),
  )
  const [pinnedOrder, setPinnedOrder] = React.useState<string[]>(() =>
    storage.get<string[]>(storage.KEYS.projectTreePinnedOrder, [], workspaceId),
  )
  const [explorerLocation, setExplorerLocation] = React.useState<ExplorerLocation>({
    kind: 'group',
    groupId: rootGroup.id,
  })
  const searchInputRef = React.useRef<HTMLInputElement>(null)

  // Expanded subgroups & projects persisted per workspace
  const [expandedIds, setExpandedIds] = React.useState<Set<string>>(() => {
    const saved = storage.get<string[]>(storage.KEYS.projectTreeExpanded, [], workspaceId)
    return new Set(saved)
  })
  // Track projects whose session list is expanded beyond DEFAULT_VISIBLE_SESSIONS
  const [showAllSessionsByProject, setShowAllSessionsByProject] = React.useState<Set<string>>(() => new Set())

  // Rename dialog states (kept outside ContextMenu so dialogs stay mounted after menu closes)
  const [renameSession, setRenameSession] = React.useState<{ id: string; name: string } | null>(null)
  const [renameGroup, setRenameGroup] = React.useState<{ id: string; name: string } | null>(null)
  const [renameProject, setRenameProject] = React.useState<{ slug: string; name: string } | null>(null)

  // Sync persisted workspace preferences on workspace switch
  React.useEffect(() => {
    setSortMode(storage.get<ProjectTreeSortMode>(storage.KEYS.projectTreeSort, 'manual', workspaceId))
    setViewMode(storage.get<ProjectTreeViewMode>(storage.KEYS.projectTreeViewMode, 'tree', workspaceId))
    setPinnedOrder(storage.get<string[]>(storage.KEYS.projectTreePinnedOrder, [], workspaceId))
    const saved = storage.get<string[]>(storage.KEYS.projectTreeExpanded, [], workspaceId)
    setExpandedIds(new Set(saved))
  }, [workspaceId])

  // Clear search query & reset Explorer location when switching root directories
  React.useEffect(() => {
    setSearchQuery('')
    setExplorerLocation({ kind: 'group', groupId: rootGroup.id })
  }, [rootGroup.id])

  // Open & focus directory search when Cmd/Ctrl+F fires
  const prevSearchFocusRef = React.useRef(searchFocusRequest)
  React.useEffect(() => {
    if (searchFocusRequest > prevSearchFocusRef.current) {
      setSearchOpen(true)
      setTimeout(() => searchInputRef.current?.focus(), 0)
    }
    prevSearchFocusRef.current = searchFocusRequest
  }, [searchFocusRequest])

  const persistSortMode = React.useCallback((next: ProjectTreeSortMode) => {
    setSortMode(next)
    storage.set(storage.KEYS.projectTreeSort, next, workspaceId)
  }, [workspaceId])

  const persistViewMode = React.useCallback((next: ProjectTreeViewMode) => {
    setViewMode(next)
    storage.set(storage.KEYS.projectTreeViewMode, next, workspaceId)
  }, [workspaceId])

  const persistPinnedOrder = React.useCallback((next: string[]) => {
    setPinnedOrder(next)
    storage.set(storage.KEYS.projectTreePinnedOrder, next, workspaceId)
  }, [workspaceId])

  const removeFromPinnedOrder = React.useCallback((kind: PinnedDragKind, id: string) => {
    const key = makePinnedKey(kind, id)
    setPinnedOrder((prev) => {
      if (!prev.includes(key)) return prev
      const next = prev.filter((k) => k !== key)
      storage.set(storage.KEYS.projectTreePinnedOrder, next, workspaceId)
      return next
    })
  }, [workspaceId])

  const collapseWithDescendants = React.useCallback((next: Set<string>, id: string) => {
    next.delete(id)
    // When collapsing a parent folder, also collapse all nested subfolders and projects
    // so re-expanding the parent reveals children in a clean collapsed state.
    if (projectGroups.some((g) => g.id === id)) {
      const descendantGroups = getDescendantGroupIds(projectGroups, id)
      for (const gid of descendantGroups) next.delete(gid)
      const descendantProjects = getProjectsInGroupSubtree(projects, projectGroups, id)
      for (const proj of descendantProjects) next.delete(proj.config.id)
    }
  }, [projectGroups, projects])

  const toggleExpanded = React.useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) collapseWithDescendants(next, id)
      else next.add(id)
      storage.set(storage.KEYS.projectTreeExpanded, [...next], workspaceId)
      return next
    })
  }, [workspaceId, collapseWithDescendants])

  const setExpanded = React.useCallback((id: string, expanded: boolean) => {
    setExpandedIds((prev) => {
      if (prev.has(id) === expanded) return prev
      const next = new Set(prev)
      if (expanded) next.add(id)
      else collapseWithDescendants(next, id)
      storage.set(storage.KEYS.projectTreeExpanded, [...next], workspaceId)
      return next
    })
  }, [workspaceId, collapseWithDescendants])

  const toggleShowAllSessions = React.useCallback((projectId: string) => {
    setShowAllSessionsByProject((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }, [])

  // Derived data for this root directory
  const pinnedSessionSet = React.useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds])
  const starredSessionSet = React.useMemo(() => new Set(starredSessionIds), [starredSessionIds])

  const subtreeGroupIds = React.useMemo(
    () => getDescendantGroupIds(projectGroups, rootGroup.id),
    [projectGroups, rootGroup.id],
  )
  const dirProjects = React.useMemo(
    () => getProjectsInGroupSubtree(projects, projectGroups, rootGroup.id),
    [projects, projectGroups, rootGroup.id],
  )
  const dirProjectById = React.useMemo(
    () => new Map(dirProjects.map((p) => [p.config.id, p])),
    [dirProjects],
  )
  const dirGroupById = React.useMemo(
    () => new Map(projectGroups.filter((g) => subtreeGroupIds.has(g.id)).map((g) => [g.id, g])),
    [projectGroups, subtreeGroupIds],
  )

  const dirSessions = React.useMemo(
    () => sessions.filter((s) => !s.hidden && !s.isArchived && !!s.projectId && dirProjectById.has(s.projectId)),
    [sessions, dirProjectById],
  )

  const sessionsByProject = React.useMemo(() => {
    const map = new Map<string, SessionMeta[]>()
    for (const s of dirSessions) {
      if (!s.projectId) continue
      const list = map.get(s.projectId)
      if (list) list.push(s)
      else map.set(s.projectId, [s])
    }
    for (const [pid, list] of map) {
      const sorted = list.slice().sort((a, b) => {
        if (sortMode === 'name') {
          return getSessionTitle(a).localeCompare(getSessionTitle(b), undefined, { numeric: true, sensitivity: 'base' })
        }
        return (b.lastMessageAt ?? b.createdAt ?? 0) - (a.lastMessageAt ?? a.createdAt ?? 0)
      })
      map.set(pid, sorted)
    }
    return map
  }, [dirSessions, sortMode])

  const projectActivityMs = React.useMemo(() => {
    const map = new Map<string, number>()
    for (const s of dirSessions) {
      if (!s.projectId) continue
      const ts = s.lastMessageAt ?? s.createdAt ?? 0
      const prev = map.get(s.projectId) ?? 0
      if (ts > prev) map.set(s.projectId, ts)
    }
    return map
  }, [dirSessions])

  // Self-healing Explorer location + breadcrumbs (always valid even after delete/disband/move)
  const effectiveExplorerLocation = React.useMemo<ExplorerLocation>(() => {
    if (explorerLocation.kind === 'project') {
      if (dirProjectById.has(explorerLocation.projectId)) return explorerLocation
      return { kind: 'group', groupId: rootGroup.id }
    }
    if (dirGroupById.has(explorerLocation.groupId)) return explorerLocation
    return { kind: 'group', groupId: rootGroup.id }
  }, [explorerLocation, dirProjectById, dirGroupById, rootGroup.id])

  const explorerCurrentProject = React.useMemo(
    () => (effectiveExplorerLocation.kind === 'project'
      ? (dirProjectById.get(effectiveExplorerLocation.projectId) ?? null)
      : null),
    [effectiveExplorerLocation, dirProjectById],
  )

  const explorerCurrentGroupId = React.useMemo(() => {
    if (effectiveExplorerLocation.kind === 'group') return effectiveExplorerLocation.groupId
    const parentGroupId = explorerCurrentProject?.config.groupId
    return parentGroupId && dirGroupById.has(parentGroupId) ? parentGroupId : rootGroup.id
  }, [effectiveExplorerLocation, explorerCurrentProject, dirGroupById, rootGroup.id])

  const explorerPathSegments = React.useMemo(() => {
    const crumbs: Array<{ kind: 'group'; id: string; name: string } | { kind: 'project'; id: string; name: string }> = []
    const visited = new Set<string>()
    let curGroupId: string | null = explorerCurrentGroupId
    const groupChain: Array<{ kind: 'group'; id: string; name: string }> = []
    while (curGroupId && !visited.has(curGroupId)) {
      visited.add(curGroupId)
      const g = dirGroupById.get(curGroupId)
      if (!g) break
      groupChain.push({ kind: 'group', id: g.id, name: g.name })
      if (g.id === rootGroup.id) break
      curGroupId = g.parentId ?? null
    }
    groupChain.reverse()
    if (groupChain.length === 0 || groupChain[0]!.id !== rootGroup.id) {
      crumbs.push({ kind: 'group', id: rootGroup.id, name: rootGroup.name })
    } else {
      crumbs.push(...groupChain)
    }
    if (explorerCurrentProject) {
      crumbs.push({ kind: 'project', id: explorerCurrentProject.config.id, name: explorerCurrentProject.config.name })
    }
    return crumbs
  }, [explorerCurrentGroupId, explorerCurrentProject, dirGroupById, rootGroup.id, rootGroup.name])

  const explorerCurrentGroupDepth = React.useMemo(() => {
    let depth = 0
    const visited = new Set<string>()
    let cur: string | null = explorerCurrentGroupId
    while (cur && !visited.has(cur)) {
      visited.add(cur)
      const g = dirGroupById.get(cur)
      if (!g) break
      depth++
      if (g.id === rootGroup.id) break
      cur = g.parentId ?? null
    }
    return Math.max(1, depth)
  }, [explorerCurrentGroupId, dirGroupById, rootGroup.id])

  const activeContainerGroupId = viewMode === 'explorer' ? explorerCurrentGroupId : rootGroup.id
  const canCreateSubgroupInActiveContainer = viewMode === 'explorer'
    ? explorerCurrentGroupDepth < MAX_PROJECT_GROUP_DEPTH
    : true

  const handleExplorerGoUp = React.useCallback(() => {
    if (explorerPathSegments.length <= 1) return
    const parentCrumb = explorerPathSegments[explorerPathSegments.length - 2]!
    if (parentCrumb.kind === 'group') {
      setExplorerLocation({ kind: 'group', groupId: parentCrumb.id })
    }
  }, [explorerPathSegments])

  // Track available Explorer breadcrumb width so the last (current) segment ALWAYS takes priority
  const [breadcrumbTrackEl, setBreadcrumbTrackEl] = React.useState<HTMLDivElement | null>(null)
  const [breadcrumbWidth, setBreadcrumbWidth] = React.useState<number>(240)

  React.useLayoutEffect(() => {
    if (!breadcrumbTrackEl) return
    const update = () => {
      const next = Math.floor(breadcrumbTrackEl.clientWidth)
      if (next > 0) setBreadcrumbWidth(next)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(breadcrumbTrackEl)
    return () => ro.disconnect()
  }, [breadcrumbTrackEl])

  const explorerBreadcrumbLayout = React.useMemo(() => {
    if (explorerPathSegments.length <= 1) {
      return {
        hiddenAncestors: [] as typeof explorerPathSegments,
        visibleAncestors: [] as typeof explorerPathSegments,
        current: explorerPathSegments[0] ?? null,
      }
    }
    const estimateWidth = (name: string) => {
      let px = 12
      for (const ch of name) {
        px += ch.charCodeAt(0) > 0x2e7f ? 12.5 : 7
      }
      return Math.ceil(px)
    }
    const SEP_W = 10
    const ELLIPSIS_W = 24
    const current = explorerPathSegments[explorerPathSegments.length - 1]!
    const ancestors = explorerPathSegments.slice(0, -1)
    const avail = Math.max(80, breadcrumbWidth)
    // Always reserve space for the last (current) segment first
    let used = Math.min(estimateWidth(current.name), Math.max(64, avail - ELLIPSIS_W - SEP_W))

    const visibleAncestors: typeof explorerPathSegments = []
    let firstVisibleIdx = ancestors.length
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const crumb = ancestors[i]!
      const crumbW = Math.min(estimateWidth(crumb.name), 120)
      const needsEllipsis = i > 0 ? (ELLIPSIS_W + SEP_W) : 0
      if (used + SEP_W + crumbW + needsEllipsis <= avail) {
        used += SEP_W + crumbW
        visibleAncestors.unshift(crumb)
        firstVisibleIdx = i
      } else {
        break
      }
    }
    return {
      hiddenAncestors: ancestors.slice(0, firstVisibleIdx),
      visibleAncestors,
      current,
    }
  }, [explorerPathSegments, breadcrumbWidth])

  // When a brand-new draft project is targeted in Explorer mode, drill straight into it once
  const prevDraftProjectIdRef = React.useRef<string | null>(null)
  React.useEffect(() => {
    const nextDraftProjectId = !activeSessionId ? (activeProjectId ?? null) : null
    if (
      viewMode === 'explorer'
      && nextDraftProjectId
      && nextDraftProjectId !== prevDraftProjectIdRef.current
      && dirProjectById.has(nextDraftProjectId)
    ) {
      setExplorerLocation({ kind: 'project', projectId: nextDraftProjectId })
    }
    prevDraftProjectIdRef.current = nextDraftProjectId
  }, [viewMode, activeSessionId, activeProjectId, dirProjectById])

  // Auto-expand the ancestor chain of the active session or active draft project so the user always sees context
  React.useEffect(() => {
    const targetProjectId = activeSessionId
      ? dirSessions.find((s) => s.id === activeSessionId)?.projectId
      : activeProjectId
    if (!targetProjectId) return
    const proj = dirProjectById.get(targetProjectId)
    if (!proj) return
    setExpandedIds((prev) => {
      const toAdd: string[] = []
      if (!prev.has(proj.config.id)) toAdd.push(proj.config.id)
      let gid = proj.config.groupId ?? null
      while (gid && gid !== rootGroup.id) {
        if (!prev.has(gid)) toAdd.push(gid)
        gid = dirGroupById.get(gid)?.parentId ?? null
      }
      if (toAdd.length === 0) return prev
      const next = new Set(prev)
      for (const id of toAdd) next.add(id)
      storage.set(storage.KEYS.projectTreeExpanded, [...next], workspaceId)
      return next
    })
  }, [activeSessionId, activeProjectId, dirSessions, dirProjectById, dirGroupById, rootGroup.id, workspaceId])

  // Pin / Star mutation helpers
  const handleToggleProjectPin = React.useCallback(async (project: LoadedProject) => {
    try {
      const nextPinned = !project.config.pinned
      await window.electronAPI.updateProject(workspaceId, project.config.slug, {
        pinned: nextPinned,
      })
      if (!nextPinned) removeFromPinnedOrder('project', project.config.id)
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }, [workspaceId, removeFromPinnedOrder, t])

  const handleToggleProjectStar = React.useCallback(async (project: LoadedProject) => {
    try {
      await window.electronAPI.updateProject(workspaceId, project.config.slug, {
        starred: !project.config.starred,
      })
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }, [workspaceId, t])

  const handleToggleSessionPin = React.useCallback(async (sessionId: string) => {
    try {
      const currentlyPinned = pinnedSessionSet.has(sessionId)
      await window.electronAPI.setProjectTreeSessionPinned(workspaceId, sessionId, !currentlyPinned)
      if (currentlyPinned) removeFromPinnedOrder('session', sessionId)
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }, [workspaceId, pinnedSessionSet, removeFromPinnedOrder, t])

  const handleToggleSessionStar = React.useCallback(async (sessionId: string) => {
    try {
      const currentlyStarred = starredSessionSet.has(sessionId)
      await window.electronAPI.setProjectTreeSessionStarred(workspaceId, sessionId, !currentlyStarred)
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }, [workspaceId, starredSessionSet, t])

  // ===== Filtering & Pinned computations =====
  const q = searchQuery.trim().toLowerCase()
  const isFiltered = Boolean(q || favOnly)

  const pinnedProjects = React.useMemo(
    () => dirProjects.filter((p) =>
      Boolean(p.config.pinned)
      && (!favOnly || Boolean(p.config.starred))
      && (!q || p.config.name.toLowerCase().includes(q)),
    ),
    [dirProjects, favOnly, q],
  )

  const pinnedSessions = React.useMemo(() => {
    const byId = new Map(dirSessions.map((s) => [s.id, s]))
    const ordered: SessionMeta[] = []
    for (const id of pinnedSessionIds) {
      const s = byId.get(id)
      if (!s) continue
      if (favOnly && !starredSessionSet.has(s.id)) continue
      if (q && !getSessionTitle(s).toLowerCase().includes(q)) continue
      ordered.push(s)
    }
    return ordered
  }, [dirSessions, pinnedSessionIds, favOnly, starredSessionSet, q])

  const orderedPinnedItems = React.useMemo<PinnedListItem[]>(() => {
    const combined: PinnedListItem[] = [
      ...pinnedProjects.map((project): PinnedListItem => ({ kind: 'project', id: project.config.id, project })),
      ...pinnedSessions.map((session): PinnedListItem => ({ kind: 'session', id: session.id, session })),
    ]
    return orderPinnedItems(combined, pinnedOrder)
  }, [pinnedProjects, pinnedSessions, pinnedOrder])

  const orderedPinnedKeys = React.useMemo(
    () => orderedPinnedItems.map((item) => makePinnedKey(item.kind, item.id)),
    [orderedPinnedItems],
  )

  // ===== Feishu Bitable-style 3-zone Pointer-Event Drag-and-Drop =====
  const scrollViewportRef = React.useRef<HTMLDivElement>(null)
  const pinnedZoneRef = React.useRef<HTMLDivElement>(null)
  const treeZoneRef = React.useRef<HTMLDivElement>(null)
  const [dragOverlay, setDragOverlay] = React.useState<DragOverlayState | null>(null)
  const highlightedCol1ElRef = React.useRef<HTMLElement | null>(null)
  const dragSessionRef = React.useRef<{
    active: boolean
    kind: TreeDragKind | null
    id: string | null
    name: string
    source: 'tree' | 'pinned'
    currentProjectId: string | null
    startX: number
    startY: number
    plan: ComputedDropPlan | null
    hoverGroupId: string | null
    hoverTimer: ReturnType<typeof setTimeout> | null
    autoScrollRaf: number | null
    lastPointerX: number
    lastPointerY: number
    suppressClick: boolean
  }>({
    active: false,
    kind: null,
    id: null,
    name: '',
    source: 'tree',
    currentProjectId: null,
    startX: 0,
    startY: 0,
    plan: null,
    hoverGroupId: null,
    hoverTimer: null,
    autoScrollRaf: null,
    lastPointerX: 0,
    lastPointerY: 0,
    suppressClick: false,
  })

  // Keep latest reactive refs for window pointer listeners
  const latestRef = React.useRef({
    projectGroups,
    projects,
    rootGroup,
    activeContainerGroupId,
    viewMode,
    expandedIds,
    pinnedOrder,
    orderedPinnedKeys,
    pinnedSessionSet,
    workspaceId,
    t,
    setExpanded,
    persistSortMode,
    persistPinnedOrder,
    onSetSessionProjectId,
  })
  latestRef.current = {
    projectGroups,
    projects,
    rootGroup,
    activeContainerGroupId,
    viewMode,
    expandedIds,
    pinnedOrder,
    orderedPinnedKeys,
    pinnedSessionSet,
    workspaceId,
    t,
    setExpanded,
    persistSortMode,
    persistPinnedOrder,
    onSetSessionProjectId,
  }

  const formatDropLabel = React.useCallback((label: DropLabelKey): string => {
    const tr = latestRef.current.t
    switch (label.type) {
      case 'into': return tr('projectTree.dropInto', { name: label.name })
      case 'firstIn': return tr('projectTree.dropFirstIn', { name: label.name })
      case 'before': return tr('projectTree.dropBefore', { name: label.name })
      case 'after': return tr('projectTree.dropAfter', { name: label.name })
      case 'outdentRoot': return tr('projectTree.dropOutdentRoot')
      case 'atEnd': return tr('projectTree.dropAtEnd')
      case 'invalid':
        if (label.code === 'self') return tr('projectTree.dropInvalidSelf')
        if (label.code === 'cycle') return tr('projectTree.dropInvalidCycle')
        return tr('projectTree.dropInvalidMaxDepth')
    }
  }, [])

  const clearCol1Highlight = React.useCallback(() => {
    const prev = highlightedCol1ElRef.current
    if (prev) {
      prev.style.outline = ''
      prev.style.outlineOffset = ''
      prev.style.backgroundColor = ''
      highlightedCol1ElRef.current = null
    }
  }, [])

  const applyCol1Highlight = React.useCallback((targetGroupId: string | null, ok: boolean) => {
    clearCol1Highlight()
    if (!targetGroupId || typeof document === 'undefined') return
    const escaped = CSS.escape(targetGroupId)
    const el = document.querySelector<HTMLElement>(`[data-explorer-crumb-group-id="${escaped}"]`)
      ?? document.querySelector<HTMLElement>(`[data-col1-root-group-id="${escaped}"]`)
    if (!el) return
    el.style.outline = ok ? '1.5px solid var(--accent)' : '1.5px solid var(--destructive)'
    el.style.outlineOffset = '-1.5px'
    el.style.backgroundColor = ok
      ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
      : 'color-mix(in srgb, var(--destructive) 12%, transparent)'
    highlightedCol1ElRef.current = el
  }, [clearCol1Highlight])

  const clearHoverTimer = React.useCallback(() => {
    const d = dragSessionRef.current
    if (d.hoverTimer) {
      clearTimeout(d.hoverTimer)
      d.hoverTimer = null
    }
    d.hoverGroupId = null
  }, [])

  const stopAutoScroll = React.useCallback(() => {
    const d = dragSessionRef.current
    if (d.autoScrollRaf !== null) {
      cancelAnimationFrame(d.autoScrollRaf)
      d.autoScrollRaf = null
    }
  }, [])

  const measureAndSolvePlan = React.useCallback((clientX: number, clientY: number): ComputedDropPlan | null => {
    const zone = treeZoneRef.current
    const pinnedZone = pinnedZoneRef.current
    const viewport = scrollViewportRef.current ?? zone ?? pinnedZone
    const d = dragSessionRef.current
    if ((!zone && !pinnedZone) || !viewport || !d.id || !d.kind) return null

    const { projectGroups: groups, activeContainerGroupId: containerGroupId } = latestRef.current
    const vpRect = viewport.getBoundingClientRect()

    const rowEls = zone ? Array.from(zone.querySelectorAll<HTMLElement>('[data-tree-row-kind]')) : []
    const rows: MeasuredTreeRow[] = rowEls.map((el) => {
      const r = el.getBoundingClientRect()
      return {
        kind: el.dataset.treeRowKind as TreeDragKind,
        id: el.dataset.treeRowId ?? '',
        name: el.dataset.treeRowName ?? '',
        parentId: el.dataset.treeParentId || containerGroupId,
        depth: Number(el.dataset.treeDepth || 0),
        expanded: el.dataset.treeExpanded === '1',
        hasChildren: el.dataset.treeHasChildren === '1',
        rect: {
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
        },
      }
    })

    const pinnedZoneRect = pinnedZone
      ? (() => {
          const r = pinnedZone.getBoundingClientRect()
          return {
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
          }
        })()
      : null

    const pinnedRows: MeasuredPinnedRow[] = pinnedZone
      ? Array.from(pinnedZone.querySelectorAll<HTMLElement>('[data-pinned-row-kind]')).map((el) => {
          const r = el.getBoundingClientRect()
          return {
            kind: el.dataset.pinnedRowKind as PinnedDragKind,
            id: el.dataset.pinnedRowId ?? '',
            name: el.dataset.pinnedRowName ?? '',
            rect: {
              top: r.top,
              bottom: r.bottom,
              left: r.left,
              right: r.right,
              width: r.width,
              height: r.height,
            },
          }
        })
      : []

    const col1RootTargets: MeasuredCol1RootTarget[] = []
    if (d.kind !== 'session') {
      const seenTargetIds = new Set<string>()
      const addTarget = (id: string, name: string, el: HTMLElement) => {
        if (!id || seenTargetIds.has(id)) return
        seenTargetIds.add(id)
        const r = el.getBoundingClientRect()
        col1RootTargets.push({
          id,
          name,
          rect: {
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
          },
        })
      }
      // Explorer breadcrumb ancestor chips take priority when hovered
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-explorer-crumb-group-id]'))) {
        addTarget(el.dataset.explorerCrumbGroupId ?? '', el.dataset.explorerCrumbGroupName ?? '', el)
      }
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-col1-root-group-id]'))) {
        addTarget(el.dataset.col1RootGroupId ?? '', el.dataset.col1RootGroupName ?? '', el)
      }
    }

    return solveProjectTreeDropPlan({
      dragKind: d.kind,
      dragId: d.id,
      dragCurrentProjectId: d.currentProjectId,
      pointerX: clientX,
      pointerY: clientY,
      viewportRect: {
        top: vpRect.top,
        bottom: vpRect.bottom,
        left: vpRect.left,
        right: vpRect.right,
        width: vpRect.width,
        height: vpRect.height,
      },
      rows,
      pinnedZoneRect,
      pinnedRows,
      col1RootTargets,
      rootGroupId: containerGroupId,
      groups,
    })
  }, [])

  const finishDragCleanupRef = React.useRef<() => void>(() => {})

  const beginNodeDrag = React.useCallback((
    e: React.PointerEvent,
    kind: TreeDragKind,
    id: string,
    name: string,
    currentProjectId: string | null = null,
    source: 'tree' | 'pinned' = 'tree',
  ) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('[data-no-drag]')) return
    if (searchQuery.trim() || favOnly) return

    // Prevent Chromium native text/element drag from hijacking the gesture
    e.preventDefault()

    // Ensure no stale drag listeners exist
    finishDragCleanupRef.current()

    const d = dragSessionRef.current
    d.kind = kind
    d.id = id
    d.name = name
    d.source = source
    d.currentProjectId = currentProjectId
    d.startX = e.clientX
    d.startY = e.clientY
    d.lastPointerX = e.clientX
    d.lastPointerY = e.clientY
    d.active = false
    d.plan = null

    const updateFromPointer = (clientX: number, clientY: number) => {
      if (!d.id || !d.kind) return
      const plan = measureAndSolvePlan(clientX, clientY)
      d.plan = plan

      // Highlight Column 1 root directory if hovering across columns
      if (plan?.isCol1Target && plan.targetId) {
        applyCol1Highlight(plan.targetId, plan.ok)
      } else {
        clearCol1Highlight()
      }

      // Auto-expand collapsed subgroup after hovering 450ms (Tree mode only)
      if (
        latestRef.current.viewMode === 'tree'
        && plan
        && plan.kind === 'inside'
        && !plan.isCol1Target
        && plan.ok
        && plan.targetId
      ) {
        const gid = plan.targetId
        if (!latestRef.current.expandedIds.has(gid)) {
          if (d.hoverGroupId !== gid) {
            clearHoverTimer()
            d.hoverGroupId = gid
            d.hoverTimer = setTimeout(() => {
              latestRef.current.setExpanded(gid, true)
            }, HOVER_EXPAND_DELAY_MS)
          }
        } else {
          clearHoverTimer()
        }
      } else {
        clearHoverTimer()
      }

      setDragOverlay({
        dragKind: d.kind,
        dragId: d.id,
        dragName: d.name,
        dragSource: d.source,
        x: clientX,
        y: clientY,
        plan,
        labelText: plan ? formatDropLabel(plan.label) : '',
      })
    }

    const tickAutoScroll = () => {
      const vp = scrollViewportRef.current
      if (!d.active || !vp) {
        d.autoScrollRaf = null
        return
      }
      const r = vp.getBoundingClientRect()
      let delta = 0
      if (d.lastPointerY < r.top + AUTO_SCROLL_EDGE_PX && d.lastPointerY >= r.top - 20) {
        delta = -AUTO_SCROLL_SPEED_PX
      } else if (d.lastPointerY > r.bottom - AUTO_SCROLL_EDGE_PX && d.lastPointerY <= r.bottom + 20) {
        delta = AUTO_SCROLL_SPEED_PX
      }
      if (delta !== 0) {
        vp.scrollTop += delta
        updateFromPointer(d.lastPointerX, d.lastPointerY)
        d.autoScrollRaf = requestAnimationFrame(tickAutoScroll)
      } else {
        d.autoScrollRaf = null
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (!d.id || !d.kind) return
      d.lastPointerX = ev.clientX
      d.lastPointerY = ev.clientY
      if (!d.active) {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < DRAG_THRESHOLD_PX) return
        d.active = true
        d.suppressClick = true
        document.body.style.cursor = 'grabbing'
        document.body.style.userSelect = 'none'
      }

      updateFromPointer(ev.clientX, ev.clientY)

      if (d.autoScrollRaf === null) {
        const vp = scrollViewportRef.current
        if (vp) {
          const r = vp.getBoundingClientRect()
          if (ev.clientY < r.top + AUTO_SCROLL_EDGE_PX || ev.clientY > r.bottom - AUTO_SCROLL_EDGE_PX) {
            d.autoScrollRaf = requestAnimationFrame(tickAutoScroll)
          }
        }
      }
    }

    const cleanup = () => {
      const hadSuppress = d.suppressClick
      clearHoverTimer()
      stopAutoScroll()
      clearCol1Highlight()
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cleanup)
      window.removeEventListener('blur', cleanup)
      window.removeEventListener('keydown', onKeyDown)
      setDragOverlay(null)
      d.active = false
      d.id = null
      d.kind = null
      d.currentProjectId = null
      d.plan = null
      if (hadSuppress) {
        setTimeout(() => {
          dragSessionRef.current.suppressClick = false
        }, 60)
      }
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        cleanup()
      }
    }

    const onUp = () => {
      const wasActive = d.active
      const dragKind = d.kind
      const dragId = d.id
      const plan = d.plan
      cleanup()

      if (wasActive && dragKind && dragId && plan && plan.ok) {
        const {
          projectGroups: groups,
          projects: allProjects,
          pinnedOrder: currentPinnedOrder,
          orderedPinnedKeys: visiblePinnedKeys,
          pinnedSessionSet: pinnedSessSet,
          workspaceId: wsId,
          t: tr,
          setExpanded: setExp,
          persistSortMode: setSort,
          persistPinnedOrder: savePinnedOrder,
          onSetSessionProjectId: setSessionProj,
        } = latestRef.current

        if (
          (plan.kind === 'pinned-before' || plan.kind === 'pinned-after')
          && (dragKind === 'project' || dragKind === 'session')
          && plan.targetId
          && (plan.targetKind === 'project' || plan.targetKind === 'session')
        ) {
          const dragKey = makePinnedKey(dragKind, dragId)
          const targetKey = makePinnedKey(plan.targetKind, plan.targetId)
          const placement = plan.kind === 'pinned-before' ? 'before' : 'after'
          const nextDirKeys = computeReorderedPinnedKeys(visiblePinnedKeys, dragKey, targetKey, placement)
          const dirKeySet = new Set(visiblePinnedKeys)
          const otherDirKeys = currentPinnedOrder.filter((k) => !dirKeySet.has(k) && k !== dragKey)
          savePinnedOrder([...nextDirKeys, ...otherDirKeys])

          // If dragged up from the tree while unpinned, pin it at the dropped slot
          if (dragKind === 'project') {
            const proj = allProjects.find((p) => p.config.id === dragId)
            if (proj && !proj.config.pinned) {
              void window.electronAPI.updateProject(wsId, proj.config.slug, { pinned: true }).catch(() => {
                toast.error(tr('projectInfo.saveFailed'))
              })
            }
          } else if (dragKind === 'session' && !pinnedSessSet.has(dragId)) {
            void window.electronAPI.setProjectTreeSessionPinned(wsId, dragId, true).catch(() => {
              toast.error(tr('projectInfo.saveFailed'))
            })
          }
        } else if (dragKind === 'session' && plan.kind === 'session-to-project') {
          setExp(plan.newParentId, true)
          setSessionProj(dragId, plan.newParentId)
        } else if (
          (dragKind === 'group' || dragKind === 'project')
          && (plan.kind === 'inside' || plan.kind === 'before' || plan.kind === 'after' || plan.kind === 'tail')
        ) {
          const updates = computeTreeReorderUpdates({
            dragKind,
            dragId,
            targetParentId: plan.newParentId,
            placement: plan.kind,
            targetNodeKind: plan.targetKind === 'group' || plan.targetKind === 'project' ? plan.targetKind : undefined,
            targetNodeId: plan.targetId,
            groups,
            projects: allProjects,
          })

          if (updates && updates.length > 0) {
            if (!plan.isCol1Target && plan.newParentId !== latestRef.current.rootGroup.id) {
              setExp(plan.newParentId, true)
            }
            setSort('manual')
            void window.electronAPI.reorderProjectTree(wsId, updates).catch((err) => {
              console.error('[ProjectDirectoryTreePanel] Failed to reorder tree:', err)
              toast.error(tr('projectInfo.saveFailed'))
            })
          }
        }
      }
    }

    finishDragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', cleanup)
    window.addEventListener('blur', cleanup)
    window.addEventListener('keydown', onKeyDown)
  }, [
    searchQuery,
    favOnly,
    measureAndSolvePlan,
    formatDropLabel,
    applyCol1Highlight,
    clearCol1Highlight,
    clearHoverTimer,
    stopAutoScroll,
  ])

  React.useEffect(() => {
    return () => {
      finishDragCleanupRef.current()
    }
  }, [])

  const filteredProjects = React.useMemo(() => {
    if (!isFiltered) return []
    return dirProjects.filter((p) => {
      if (favOnly && !p.config.starred) return false
      if (q && !p.config.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [dirProjects, isFiltered, favOnly, q])

  const filteredSessions = React.useMemo(() => {
    if (!isFiltered) return []
    return dirSessions
      .filter((s) => {
        if (favOnly && !starredSessionSet.has(s.id)) return false
        if (q && !getSessionTitle(s).toLowerCase().includes(q)) return false
        return true
      })
      .sort((a, b) => (b.lastMessageAt ?? b.createdAt ?? 0) - (a.lastMessageAt ?? a.createdAt ?? 0))
  }, [dirSessions, isFiltered, favOnly, starredSessionSet, q])

  const hasAnyContent = React.useMemo(() => {
    const hasChildGroup = projectGroups.some((g) => (g.parentId ?? null) === rootGroup.id)
    return hasChildGroup || dirProjects.length > 0
  }, [projectGroups, rootGroup.id, dirProjects.length])

  const formatSessionTime = React.useCallback((session: SessionMeta): string | null => {
    const ts = session.lastMessageAt ?? session.createdAt
    if (!ts) return null
    try {
      return formatDistanceToNowStrict(new Date(ts), {
        locale: shortTimeLocale as Locale,
        roundingMethod: 'floor',
      })
    } catch {
      return null
    }
  }, [])

  // Render helpers
  const renderSessionMenuItems = (session: SessionMeta) => (
    <SessionMenu
      item={session}
      hasTransferTargets={hasTransferTargets}
      projects={projectMenuOptions}
      onSetProjectId={(projectId) => onSetSessionProjectId(session.id, projectId)}
      onRename={() => setRenameSession({ id: session.id, name: getSessionTitle(session) })}
      onMarkUnread={() => onMarkSessionUnread(session.id)}
      onOpenInNewWindow={() => onOpenSessionInNewWindow(session)}
      onSendToWorkspace={() => onSendSessionToWorkspace([session.id])}
      onDelete={() => { void onDeleteSession(session.id) }}
    />
  )

  const renderSessionContextMenu = (session: SessionMeta) => (
    <StyledContextMenuContent>
      <ContextMenuProvider>
        {renderSessionMenuItems(session)}
      </ContextMenuProvider>
    </StyledContextMenuContent>
  )

  const renderFlatSessionRow = (
    session: SessionMeta,
    opts?: { showProjectHint?: boolean; inPinnedArea?: boolean; showSeparator?: boolean; showMoreMenu?: boolean },
  ) => {
    const isActive = session.id === activeSessionId
    const isPinned = pinnedSessionSet.has(session.id)
    const isStarred = starredSessionSet.has(session.id)
    const proj = session.projectId ? dirProjectById.get(session.projectId) : undefined
    const title = getSessionTitle(session)
    const timeLabel = formatSessionTime(session)
    const isDraggingPinnedOrigin = Boolean(opts?.inPinnedArea)
      && dragOverlay?.dragSource === 'pinned'
      && dragOverlay.dragKind === 'session'
      && dragOverlay.dragId === session.id

    const handleActivate = () => {
      if (dragSessionRef.current.suppressClick) return
      if (viewMode === 'explorer' && proj) {
        setExplorerLocation({ kind: 'project', projectId: proj.config.id })
      }
      onSelectSession(session.id)
    }

    return (
      <div
        key={`${opts?.inPinnedArea ? 'pin:' : 'flat:'}${session.id}`}
        data-pinned-row-kind={opts?.inPinnedArea ? 'session' : undefined}
        data-pinned-row-id={opts?.inPinnedArea ? session.id : undefined}
        data-pinned-row-name={opts?.inPinnedArea ? title : undefined}
        className="relative"
      >
        {isActive && (
          <div
            data-slot="row-indicator"
            className="absolute left-0 inset-y-1.5 w-[3px] rounded-r-sm bg-accent z-10 pointer-events-none"
            aria-hidden
          />
        )}
        {opts?.showSeparator && (
          <div className="pl-[26px] pr-4">
            <Separator />
          </div>
        )}
        <ContextMenu modal={true}>
          <ContextMenuTrigger asChild>
            <div className="pl-2 mr-2 min-w-0">
              <div
                role="button"
                tabIndex={0}
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                onContextMenu={(e) => e.stopPropagation()}
                onPointerDown={opts?.inPinnedArea
                  ? (e) => beginNodeDrag(e, 'session', session.id, title, session.projectId ?? null, 'pinned')
                  : undefined}
                onClick={handleActivate}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    handleActivate()
                  }
                }}
                className={cn(
                  'group/srow relative flex items-center gap-2 rounded-[8px] pl-[18px] pr-3 font-sans text-[13px] text-foreground cursor-pointer transition-[background-color] duration-75 outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  opts?.inPinnedArea && 'active:cursor-grabbing touch-none',
                  isDraggingPinnedOrigin && 'opacity-30',
                  opts?.showProjectHint && proj ? 'min-h-[48px] py-2' : 'min-h-[42px] py-[9px]',
                  isActive
                    ? 'bg-foreground/3'
                    : 'hover:bg-foreground/2',
                )}
              >
                {(session.isProcessing || session.hasUnread) && (
                  <span className="inline-flex shrink-0 items-center">
                    {session.isProcessing ? <SessionRunningMark /> : <CompletionUnreadMark />}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate leading-snug">{title}</div>
                  {opts?.showProjectHint && proj && (
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-foreground/45">
                      <Box className="h-3 w-3 shrink-0 text-foreground/50" />
                      <span className="truncate">{proj.config.name}</span>
                    </div>
                  )}
                </div>
                <div className="flex h-6 items-center shrink-0" data-no-drag="1" onClick={(e) => e.stopPropagation()}>
                  {opts?.inPinnedArea ? (
                    <div className="flex h-6 items-center gap-0.5">
                      <button
                        type="button"
                        title={t('projectTree.unpin')}
                        onClick={() => void handleToggleSessionPin(session.id)}
                        className="flex h-6 items-center px-1.5 rounded-[6px] text-[11px] text-muted-foreground opacity-0 pointer-events-none group-hover/srow:opacity-100 group-hover/srow:pointer-events-auto hover:text-foreground transition-opacity cursor-pointer"
                      >
                        {t('projectTree.unpin')}
                      </button>
                      <button
                        type="button"
                        title={isStarred ? t('projectTree.unstar') : t('projectTree.star')}
                        onClick={() => void handleToggleSessionStar(session.id)}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded-[6px] transition-opacity cursor-pointer hover:bg-foreground/10',
                          isStarred
                            ? 'text-amber-500 opacity-100'
                            : 'text-muted-foreground opacity-0 pointer-events-none group-hover/srow:opacity-100 group-hover/srow:pointer-events-auto hover:text-foreground',
                        )}
                      >
                        <Star className={cn('h-3.5 w-3.5', isStarred && 'fill-current')} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="inline-flex h-6 items-center gap-1.5 group-hover/srow:hidden group-focus-within/srow:hidden group-has-[[data-state=open]]/srow:hidden">
                        {isStarred && <Star className="h-3 w-3 text-amber-500 fill-current shrink-0" />}
                        {timeLabel && (
                          <span className="text-[11px] text-foreground/40 whitespace-nowrap tabular-nums">
                            {timeLabel}
                          </span>
                        )}
                      </span>
                      <div className="hidden h-6 items-center gap-0.5 group-hover/srow:flex group-focus-within/srow:flex group-has-[[data-state=open]]/srow:flex">
                        <button
                          type="button"
                          title={isPinned ? t('projectTree.unpin') : t('projectTree.pin')}
                          onClick={() => void handleToggleSessionPin(session.id)}
                          className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                        >
                          <Pin className={cn('h-3.5 w-3.5', isPinned && 'fill-current text-foreground')} />
                        </button>
                        <button
                          type="button"
                          title={isStarred ? t('projectTree.unstar') : t('projectTree.star')}
                          onClick={() => void handleToggleSessionStar(session.id)}
                          className={cn(
                            'flex h-6 w-6 items-center justify-center rounded-[6px] hover:bg-foreground/10 cursor-pointer',
                            isStarred ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          <Star className={cn('h-3.5 w-3.5', isStarred && 'fill-current')} />
                        </button>
                        {opts?.showMoreMenu && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                aria-label={t('common.more')}
                                className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                              >
                                <MoreHorizontal className="h-3.5 w-3.5" />
                              </button>
                            </DropdownMenuTrigger>
                            <StyledDropdownMenuContent align="end">
                              <DropdownMenuProvider>
                                {renderSessionMenuItems(session)}
                              </DropdownMenuProvider>
                            </StyledDropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          </ContextMenuTrigger>
          {renderSessionContextMenu(session)}
        </ContextMenu>
      </div>
    )
  }

  const renderIndentGuides = (depth: number, baseLeftPx: number) => (
    <>
      {Array.from({ length: depth }).map((_, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 bottom-0 w-px bg-foreground/[0.08]"
          style={{ left: `${baseLeftPx + i * 16}px` }}
        />
      ))}
    </>
  )

  const renderProjectRow = (project: LoadedProject, depth: number, flatHit: boolean) => {
    const isExpanded = expandedIds.has(project.config.id)
    const isPinned = Boolean(project.config.pinned)
    const isStarred = Boolean(project.config.starred)
    const isRunning = runningProjectIds.has(project.config.id)
    const isUnread = unreadProjectIds.has(project.config.id)
    const sessionCount = sessionsByProject.get(project.config.id)?.length ?? 0
    const hasSessions = sessionCount > 0
    const isDraggingOrigin = dragOverlay?.dragSource === 'tree' && dragOverlay.dragKind === 'project' && dragOverlay.dragId === project.config.id
    const isSessionDropTarget = dragOverlay?.plan?.kind === 'session-to-project' && dragOverlay.plan.targetId === project.config.id
    const breadcrumb = flatHit
      ? getGroupPathSegments(projectGroups, project.config.groupId).slice(1).join(' / ')
      : ''

    return (
      <ContextMenu key={`${flatHit ? 'hit:' : 'proj:'}${project.config.id}`} modal={true}>
        <ContextMenuTrigger asChild>
          <div
            draggable={false}
            onDragStart={(e) => e.preventDefault()}
            onContextMenu={(e) => e.stopPropagation()}
            data-tree-row-kind={flatHit ? undefined : 'project'}
            data-tree-row-id={flatHit ? undefined : project.config.id}
            data-tree-row-name={flatHit ? undefined : project.config.name}
            data-tree-parent-id={flatHit ? undefined : (project.config.groupId ?? rootGroup.id)}
            data-tree-depth={flatHit ? undefined : String(depth)}
            data-tree-expanded={flatHit ? undefined : (isExpanded ? '1' : '0')}
            data-tree-has-children={flatHit ? undefined : (hasSessions ? '1' : '0')}
            onPointerDown={flatHit ? undefined : (e) => beginNodeDrag(e, 'project', project.config.id, project.config.name)}
            onClick={() => {
              if (dragSessionRef.current.suppressClick) return
              if (flatHit) {
                if (viewMode === 'explorer') {
                  setExplorerLocation({ kind: 'project', projectId: project.config.id })
                } else {
                  setExpanded(project.config.id, true)
                }
                const first = sessionsByProject.get(project.config.id)?.[0]
                if (first) onSelectSession(first.id)
                else onNewSessionInProject(project.config.id)
                return
              }
              toggleExpanded(project.config.id)
            }}
            style={{ paddingLeft: `${flatHit ? 18 : 6 + depth * 16}px` }}
            className={cn(
              'group/row relative mx-2 flex min-h-[38px] items-center gap-2 pr-2 py-1.5 rounded-[8px] font-sans text-[13px] transition-[background-color] duration-75 select-none touch-none',
              !activeSessionId && activeProjectId === project.config.id
                ? 'bg-foreground/3'
                : 'hover:bg-foreground/2',
              flatHit ? 'cursor-pointer' : 'cursor-pointer active:cursor-grabbing',
              isDraggingOrigin && 'opacity-30',
              isSessionDropTarget && 'bg-accent/15 ring-[1.5px] ring-inset ring-accent',
            )}
          >
            {!flatHit && renderIndentGuides(depth, 14)}
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Box className="h-4 w-4 shrink-0 text-foreground/70" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-foreground leading-snug">{project.config.name}</div>
                {breadcrumb && (
                  <div className="truncate text-[11px] text-muted-foreground">{breadcrumb}</div>
                )}
              </div>
            </div>

            {/* Lock right-slot height to h-6 (24px) so hovering never shifts row height */}
            <div
              className="flex h-6 items-center gap-0.5 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="inline-flex h-6 items-center gap-1.5 group-hover/row:hidden group-focus-within/row:hidden group-has-[[data-state=open]]/row:hidden">
                {(!isExpanded || flatHit) && isRunning && <SessionRunningMark />}
                {(!isExpanded || flatHit) && isUnread && !isRunning && <CompletionUnreadMark />}
                {isStarred && <Star className="h-3.5 w-3.5 text-amber-500 fill-current shrink-0" />}
              </span>
              <div className="hidden h-6 items-center gap-0.5 group-hover/row:flex group-focus-within/row:flex group-has-[[data-state=open]]/row:flex">
                <button
                  type="button"
                  data-no-drag="1"
                  title={t('projectTree.newSessionInProject')}
                  onClick={() => onNewSessionInProject(project.config.id)}
                  className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                >
                  <SquarePen className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-no-drag="1"
                  title={isPinned ? t('projectTree.unpin') : t('projectTree.pin')}
                  onClick={() => void handleToggleProjectPin(project)}
                  className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                >
                  <Pin className={cn('h-3.5 w-3.5', isPinned && 'fill-current text-foreground')} />
                </button>
                <button
                  type="button"
                  data-no-drag="1"
                  title={isStarred ? t('projectTree.unstar') : t('projectTree.star')}
                  onClick={() => void handleToggleProjectStar(project)}
                  className={cn(
                    'flex h-6 w-6 items-center justify-center rounded-[6px] hover:bg-foreground/10 cursor-pointer',
                    isStarred ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <Star className={cn('h-3.5 w-3.5', isStarred && 'fill-current')} />
                </button>
                <ProjectFolderActions
                  project={project}
                  workspaceId={workspaceId}
                  groups={projectGroups}
                  onOpenSettings={onOpenProjectSettings}
                  triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                />
              </div>
            </div>
          </div>
        </ContextMenuTrigger>
        <StyledContextMenuContent>
          <ContextMenuProvider>
            <ProjectFolderMenuItems
              project={project}
              workspaceId={workspaceId}
              groups={projectGroups}
              onOpenSettings={onOpenProjectSettings}
              onNewSession={onNewSessionInProject}
              onTogglePin={(target) => void handleToggleProjectPin(target)}
              onToggleStar={(target) => void handleToggleProjectStar(target)}
              onRequestRename={(target) => setRenameProject({ slug: target.config.slug, name: target.config.name })}
            />
          </ContextMenuProvider>
        </StyledContextMenuContent>
      </ContextMenu>
    )
  }

  const renderProjectSessions = (project: LoadedProject, depth: number) => {
    const list = sessionsByProject.get(project.config.id) ?? []
    const sessionIndentLeft = 30 + depth * 16

    if (list.length === 0) {
      return (
        <div
          key={`empty:${project.config.id}`}
          className="relative py-1 pb-2"
        >
          {renderIndentGuides(depth + 1, 22)}
          <div
            style={{ marginLeft: `${sessionIndentLeft}px` }}
            className="mr-2 flex items-center justify-between gap-2 px-2.5 py-2 text-[12px] text-muted-foreground/75"
          >
            <span className="truncate">{t('projectTree.noSessionsInProject')}</span>
            <button
              type="button"
              onClick={() => onNewSessionInProject(project.config.id)}
              className="shrink-0 text-[12px] text-foreground/60 hover:text-foreground cursor-pointer"
            >
              + {t('session.newSession')}
            </button>
          </div>
        </div>
      )
    }

    const showAll = showAllSessionsByProject.has(project.config.id)
    const visible = showAll ? list : list.slice(0, DEFAULT_VISIBLE_SESSIONS)
    const hiddenCount = list.length - visible.length

    return (
      <div key={`sessions:${project.config.id}`} className="relative pb-2">
        {renderIndentGuides(depth + 1, 22)}
        {visible.map((session, idx) => {
          const isActive = session.id === activeSessionId
          const isPinned = pinnedSessionSet.has(session.id)
          const isStarred = starredSessionSet.has(session.id)
          const title = getSessionTitle(session)
          const timeLabel = formatSessionTime(session)
          const isDraggingOrigin = dragOverlay?.dragSource === 'tree' && dragOverlay.dragKind === 'session' && dragOverlay.dragId === session.id

          return (
            <div
              key={session.id}
              data-tree-row-kind="session"
              data-tree-row-id={session.id}
              data-tree-row-name={title}
              data-tree-parent-id={project.config.id}
              data-tree-depth={String(depth + 1)}
              data-tree-expanded="0"
              data-tree-has-children="0"
              className="relative"
            >
              {idx > 0 && (
                <div style={{ paddingLeft: `${sessionIndentLeft + 10}px`, paddingRight: 16 }}>
                  <Separator />
                </div>
              )}
              <ContextMenu modal={true}>
                <ContextMenuTrigger asChild>
                  <div
                    role="button"
                    tabIndex={0}
                    draggable={false}
                    onDragStart={(e) => e.preventDefault()}
                    onContextMenu={(e) => e.stopPropagation()}
                    onPointerDown={(e) => beginNodeDrag(e, 'session', session.id, title, project.config.id)}
                    onClick={() => {
                      if (dragSessionRef.current.suppressClick) return
                      onSelectSession(session.id)
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelectSession(session.id)
                      }
                    }}
                    style={{ marginLeft: `${sessionIndentLeft}px` }}
                    className={cn(
                      'group/srow relative mr-2 flex min-h-[42px] items-center gap-2 px-2.5 py-[9px] rounded-[8px] font-sans text-[13px] text-foreground cursor-pointer active:cursor-grabbing touch-none transition-[background-color] duration-75 outline-none focus-visible:ring-1 focus-visible:ring-ring',
                      isDraggingOrigin && 'opacity-30',
                      isActive
                        ? 'bg-foreground/3'
                        : 'hover:bg-foreground/2',
                    )}
                  >
                    {isActive && (
                      <div
                        data-slot="row-indicator"
                        className="absolute -left-[9px] inset-y-1.5 w-[3px] rounded-full bg-accent z-10 pointer-events-none"
                        aria-hidden
                      />
                    )}
                    {(session.isProcessing || session.hasUnread) && (
                      <span className="inline-flex shrink-0 items-center">
                        {session.isProcessing ? <SessionRunningMark /> : <CompletionUnreadMark />}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate leading-snug">{title}</span>
                    <div
                      className="flex h-6 items-center shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {/* Default state: exact SessionItem relative timestamp (and subtle star if starred) */}
                      <span className="inline-flex h-6 items-center gap-1.5 group-hover/srow:hidden group-focus-within/srow:hidden group-has-[[data-state=open]]/srow:hidden">
                        {isStarred && <Star className="h-3 w-3 text-amber-500 fill-current shrink-0" />}
                        {timeLabel && (
                          <span className="text-[11px] text-foreground/40 whitespace-nowrap tabular-nums">
                            {timeLabel}
                          </span>
                        )}
                      </span>

                      {/* Hover state: quick Pin, Star, and native More menu — locked h-6 so row height never shifts */}
                      <div className="hidden h-6 items-center gap-0.5 group-hover/srow:flex group-focus-within/srow:flex group-has-[[data-state=open]]/srow:flex">
                        <button
                          type="button"
                          data-no-drag="1"
                          title={isPinned ? t('projectTree.unpin') : t('projectTree.pin')}
                          onClick={() => void handleToggleSessionPin(session.id)}
                          className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                        >
                          <Pin className={cn('h-3.5 w-3.5', isPinned && 'fill-current text-foreground')} />
                        </button>
                        <button
                          type="button"
                          data-no-drag="1"
                          title={isStarred ? t('projectTree.unstar') : t('projectTree.star')}
                          onClick={() => void handleToggleSessionStar(session.id)}
                          className={cn(
                            'flex h-6 w-6 items-center justify-center rounded-[6px] hover:bg-foreground/10 cursor-pointer',
                            isStarred ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground',
                          )}
                        >
                          <Star className={cn('h-3.5 w-3.5', isStarred && 'fill-current')} />
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              data-no-drag="1"
                              aria-label={t('common.more')}
                              className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                            >
                              <MoreHorizontal className="h-3.5 w-3.5" />
                            </button>
                          </DropdownMenuTrigger>
                          <StyledDropdownMenuContent align="end">
                            <DropdownMenuProvider>
                              {renderSessionMenuItems(session)}
                            </DropdownMenuProvider>
                          </StyledDropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>
                  </div>
                </ContextMenuTrigger>
                {renderSessionContextMenu(session)}
              </ContextMenu>
            </div>
          )
        })}
        {list.length > DEFAULT_VISIBLE_SESSIONS && (
          <button
            type="button"
            onClick={() => toggleShowAllSessions(project.config.id)}
            style={{ marginLeft: `${sessionIndentLeft}px` }}
            className="block w-fit px-2.5 py-1.5 text-left text-[12px] text-muted-foreground hover:text-foreground rounded-[6px] hover:bg-foreground/2 transition-colors cursor-pointer"
          >
            {showAll
              ? t('projectTree.showLess')
              : t('projectTree.showMore', { count: hiddenCount })}
          </button>
        )}
      </div>
    )
  }

  const renderTreeBranch = (parentId: string, depth: number): React.ReactNode => {
    const children = getSortedChildrenOfGroup(parentId, projectGroups, projects, sortMode, projectActivityMs)

    return children.map((node) => {
      if (node.kind === 'group') {
        const g = node.group
        const isExpanded = expandedIds.has(g.id)
        const groupDepth = depth + 2 // Col 1 root = 1, Col 2 depth 0 = L2 (2), Col 2 depth 1 = L3 (3)
        const hasChildren = projectGroups.some((cg) => (cg.parentId ?? null) === g.id)
          || projects.some((p) => (p.config.groupId ?? null) === g.id)
        const attn = getGroupAttention(g.id, projects, projectGroups, unreadProjectIds, runningProjectIds)
        const isDraggingOrigin = dragOverlay?.dragKind === 'group' && dragOverlay.dragId === g.id
        const isDropInsideTarget = dragOverlay?.plan?.kind === 'inside'
          && !dragOverlay.plan.isCol1Target
          && dragOverlay.plan.targetId === g.id
        const isDropInsideValid = Boolean(dragOverlay?.plan?.ok)

        return (
          <React.Fragment key={`grp:${g.id}`}>
            <ContextMenu modal={true}>
              <ContextMenuTrigger asChild>
                <div
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  onContextMenu={(e) => e.stopPropagation()}
                  data-tree-row-kind="group"
                  data-tree-row-id={g.id}
                  data-tree-row-name={g.name}
                  data-tree-parent-id={g.parentId ?? rootGroup.id}
                  data-tree-depth={String(depth)}
                  data-tree-expanded={isExpanded ? '1' : '0'}
                  data-tree-has-children={hasChildren ? '1' : '0'}
                  onPointerDown={(e) => beginNodeDrag(e, 'group', g.id, g.name)}
                  onClick={() => {
                    if (dragSessionRef.current.suppressClick) return
                    toggleExpanded(g.id)
                  }}
                  style={{ paddingLeft: `${6 + depth * 16}px` }}
                  className={cn(
                    'group/row relative mx-2 flex min-h-[38px] items-center gap-2 pr-2 py-1.5 rounded-[8px] font-sans text-[13px] cursor-pointer active:cursor-grabbing select-none touch-none transition-[background-color] duration-75 hover:bg-foreground/2',
                    isDraggingOrigin && 'opacity-30',
                    isDropInsideTarget && isDropInsideValid && 'bg-accent/15 ring-[1.5px] ring-inset ring-accent',
                    isDropInsideTarget && !isDropInsideValid && 'bg-destructive/10 ring-[1.5px] ring-inset ring-destructive',
                  )}
                >
                  {renderIndentGuides(depth, 14)}
                  <div className="flex items-center gap-2 min-w-0 flex-1 font-medium text-foreground">
                    {isExpanded
                      ? <FolderOpen className="h-4 w-4 shrink-0 text-foreground/45" />
                      : <Folder className="h-4 w-4 shrink-0 text-foreground/45" />}
                    <span className="truncate leading-snug">{g.name}</span>
                  </div>
                  <div
                    className="relative h-6 w-6 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {!isExpanded && (attn.isProcessing || attn.hasUnread) && (
                      <span className="pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-150 group-hover/row:opacity-0 group-focus-within/row:opacity-0 group-has-[[data-state=open]]/row:opacity-0">
                        {attn.isProcessing && <SessionRunningMark />}
                        {attn.hasUnread && !attn.isProcessing && <CompletionUnreadMark />}
                      </span>
                    )}
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-0 transition-opacity duration-150 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-has-[[data-state=open]]/row:pointer-events-auto group-has-[[data-state=open]]/row:opacity-100">
                      <ProjectGroupActions
                        group={g}
                        workspaceId={workspaceId}
                        depth={groupDepth}
                        onCreateSubgroup={groupDepth < MAX_PROJECT_GROUP_DEPTH ? onCreateSubgroup : undefined}
                        onCreateProjectInGroup={onCreateProjectInGroup}
                        triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                      />
                    </div>
                  </div>
                </div>
              </ContextMenuTrigger>
              <StyledContextMenuContent>
                <ContextMenuProvider>
                  <ProjectGroupMenuItems
                    group={g}
                    workspaceId={workspaceId}
                    depth={groupDepth}
                    onCreateSubgroup={groupDepth < MAX_PROJECT_GROUP_DEPTH ? onCreateSubgroup : undefined}
                    onCreateProjectInGroup={onCreateProjectInGroup}
                    onRequestRename={(target) => setRenameGroup({ id: target.id, name: target.name })}
                  />
                </ContextMenuProvider>
              </StyledContextMenuContent>
            </ContextMenu>
            {isExpanded && renderTreeBranch(g.id, depth + 1)}
          </React.Fragment>
        )
      }

      const proj = node.project
      const isExpanded = expandedIds.has(proj.config.id)
      return (
        <React.Fragment key={`proj-branch:${proj.config.id}`}>
          {renderProjectRow(proj, depth, false)}
          {isExpanded && renderProjectSessions(proj, depth)}
        </React.Fragment>
      )
    })
  }

  // ===== Windows Explorer-style single-level drill-down view =====
  const renderExplorerView = (): React.ReactNode => {
    if (explorerCurrentProject) {
      const list = sessionsByProject.get(explorerCurrentProject.config.id) ?? []
      if (list.length === 0) {
        return (
          <div className="py-10 px-4 text-center space-y-3">
            <p className="text-xs text-muted-foreground">{t('projectTree.noSessionsInProject')}</p>
            <button
              type="button"
              onClick={() => onNewSessionInProject(explorerCurrentProject.config.id)}
              className="inline-flex items-center gap-1.5 h-7 px-3 text-xs font-medium rounded-[6px] bg-foreground/[0.05] hover:bg-foreground/[0.09] text-foreground transition-colors cursor-pointer"
            >
              <SquarePen className="h-3.5 w-3.5" />
              {t('session.newSession')}
            </button>
          </div>
        )
      }
      return (
        <div className="pb-12">
          {list.map((session, idx) =>
            renderFlatSessionRow(session, {
              showSeparator: idx > 0,
              showMoreMenu: true,
            }),
          )}
        </div>
      )
    }

    const children = getSortedChildrenOfGroup(
      explorerCurrentGroupId,
      projectGroups,
      projects,
      sortMode,
      projectActivityMs,
    )

    if (children.length === 0) {
      return (
        <div className="py-10 px-4 text-center space-y-3">
          <p className="text-xs text-muted-foreground">{t('projectTree.explorerEmptyFolder')}</p>
          <div className="flex items-center justify-center gap-2">
            {canCreateSubgroupInActiveContainer && (
              <button
                type="button"
                onClick={() => onCreateSubgroup(explorerCurrentGroupId)}
                className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded-[6px] bg-foreground/[0.05] hover:bg-foreground/[0.09] text-foreground transition-colors cursor-pointer"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                {t('projectTree.newSubgroup')}
              </button>
            )}
            <button
              type="button"
              onClick={() => onCreateProjectInGroup(explorerCurrentGroupId)}
              className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded-[6px] bg-foreground/[0.05] hover:bg-foreground/[0.09] text-foreground transition-colors cursor-pointer"
            >
              <Box className="h-3.5 w-3.5" />
              {t('projectTree.newProjectHere')}
            </button>
          </div>
        </div>
      )
    }

    return (
      <div ref={treeZoneRef} className="space-y-0.5 pb-12">
        {children.map((node) => {
          if (node.kind === 'group') {
            const g = node.group
            const childCount = projectGroups.filter((cg) => (cg.parentId ?? null) === g.id).length
              + projects.filter((p) => (p.config.groupId ?? null) === g.id).length
            const groupDepth = explorerCurrentGroupDepth + 1
            const attn = getGroupAttention(g.id, projects, projectGroups, unreadProjectIds, runningProjectIds)
            const isDraggingOrigin = dragOverlay?.dragKind === 'group' && dragOverlay.dragId === g.id
            const isDropInsideTarget = dragOverlay?.plan?.kind === 'inside'
              && !dragOverlay.plan.isCol1Target
              && dragOverlay.plan.targetId === g.id
            const isDropInsideValid = Boolean(dragOverlay?.plan?.ok)

            return (
              <ContextMenu key={`exp-grp:${g.id}`} modal={true}>
                <ContextMenuTrigger asChild>
                  <div
                    draggable={false}
                    onDragStart={(e) => e.preventDefault()}
                    onContextMenu={(e) => e.stopPropagation()}
                    data-tree-row-kind="group"
                    data-tree-row-id={g.id}
                    data-tree-row-name={g.name}
                    data-tree-parent-id={explorerCurrentGroupId}
                    data-tree-depth="0"
                    data-tree-expanded="0"
                    data-tree-has-children={childCount > 0 ? '1' : '0'}
                    onPointerDown={(e) => beginNodeDrag(e, 'group', g.id, g.name)}
                    onClick={() => {
                      if (dragSessionRef.current.suppressClick) return
                      setExplorerLocation({ kind: 'group', groupId: g.id })
                    }}
                    className={cn(
                      'group/row relative mx-2 flex min-h-[40px] items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] font-sans text-[13px] cursor-pointer active:cursor-grabbing select-none touch-none transition-[background-color] duration-75 hover:bg-foreground/2',
                      isDraggingOrigin && 'opacity-30',
                      isDropInsideTarget && isDropInsideValid && 'bg-accent/15 ring-[1.5px] ring-inset ring-accent',
                      isDropInsideTarget && !isDropInsideValid && 'bg-destructive/10 ring-[1.5px] ring-inset ring-destructive',
                    )}
                  >
                    <Folder className="h-4 w-4 shrink-0 text-foreground/45" />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground leading-snug">{g.name}</span>
                    <div
                      className="flex h-6 items-center gap-1 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span className="inline-flex h-6 items-center gap-1.5 group-hover/row:hidden group-focus-within/row:hidden group-has-[[data-state=open]]/row:hidden">
                        {attn.isProcessing && <SessionRunningMark />}
                        {attn.hasUnread && !attn.isProcessing && <CompletionUnreadMark />}
                        <span className="text-[11px] text-foreground/40 whitespace-nowrap tabular-nums">
                          {t('projectTree.explorerItemCount', { count: childCount })}
                        </span>
                      </span>
                      <div className="hidden h-6 items-center group-hover/row:flex group-focus-within/row:flex group-has-[[data-state=open]]/row:flex">
                        <ProjectGroupActions
                          group={g}
                          workspaceId={workspaceId}
                          depth={groupDepth}
                          onCreateSubgroup={groupDepth < MAX_PROJECT_GROUP_DEPTH ? onCreateSubgroup : undefined}
                          onCreateProjectInGroup={onCreateProjectInGroup}
                          triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                        />
                      </div>
                    </div>
                  </div>
                </ContextMenuTrigger>
                <StyledContextMenuContent>
                  <ContextMenuProvider>
                    <ProjectGroupMenuItems
                      group={g}
                      workspaceId={workspaceId}
                      depth={groupDepth}
                      onCreateSubgroup={groupDepth < MAX_PROJECT_GROUP_DEPTH ? onCreateSubgroup : undefined}
                      onCreateProjectInGroup={onCreateProjectInGroup}
                      onRequestRename={(target) => setRenameGroup({ id: target.id, name: target.name })}
                    />
                  </ContextMenuProvider>
                </StyledContextMenuContent>
              </ContextMenu>
            )
          }

          const proj = node.project
          const isPinned = Boolean(proj.config.pinned)
          const isStarred = Boolean(proj.config.starred)
          const isRunning = runningProjectIds.has(proj.config.id)
          const isUnread = unreadProjectIds.has(proj.config.id)
          const sessionCount = sessionsByProject.get(proj.config.id)?.length ?? 0
          const isDraggingOrigin = dragOverlay?.dragSource === 'tree' && dragOverlay.dragKind === 'project' && dragOverlay.dragId === proj.config.id

          return (
            <ContextMenu key={`exp-proj:${proj.config.id}`} modal={true}>
              <ContextMenuTrigger asChild>
                <div
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  onContextMenu={(e) => e.stopPropagation()}
                  data-tree-row-kind="project"
                  data-tree-row-id={proj.config.id}
                  data-tree-row-name={proj.config.name}
                  data-tree-parent-id={explorerCurrentGroupId}
                  data-tree-depth="0"
                  data-tree-expanded="0"
                  data-tree-has-children={sessionCount > 0 ? '1' : '0'}
                  onPointerDown={(e) => beginNodeDrag(e, 'project', proj.config.id, proj.config.name)}
                  onClick={() => {
                    if (dragSessionRef.current.suppressClick) return
                    setExplorerLocation({ kind: 'project', projectId: proj.config.id })
                  }}
                  className={cn(
                    'group/row relative mx-2 flex min-h-[40px] items-center gap-2.5 px-2.5 py-1.5 rounded-[8px] font-sans text-[13px] cursor-pointer active:cursor-grabbing select-none touch-none transition-[background-color] duration-75',
                    !activeSessionId && activeProjectId === proj.config.id
                      ? 'bg-foreground/3'
                      : 'hover:bg-foreground/2',
                    isDraggingOrigin && 'opacity-30',
                  )}
                >
                  <Box className="h-4 w-4 shrink-0 text-foreground/70" />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground leading-snug">{proj.config.name}</span>
                  <div
                    className="flex h-6 items-center gap-0.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <span className="inline-flex h-6 items-center gap-1.5 group-hover/row:hidden group-focus-within/row:hidden group-has-[[data-state=open]]/row:hidden">
                      {isRunning && <SessionRunningMark />}
                      {isUnread && !isRunning && <CompletionUnreadMark />}
                      {isStarred && <Star className="h-3.5 w-3.5 text-amber-500 fill-current shrink-0" />}
                      <span className="text-[11px] text-foreground/40 whitespace-nowrap tabular-nums">
                        {t('projectTree.explorerSessionCount', { count: sessionCount })}
                      </span>
                    </span>
                    <div className="hidden h-6 items-center gap-0.5 group-hover/row:flex group-focus-within/row:flex group-has-[[data-state=open]]/row:flex">
                      <button
                        type="button"
                        data-no-drag="1"
                        title={t('projectTree.newSessionInProject')}
                        onClick={() => onNewSessionInProject(proj.config.id)}
                        className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                      >
                        <SquarePen className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        data-no-drag="1"
                        title={isPinned ? t('projectTree.unpin') : t('projectTree.pin')}
                        onClick={() => void handleToggleProjectPin(proj)}
                        className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground cursor-pointer"
                      >
                        <Pin className={cn('h-3.5 w-3.5', isPinned && 'fill-current text-foreground')} />
                      </button>
                      <button
                        type="button"
                        data-no-drag="1"
                        title={isStarred ? t('projectTree.unstar') : t('projectTree.star')}
                        onClick={() => void handleToggleProjectStar(proj)}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded-[6px] hover:bg-foreground/10 cursor-pointer',
                          isStarred ? 'text-amber-500' : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <Star className={cn('h-3.5 w-3.5', isStarred && 'fill-current')} />
                      </button>
                      <ProjectFolderActions
                        project={proj}
                        workspaceId={workspaceId}
                        groups={projectGroups}
                        onOpenSettings={onOpenProjectSettings}
                        triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                      />
                    </div>
                  </div>
                </div>
              </ContextMenuTrigger>
              <StyledContextMenuContent>
                <ContextMenuProvider>
                  <ProjectFolderMenuItems
                    project={proj}
                    workspaceId={workspaceId}
                    groups={projectGroups}
                    onOpenSettings={onOpenProjectSettings}
                    onNewSession={onNewSessionInProject}
                    onTogglePin={(target) => void handleToggleProjectPin(target)}
                    onToggleStar={(target) => void handleToggleProjectStar(target)}
                    onRequestRename={(target) => setRenameProject({ slug: target.config.slug, name: target.config.name })}
                  />
                </ContextMenuProvider>
              </StyledContextMenuContent>
            </ContextMenu>
          )
        })}
      </div>
    )
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0 select-none">
      {/* Shared native PanelHeader — exact 42px height, title alignment, and borderless flow matching SessionList */}
      <PanelHeader
        title={rootGroup.name}
        titleAlign="start"
        leadingAction={null}
        compensateForStoplight={compensateForStoplight}
        actions={
          <div className="flex items-center gap-0.5">
            <HeaderIconButton
              icon={<Search className="h-4 w-4" />}
              tooltip={t('projectTree.searchInDirectory')}
              aria-label={t('projectTree.searchInDirectory')}
              onClick={() => {
                setSearchOpen((prev) => {
                  const next = !prev
                  if (!next) setSearchQuery('')
                  else setTimeout(() => searchInputRef.current?.focus(), 0)
                  return next
                })
              }}
              className={searchOpen ? 'bg-foreground/3 text-foreground' : undefined}
            />

            <Popover>
              <PopoverTrigger asChild>
                <HeaderIconButton
                  icon={
                    <span className="relative inline-flex items-center justify-center">
                      <SlidersHorizontal className="h-4 w-4" />
                      {favOnly && (
                        <span
                          className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-amber-500 ring-1 ring-background"
                          aria-hidden
                        />
                      )}
                    </span>
                  }
                  tooltip={t('projectTree.displayOptions')}
                  aria-label={t('projectTree.displayOptions')}
                />
              </PopoverTrigger>
              <PopoverContent
                align="end"
                sideOffset={6}
                className="w-[228px] p-2.5 space-y-2.5 select-none"
              >
                {/* 1. View mode: Tree vs Explorer */}
                <div className="space-y-1.5">
                  <div className="px-0.5 text-[11px] font-medium text-muted-foreground">
                    {t('projectTree.viewModeSection')}
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('projectTree.viewModeSection')}
                    className="grid grid-cols-2 gap-0.5 p-0.5 rounded-[7px] bg-foreground/[0.04]"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={viewMode === 'tree'}
                      onClick={() => persistViewMode('tree')}
                      className={cn(
                        'flex items-center justify-center gap-1.5 h-7 px-2 rounded-[5px] text-[12px] transition-all cursor-pointer',
                        viewMode === 'tree'
                          ? 'bg-background text-foreground font-medium shadow-minimal'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <ListTree className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('projectTree.viewModeTree')}</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={viewMode === 'explorer'}
                      onClick={() => persistViewMode('explorer')}
                      className={cn(
                        'flex items-center justify-center gap-1.5 h-7 px-2 rounded-[5px] text-[12px] transition-all cursor-pointer',
                        viewMode === 'explorer'
                          ? 'bg-background text-foreground font-medium shadow-minimal'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Folder className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('projectTree.viewModeExplorer')}</span>
                    </button>
                  </div>
                </div>

                <Separator className="bg-foreground/[0.06]" />

                {/* 2. Sort order: Manual / Recent / Name */}
                <div className="space-y-1.5">
                  <div className="px-0.5 text-[11px] font-medium text-muted-foreground">
                    {t('projectTree.sortSection')}
                  </div>
                  <div
                    role="radiogroup"
                    aria-label={t('projectTree.sortSection')}
                    className="grid grid-cols-3 gap-0.5 p-0.5 rounded-[7px] bg-foreground/[0.04]"
                  >
                    {(
                      [
                        { id: 'manual', label: t('projectTree.sortManual') },
                        { id: 'recent', label: t('projectTree.sortRecent') },
                        { id: 'name', label: t('projectTree.sortName') },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={sortMode === opt.id}
                        onClick={() => persistSortMode(opt.id)}
                        className={cn(
                          'flex items-center justify-center h-7 px-1.5 rounded-[5px] text-[12px] transition-all cursor-pointer',
                          sortMode === opt.id
                            ? 'bg-background text-foreground font-medium shadow-minimal'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <Separator className="bg-foreground/[0.06]" />

                {/* 3. Filter: Starred only */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={favOnly}
                  onClick={() => setFavOnly((prev) => !prev)}
                  className="w-full flex items-center justify-between gap-2 px-1.5 py-1.5 rounded-[6px] text-[12px] text-foreground hover:bg-foreground/[0.04] transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Star className={cn('h-3.5 w-3.5 shrink-0', favOnly ? 'text-amber-500 fill-current' : 'text-muted-foreground')} />
                    <span className="truncate">{t('projectTree.favoritesOnly')}</span>
                  </span>
                  <span
                    aria-hidden
                    className={cn(
                      'relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors',
                      favOnly ? 'bg-amber-500' : 'bg-foreground/15',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-block h-3 w-3 rounded-full bg-background shadow-minimal transition-transform',
                        favOnly ? 'translate-x-3.5' : 'translate-x-0.5',
                      )}
                    />
                  </span>
                </button>
              </PopoverContent>
            </Popover>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <HeaderIconButton
                  icon={<Plus className="h-4 w-4" />}
                  tooltip={t('projectTree.addToDirectory')}
                  aria-label={t('projectTree.addToDirectory')}
                />
              </DropdownMenuTrigger>
              <StyledDropdownMenuContent align="end">
                {explorerCurrentProject && viewMode === 'explorer' ? (
                  <>
                    <StyledDropdownMenuItem onClick={() => onNewSessionInProject(explorerCurrentProject.config.id)}>
                      <SquarePen className="h-3.5 w-3.5" />
                      <span className="flex-1">{t('projectTree.newSessionInProject')}</span>
                    </StyledDropdownMenuItem>
                    <StyledDropdownMenuItem onClick={() => onOpenProjectSettings(explorerCurrentProject.config.slug)}>
                      <Settings2 className="h-3.5 w-3.5" />
                      <span className="flex-1">{t('projectTree.projectSettings')}</span>
                    </StyledDropdownMenuItem>
                  </>
                ) : (
                  <>
                    {canCreateSubgroupInActiveContainer && (
                      <StyledDropdownMenuItem onClick={() => onCreateSubgroup(activeContainerGroupId)}>
                        <FolderPlus className="h-3.5 w-3.5" />
                        <span className="flex-1">{t('projectTree.newSubgroup')}</span>
                      </StyledDropdownMenuItem>
                    )}
                    <StyledDropdownMenuItem onClick={() => onCreateProjectInGroup(activeContainerGroupId)}>
                      <Box className="h-3.5 w-3.5" />
                      <span className="flex-1">{t('projectTree.newProjectHere')}</span>
                    </StyledDropdownMenuItem>
                  </>
                )}
              </StyledDropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      />

      {/* Shared native SessionSearchHeader when search is open */}
      {searchOpen && (
        <SessionSearchHeader
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          onSearchClose={() => {
            setSearchQuery('')
            setSearchOpen(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              if (searchQuery) setSearchQuery('')
              else setSearchOpen(false)
            }
          }}
          inputRef={searchInputRef as React.RefObject<HTMLInputElement>}
          placeholder={t('projectTree.searchPlaceholder')}
          resultCount={filteredProjects.length + filteredSessions.length}
        />
      )}

      {/* Compact active filter indicator when Starred-only filter is enabled */}
      {favOnly && (
        <div className="shrink-0 mx-3 mb-1 flex items-center justify-between gap-2 px-2.5 py-1 rounded-[6px] bg-foreground/[0.03] text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <Star className="h-3 w-3 text-amber-500 fill-current shrink-0" />
            <span className="truncate">{t('projectTree.favoritesOnly')}</span>
          </span>
          <button
            type="button"
            onClick={() => setFavOnly(false)}
            className="shrink-0 inline-flex items-center gap-0.5 text-muted-foreground/80 hover:text-foreground transition-colors cursor-pointer"
          >
            <span>{t('projectTree.clearFilter')}</span>
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Windows Explorer-style path breadcrumb bar (always prioritizes the last/current segment) */}
      {viewMode === 'explorer' && !isFiltered && (() => {
        const { hiddenAncestors, visibleAncestors, current } = explorerBreadcrumbLayout
        const parentCrumb = explorerPathSegments.length > 1
          ? explorerPathSegments[explorerPathSegments.length - 2]
          : null
        const backButtonDropGroup = parentCrumb?.kind === 'group' && visibleAncestors.length === 0
          ? parentCrumb
          : null

        return (
          <div className="shrink-0 flex items-center gap-1 px-2 pb-1.5 min-h-[32px]">
            <button
              type="button"
              disabled={explorerPathSegments.length <= 1}
              data-explorer-crumb-group-id={backButtonDropGroup?.id}
              data-explorer-crumb-group-name={backButtonDropGroup?.name}
              aria-label={t('projectTree.explorerBack')}
              title={t('projectTree.explorerBack')}
              onClick={handleExplorerGoUp}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/3 hover:text-foreground disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <div
              ref={setBreadcrumbTrackEl}
              className="flex items-center gap-0.5 min-w-0 flex-1 overflow-hidden text-[12px]"
            >
              {hiddenAncestors.length > 0 && (
                <>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('common.more')}
                        title={hiddenAncestors.map((c) => c.name).join(' / ')}
                        className="flex h-5 px-1 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-foreground/3 hover:text-foreground transition-colors cursor-pointer"
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                    </DropdownMenuTrigger>
                    <StyledDropdownMenuContent align="start">
                      {hiddenAncestors.map((crumb) => (
                        <StyledDropdownMenuItem
                          key={`hidden:${crumb.kind}:${crumb.id}`}
                          onClick={() => {
                            if (crumb.kind === 'group') {
                              setExplorerLocation({ kind: 'group', groupId: crumb.id })
                            } else {
                              setExplorerLocation({ kind: 'project', projectId: crumb.id })
                            }
                          }}
                        >
                          <Folder className="h-3.5 w-3.5 text-foreground/45" />
                          <span className="flex-1 truncate max-w-[200px]">{crumb.name}</span>
                        </StyledDropdownMenuItem>
                      ))}
                    </StyledDropdownMenuContent>
                  </DropdownMenu>
                  <span className="text-foreground/25 select-none shrink-0">/</span>
                </>
              )}
              {visibleAncestors.map((crumb, idx) => (
                <React.Fragment key={`${crumb.kind}:${crumb.id}`}>
                  {idx > 0 && <span className="text-foreground/25 select-none shrink-0">/</span>}
                  <button
                    type="button"
                    data-explorer-crumb-group-id={crumb.kind === 'group' ? crumb.id : undefined}
                    data-explorer-crumb-group-name={crumb.kind === 'group' ? crumb.name : undefined}
                    onClick={() => {
                      if (crumb.kind === 'group') {
                        setExplorerLocation({ kind: 'group', groupId: crumb.id })
                      } else {
                        setExplorerLocation({ kind: 'project', projectId: crumb.id })
                      }
                    }}
                    title={crumb.name}
                    className="px-1.5 py-0.5 rounded-[5px] min-w-[28px] max-w-[120px] shrink truncate text-muted-foreground hover:bg-foreground/3 hover:text-foreground transition-colors cursor-pointer"
                  >
                    {crumb.name}
                  </button>
                </React.Fragment>
              ))}
              {visibleAncestors.length > 0 && (
                <span className="text-foreground/25 select-none shrink-0">/</span>
              )}
              {current && (
                <span
                  className={cn(
                    'px-1.5 py-0.5 truncate font-medium text-foreground',
                    visibleAncestors.length > 0 ? 'shrink-0 max-w-[75%]' : 'min-w-0 flex-1',
                  )}
                  title={current.name}
                >
                  {current.name}
                </span>
              )}
            </div>
            {explorerCurrentProject && (
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  title={t('projectTree.newSessionInProject')}
                  onClick={() => onNewSessionInProject(explorerCurrentProject.config.id)}
                  className="flex h-6 w-6 items-center justify-center rounded-[6px] text-muted-foreground hover:bg-foreground/3 hover:text-foreground transition-colors cursor-pointer"
                >
                  <SquarePen className="h-3.5 w-3.5" />
                </button>
                <ProjectFolderActions
                  project={explorerCurrentProject}
                  workspaceId={workspaceId}
                  groups={projectGroups}
                  onOpenSettings={onOpenProjectSettings}
                  triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                />
              </div>
            )}
          </div>
        )
      })()}

      {/* Body — right-clicking anywhere in blank space creates a subgroup or project in this root directory */}
      <ContextMenu modal={true}>
        <ContextMenuTrigger asChild>
          <div className="flex-1 min-h-0 flex flex-col">
            <ScrollArea viewportRef={scrollViewportRef} constrainContentWidth className="flex-1 min-h-0">
              <div className="pt-1 pb-2 space-y-1">
                {/* 1. Pinned section (shown in Tree mode, Search/Favorites, and Explorer root; hidden when drilled deep into Explorer) */}
                {orderedPinnedItems.length > 0
                  && (viewMode === 'tree' || isFiltered || (effectiveExplorerLocation.kind === 'group' && effectiveExplorerLocation.groupId === rootGroup.id)) && (
                  <div className="pb-1">
                    <div ref={pinnedZoneRef} className="space-y-0.5">
                      <div className="px-4 py-1.5 text-[11px] font-medium text-muted-foreground tracking-wider">
                        {t('projectTree.pinnedSection')}
                      </div>
                      {orderedPinnedItems.map((item) => {
                        if (item.kind === 'session') {
                          return renderFlatSessionRow(item.session, {
                            showProjectHint: true,
                            inPinnedArea: true,
                          })
                        }
                        const proj = item.project
                        const isDraggingPinnedProject = dragOverlay?.dragSource === 'pinned'
                          && dragOverlay.dragKind === 'project'
                          && dragOverlay.dragId === proj.config.id
                        return (
                          <div
                            key={`pin-proj:${proj.config.id}`}
                            data-pinned-row-kind="project"
                            data-pinned-row-id={proj.config.id}
                            data-pinned-row-name={proj.config.name}
                          >
                            <ContextMenu modal={true}>
                              <ContextMenuTrigger asChild>
                                <div
                                  role="button"
                                  tabIndex={0}
                                  draggable={false}
                                  onDragStart={(e) => e.preventDefault()}
                                  onContextMenu={(e) => e.stopPropagation()}
                                  onPointerDown={(e) => beginNodeDrag(e, 'project', proj.config.id, proj.config.name, null, 'pinned')}
                                  onClick={() => {
                                    if (dragSessionRef.current.suppressClick) return
                                    if (viewMode === 'explorer') {
                                      setExplorerLocation({ kind: 'project', projectId: proj.config.id })
                                    } else {
                                      setExpanded(proj.config.id, true)
                                    }
                                    const first = sessionsByProject.get(proj.config.id)?.[0]
                                    if (first) onSelectSession(first.id)
                                    else onNewSessionInProject(proj.config.id)
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      if (viewMode === 'explorer') {
                                        setExplorerLocation({ kind: 'project', projectId: proj.config.id })
                                      } else {
                                        setExpanded(proj.config.id, true)
                                      }
                                      const first = sessionsByProject.get(proj.config.id)?.[0]
                                      if (first) onSelectSession(first.id)
                                      else onNewSessionInProject(proj.config.id)
                                    }
                                  }}
                                  className={cn(
                                    'group/row mx-2 flex min-h-[38px] items-center gap-2 pl-[18px] pr-2 py-1.5 rounded-[8px] font-sans text-[13px] cursor-pointer active:cursor-grabbing touch-none hover:bg-foreground/2 transition-[background-color] duration-75 outline-none focus-visible:ring-1 focus-visible:ring-ring',
                                    isDraggingPinnedProject && 'opacity-30',
                                  )}
                                >
                                  <Box className="h-4 w-4 shrink-0 text-foreground/70" />
                                  <span className="flex-1 truncate font-medium text-foreground leading-snug">{proj.config.name}</span>
                                  <div
                                    className="flex h-6 items-center gap-0.5 shrink-0"
                                    data-no-drag="1"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <button
                                      type="button"
                                      data-no-drag="1"
                                      title={t('projectTree.unpin')}
                                      onClick={() => void handleToggleProjectPin(proj)}
                                      className="flex h-6 items-center px-1.5 rounded-[6px] opacity-0 pointer-events-none group-hover/row:opacity-100 group-hover/row:pointer-events-auto group-focus-within/row:opacity-100 group-focus-within/row:pointer-events-auto group-has-[[data-state=open]]/row:opacity-100 group-has-[[data-state=open]]/row:pointer-events-auto text-[11px] text-muted-foreground hover:text-foreground transition-opacity cursor-pointer shrink-0"
                                    >
                                      {t('projectTree.unpin')}
                                    </button>
                                    <div
                                      data-no-drag="1"
                                      className="opacity-0 pointer-events-none group-hover/row:opacity-100 group-hover/row:pointer-events-auto group-focus-within/row:opacity-100 group-focus-within/row:pointer-events-auto group-has-[[data-state=open]]/row:opacity-100 group-has-[[data-state=open]]/row:pointer-events-auto transition-opacity"
                                    >
                                      <ProjectFolderActions
                                        project={proj}
                                        workspaceId={workspaceId}
                                        groups={projectGroups}
                                        onNewSession={onNewSessionInProject}
                                        onOpenSettings={onOpenProjectSettings}
                                        triggerClassName="h-6 w-6 opacity-100 scale-100 transition-colors"
                                      />
                                    </div>
                                  </div>
                                </div>
                              </ContextMenuTrigger>
                              <StyledContextMenuContent>
                                <ContextMenuProvider>
                                  <ProjectFolderMenuItems
                                    project={proj}
                                    workspaceId={workspaceId}
                                    groups={projectGroups}
                                    onOpenSettings={onOpenProjectSettings}
                                    onNewSession={onNewSessionInProject}
                                    onTogglePin={(target) => void handleToggleProjectPin(target)}
                                    onToggleStar={(target) => void handleToggleProjectStar(target)}
                                    onRequestRename={(target) => setRenameProject({ slug: target.config.slug, name: target.config.name })}
                                  />
                                </ContextMenuProvider>
                              </StyledContextMenuContent>
                            </ContextMenu>
                          </div>
                        )
                      })}
                    </div>
                    <div className="px-4 pt-2 pb-1">
                      <Separator />
                    </div>
                  </div>
                )}

                {/* 2. Filtered state (Search or Favorites-only) */}
                {isFiltered ? (
                  <div className="space-y-2">
                    {filteredProjects.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-4 py-1.5 text-[11px] font-medium text-muted-foreground tracking-wider">
                          {favOnly && !q ? t('projectTree.starredProjectsSection') : t('projectTree.matchedProjectsSection')}
                        </div>
                        {filteredProjects.map((proj) => renderProjectRow(proj, 0, true))}
                      </div>
                    )}
                    {filteredSessions.length > 0 && (
                      <div>
                        <div className="px-4 py-1.5 text-[11px] font-medium text-muted-foreground tracking-wider">
                          {favOnly && !q ? t('projectTree.starredSessionsSection') : t('projectTree.matchedSessionsSection')}
                        </div>
                        {filteredSessions.map((session, idx) =>
                          renderFlatSessionRow(session, { showProjectHint: true, showSeparator: idx > 0 }),
                        )}
                      </div>
                    )}
                    {filteredProjects.length === 0 && filteredSessions.length === 0 && (
                      <div className="py-10 px-4 text-center text-xs text-muted-foreground">
                        {favOnly && !q ? t('projectTree.noFavoritesEmpty') : t('projectTree.noMatchesEmpty')}
                      </div>
                    )}
                  </div>
                ) : !hasAnyContent ? (
                  <div className="py-10 px-4 text-center space-y-3">
                    <p className="text-xs text-muted-foreground">{t('projectTree.emptyDirectoryHint')}</p>
                    <div className="flex items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => onCreateSubgroup(rootGroup.id)}
                        className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded-[6px] bg-foreground/[0.05] hover:bg-foreground/[0.09] text-foreground transition-colors cursor-pointer"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                        {t('projectTree.newSubgroup')}
                      </button>
                      <button
                        type="button"
                        onClick={() => onCreateProjectInGroup(rootGroup.id)}
                        className="inline-flex items-center gap-1 h-7 px-2.5 text-xs font-medium rounded-[6px] bg-foreground/[0.05] hover:bg-foreground/[0.09] text-foreground transition-colors cursor-pointer"
                      >
                        <Box className="h-3.5 w-3.5" />
                        {t('projectTree.newProjectHere')}
                      </button>
                    </div>
                  </div>
                ) : viewMode === 'explorer' ? (
                  /* 3a. Windows Explorer-style single-level hierarchical view */
                  renderExplorerView()
                ) : (
                  /* 3b. Normal 3-level tree zone with Feishu 3-zone DnD */
                  <div ref={treeZoneRef} className="space-y-0.5 pb-12">
                    {renderTreeBranch(rootGroup.id, 0)}
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>
        </ContextMenuTrigger>
        <StyledContextMenuContent>
          {explorerCurrentProject && viewMode === 'explorer' ? (
            <>
              <StyledContextMenuItem onClick={() => onNewSessionInProject(explorerCurrentProject.config.id)}>
                <SquarePen className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectTree.newSessionInProject')}</span>
              </StyledContextMenuItem>
              <StyledContextMenuItem onClick={() => onOpenProjectSettings(explorerCurrentProject.config.slug)}>
                <Settings2 className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectTree.projectSettings')}</span>
              </StyledContextMenuItem>
            </>
          ) : (
            <>
              {canCreateSubgroupInActiveContainer && (
                <StyledContextMenuItem onClick={() => onCreateSubgroup(activeContainerGroupId)}>
                  <FolderPlus className="h-3.5 w-3.5" />
                  <span className="flex-1">{t('projectTree.newSubgroup')}</span>
                </StyledContextMenuItem>
              )}
              <StyledContextMenuItem onClick={() => onCreateProjectInGroup(activeContainerGroupId)}>
                <Box className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectTree.newProjectHere')}</span>
              </StyledContextMenuItem>
            </>
          )}
        </StyledContextMenuContent>
      </ContextMenu>

      {/* Session rename dialog */}
      <RenameDialog
        open={Boolean(renameSession)}
        onOpenChange={(open) => {
          if (!open) setRenameSession(null)
        }}
        title={t('common.rename')}
        value={renameSession?.name ?? ''}
        onValueChange={(value) => setRenameSession((prev) => (prev ? { ...prev, name: value } : null))}
        onSubmit={() => {
          if (renameSession && renameSession.name.trim()) {
            onRenameSession(renameSession.id, renameSession.name.trim())
          }
          setRenameSession(null)
        }}
      />

      {/* Subgroup rename dialog (for right-click rename) */}
      <RenameDialog
        open={Boolean(renameGroup)}
        onOpenChange={(open) => {
          if (!open) setRenameGroup(null)
        }}
        title={t('common.rename')}
        value={renameGroup?.name ?? ''}
        onValueChange={(value) => setRenameGroup((prev) => (prev ? { ...prev, name: value } : null))}
        onSubmit={async () => {
          const trimmed = renameGroup?.name.trim()
          if (!renameGroup || !trimmed) return
          try {
            await window.electronAPI.updateProjectGroup(workspaceId, renameGroup.id, { name: trimmed })
            setRenameGroup(null)
            toast.success(t('projectInfo.saved'))
          } catch {
            toast.error(t('projectInfo.saveFailed'))
          }
        }}
      />

      {/* Project rename dialog (for right-click rename) */}
      <RenameDialog
        open={Boolean(renameProject)}
        onOpenChange={(open) => {
          if (!open) setRenameProject(null)
        }}
        title={t('common.rename')}
        value={renameProject?.name ?? ''}
        onValueChange={(value) => setRenameProject((prev) => (prev ? { ...prev, name: value } : null))}
        onSubmit={async () => {
          const trimmed = renameProject?.name.trim()
          if (!renameProject || !trimmed) return
          try {
            await window.electronAPI.updateProject(workspaceId, renameProject.slug, { name: trimmed })
            setRenameProject(null)
            toast.success(t('projectInfo.saved'))
          } catch {
            toast.error(t('projectInfo.saveFailed'))
          }
        }}
      />

      {/* Feishu Bitable-style drag portals (insertion line with leading dot + floating ghost pill) */}
      {dragOverlay && typeof document !== 'undefined' && createPortal(
        <>
          {dragOverlay.plan
            && dragOverlay.plan.kind !== 'inside'
            && dragOverlay.plan.kind !== 'session-to-project'
            && dragOverlay.plan.ok
            && dragOverlay.plan.lineTop !== undefined && (
            <div
              className="fixed h-[2px] bg-accent rounded-full pointer-events-none z-floating-menu"
              style={{
                top: `${dragOverlay.plan.lineTop - 1}px`,
                left: `${dragOverlay.plan.lineLeft ?? 0}px`,
                width: `${dragOverlay.plan.lineWidth ?? 60}px`,
              }}
            >
              <span className="absolute -left-[4px] -top-[3px] h-2 w-2 rounded-full bg-background border-2 border-accent" />
            </div>
          )}
          <div
            className="fixed pointer-events-none z-island-popover flex items-center gap-1.5 max-w-[280px] rounded-[8px] bg-background px-2.5 py-1.5 text-xs text-foreground shadow-dragging ring-1 ring-border"
            style={{
              left: `${Math.min(dragOverlay.x + 14, window.innerWidth - 290)}px`,
              top: `${Math.max(8, dragOverlay.y - 16)}px`,
            }}
          >
            {dragOverlay.dragKind === 'group' ? (
              <Folder className="h-3.5 w-3.5 shrink-0 text-foreground/60" />
            ) : dragOverlay.dragKind === 'project' ? (
              <Box className="h-3.5 w-3.5 shrink-0 text-foreground/70" />
            ) : (
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-foreground/60" />
            )}
            <span className="truncate font-medium">{dragOverlay.dragName}</span>
            {dragOverlay.plan && dragOverlay.labelText && (
              <span
                className={cn(
                  'shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium',
                  dragOverlay.plan.ok
                    ? 'bg-accent/15 text-accent'
                    : 'bg-destructive/15 text-destructive',
                )}
              >
                {dragOverlay.labelText}
              </span>
            )}
          </div>
        </>,
        document.body,
      )}
    </div>
  )
}
