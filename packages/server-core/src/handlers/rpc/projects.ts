import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { pushTyped, type RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.projects.GET,
  RPC_CHANNELS.projects.GET_ONE,
  RPC_CHANNELS.projects.CREATE,
  RPC_CHANNELS.projects.UPDATE,
  RPC_CHANNELS.projects.DELETE,
  RPC_CHANNELS.projects.LIST_ASSETS,
  RPC_CHANNELS.projects.UPLOAD_ASSET,
  RPC_CHANNELS.projects.DELETE_ASSET,
  RPC_CHANNELS.projects.GET_TREE_META,
  RPC_CHANNELS.projects.CREATE_GROUP,
  RPC_CHANNELS.projects.UPDATE_GROUP,
  RPC_CHANNELS.projects.DISBAND_GROUP,
  RPC_CHANNELS.projects.REORDER_TREE,
  RPC_CHANNELS.projects.SET_SESSION_PINNED,
  RPC_CHANNELS.projects.SET_SESSION_STARRED,
] as const

export function registerProjectsHandlers(server: RpcServer, deps: HandlerDeps): void {
  const log = deps.platform.logger

  async function broadcastChanged(workspaceId: string, workspaceRootPath: string): Promise<void> {
    const { loadWorkspaceProjects } = await import('@craft-agent/shared/projects')
    const projects = loadWorkspaceProjects(workspaceRootPath)
    pushTyped(server, RPC_CHANNELS.projects.CHANGED, { to: 'workspace', workspaceId }, workspaceId, projects)
  }

  async function broadcastTreeMetaChanged(workspaceId: string, workspaceRootPath: string): Promise<void> {
    const { loadProjectTreeMetadata } = await import('@craft-agent/shared/projects')
    const meta = loadProjectTreeMetadata(workspaceRootPath)
    pushTyped(server, RPC_CHANNELS.projects.TREE_META_CHANGED, { to: 'workspace', workspaceId }, workspaceId, meta)
  }

  // List all projects for a workspace
  server.handle(RPC_CHANNELS.projects.GET, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) {
      log.error(`PROJECTS_GET: Workspace not found: ${workspaceId}`)
      return []
    }
    const { loadWorkspaceProjects } = await import('@craft-agent/shared/projects')
    return loadWorkspaceProjects(workspace.rootPath)
  })

  // Get one project (by id or slug)
  server.handle(RPC_CHANNELS.projects.GET_ONE, async (_ctx, workspaceId: string, projectIdOrSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return null
    const { loadProject, loadProjectById } = await import('@craft-agent/shared/projects')
    return loadProject(workspace.rootPath, projectIdOrSlug)
      ?? loadProjectById(workspace.rootPath, projectIdOrSlug)
  })

  // Create a new project
  server.handle(RPC_CHANNELS.projects.CREATE, async (_ctx, workspaceId: string, input: import('@craft-agent/shared/projects').CreateProjectInput) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { createProject } = await import('@craft-agent/shared/projects')
    const project = createProject(workspace.rootPath, {
      name: input?.name ?? '',
      description: input?.description,
      workingDirectory: input?.workingDirectory ?? '',
      details: input?.details,
      colorTheme: input?.colorTheme,
      color: input?.color,
      groupId: input?.groupId,
    })
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Created project: ${project.slug}`)
    return project
  })

  // Update project (partial patch). Slug stays stable.
  server.handle(RPC_CHANNELS.projects.UPDATE, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    patch: Partial<Omit<import('@craft-agent/shared/projects').ProjectConfig, 'id' | 'slug' | 'createdAt'>>,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { loadProject, updateProject } = await import('@craft-agent/shared/projects')
    const existing = loadProject(workspace.rootPath, projectSlug)
    const updated = updateProject(workspace.rootPath, projectSlug, patch)
    const nextDirectory = updated.workingDirectory?.trim()
    const previousDirectory = existing?.config.workingDirectory?.trim()
    if (nextDirectory && nextDirectory !== previousDirectory) {
      await deps.sessionManager.alignProjectConversationDirectories?.(workspace.id, updated.id, nextDirectory)
    }
    await broadcastChanged(workspaceId, workspace.rootPath)
    return updated
  })

  // Delete a project and its sessions through the normal session lifecycle.
  server.handle(RPC_CHANNELS.projects.DELETE, async (_ctx, workspaceId: string, projectSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)

    const { loadProject, deleteProject } = await import('@craft-agent/shared/projects')
    const project = loadProject(workspace.rootPath, projectSlug)
    if (!project) {
      log.warn(`PROJECTS_DELETE: project ${projectSlug} not found`)
      return
    }

    await deps.sessionManager.waitForInit()
    const { listSessions } = await import('@craft-agent/shared/sessions')
    const sessions = new Map(listSessions(workspace.rootPath).map(session => [session.id, session.projectId]))
    // Live metadata wins over pending disk writes; include disk-only sessions too.
    for (const session of deps.sessionManager.getSessions(workspace.id)) {
      sessions.set(session.id, session.projectId)
    }
    let deleted = 0
    for (const [sessionId, projectId] of sessions) {
      if (projectId !== project.config.id) continue
      await deps.sessionManager.deleteSession(sessionId)
      deleted++
    }
    // Keep the project if session cleanup fails so deletion can be retried.
    deleteProject(workspace.rootPath, projectSlug)
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Deleted project ${projectSlug} (${deleted} sessions deleted)`)
  })

  // List assets in a project
  server.handle(RPC_CHANNELS.projects.LIST_ASSETS, async (_ctx, workspaceId: string, projectSlug: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) return []
    const { listProjectAssets } = await import('@craft-agent/shared/projects')
    return listProjectAssets(workspace.rootPath, projectSlug)
  })

  // Upload an asset (base64 / text / sourcePath)
  server.handle(RPC_CHANNELS.projects.UPLOAD_ASSET, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    input: import('@craft-agent/shared/projects').UploadProjectAssetInput,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { uploadProjectAsset } = await import('@craft-agent/shared/projects')
    const asset = uploadProjectAsset(workspace.rootPath, projectSlug, input)
    await broadcastChanged(workspaceId, workspace.rootPath)
    log.info(`Uploaded asset ${asset.filename} to project ${projectSlug}`)
    return asset
  })

  // Delete an asset by filename
  server.handle(RPC_CHANNELS.projects.DELETE_ASSET, async (
    _ctx,
    workspaceId: string,
    projectSlug: string,
    filename: string,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { deleteProjectAsset } = await import('@craft-agent/shared/projects')
    deleteProjectAsset(workspace.rootPath, projectSlug, filename)
    await broadcastChanged(workspaceId, workspace.rootPath)
  })

  // Load virtual project tree metadata (groups + pinned/starred sessions)
  server.handle(RPC_CHANNELS.projects.GET_TREE_META, async (_ctx, workspaceId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    const { createEmptyProjectTreeMetadata, loadProjectTreeMetadata } = await import('@craft-agent/shared/projects')
    if (!workspace) {
      log.error(`PROJECTS_GET_TREE_META: Workspace not found: ${workspaceId}`)
      return createEmptyProjectTreeMetadata()
    }
    return loadProjectTreeMetadata(workspace.rootPath)
  })

  // Create a virtual project directory group (L1 root or nested subgroup up to depth 3)
  server.handle(RPC_CHANNELS.projects.CREATE_GROUP, async (
    _ctx,
    workspaceId: string,
    input: import('@craft-agent/shared/projects').CreateProjectGroupInput,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { createProjectGroup } = await import('@craft-agent/shared/projects')
    const { group } = createProjectGroup(workspace.rootPath, input)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    log.info(`Created project group: ${group.id} (${group.name})`)
    return group
  })

  // Rename, reparent, or reorder a project group
  server.handle(RPC_CHANNELS.projects.UPDATE_GROUP, async (
    _ctx,
    workspaceId: string,
    groupId: string,
    patch: import('@craft-agent/shared/projects').UpdateProjectGroupPatch,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { updateProjectGroup } = await import('@craft-agent/shared/projects')
    const { group } = updateProjectGroup(workspace.rootPath, groupId, patch)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    return group
  })

  // Non-destructively disband a project group (promotes child groups and projects to parent level)
  server.handle(RPC_CHANNELS.projects.DISBAND_GROUP, async (_ctx, workspaceId: string, groupId: string) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { disbandProjectGroup } = await import('@craft-agent/shared/projects')
    const { updatedProjectsCount } = disbandProjectGroup(workspace.rootPath, groupId)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    if (updatedProjectsCount > 0) {
      await broadcastChanged(workspaceId, workspace.rootPath)
    }
    log.info(`Disbanded project group ${groupId} (promoted ${updatedProjectsCount} projects)`)
  })

  // Atomically reorder/reparent groups and projects from drag-and-drop
  server.handle(RPC_CHANNELS.projects.REORDER_TREE, async (
    _ctx,
    workspaceId: string,
    items: import('@craft-agent/shared/projects').ProjectTreeReorderItem[],
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { reorderProjectTree } = await import('@craft-agent/shared/projects')
    const { updatedProjectsCount } = reorderProjectTree(workspace.rootPath, items)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    if (updatedProjectsCount > 0) {
      await broadcastChanged(workspaceId, workspace.rootPath)
    }
  })

  // Pin or unpin a session in the workspace navigator
  server.handle(RPC_CHANNELS.projects.SET_SESSION_PINNED, async (
    _ctx,
    workspaceId: string,
    sessionId: string,
    pinned: boolean,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { setProjectTreeSessionPinned } = await import('@craft-agent/shared/projects')
    const meta = setProjectTreeSessionPinned(workspace.rootPath, sessionId, pinned)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    return meta
  })

  // Star (favorite) or unstar a session in the workspace navigator
  server.handle(RPC_CHANNELS.projects.SET_SESSION_STARRED, async (
    _ctx,
    workspaceId: string,
    sessionId: string,
    starred: boolean,
  ) => {
    const workspace = getWorkspaceByNameOrId(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    const { setProjectTreeSessionStarred } = await import('@craft-agent/shared/projects')
    const meta = setProjectTreeSessionStarred(workspace.rootPath, sessionId, starred)
    await broadcastTreeMetaChanged(workspaceId, workspace.rootPath)
    return meta
  })
}
