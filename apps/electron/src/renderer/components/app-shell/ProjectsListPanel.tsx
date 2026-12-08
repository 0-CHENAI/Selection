import { CompletionUnreadMark, SessionRunningMark } from './CompletionUnreadMark'
import { confirmAction } from '@/lib/confirmation'
/**
 * ProjectsListPanel
 *
 * Workspace-scoped project list shown in the navigator slot when the Projects
 * sidebar item is active. Mirrors the lightweight skeleton of
 * SkillsListPanel / AutomationsListPanel — no multi-select / drag-drop in v1.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Box, FolderPlus, MessageSquare, Plus, Settings2, SquarePen, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { ScrollArea } from '@/components/ui/scroll-area'
import { EntityRow } from '@/components/ui/entity-row'
import { EntityListEmptyScreen } from '@/components/ui/entity-list-empty'
import { useMenuComponents } from '@/components/ui/menu-context'
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
  StyledContextMenuItem,
} from '@/components/ui/styled-context-menu'
import type { LoadedProject, ProjectGroup } from '@craft-agent/shared/projects/types'
import { getGroupPathSegments } from '@/components/projects/project-tree-model'

export interface ProjectsListPanelProps {
  projects: LoadedProject[]
  projectGroups?: readonly ProjectGroup[]
  workspaceId: string
  onProjectClick: (slug: string) => void
  onAddProject?: () => void
  onAddProjectGroup?: () => void
  /** Start a fresh draft session bound to this project. */
  onNewSession?: (projectId: string) => void
  /** Jump to All Sessions filtered by this project's id. */
  onJumpToSessions?: (projectId: string) => void
  selectedProjectSlug?: string | null
  unreadProjectIds?: ReadonlySet<string>
  runningProjectIds?: ReadonlySet<string>
  className?: string
}

export function ProjectsListPanel({
  projects,
  projectGroups = [],
  workspaceId,
  onProjectClick,
  onAddProject,
  onAddProjectGroup,
  onNewSession,
  onJumpToSessions,
  selectedProjectSlug,
  unreadProjectIds,
  runningProjectIds,
  className,
}: ProjectsListPanelProps) {
  const { t } = useTranslation()

  const handleDelete = React.useCallback(async (project: LoadedProject) => {
    // Deleting a project rm -rf's its folder + all assets, so confirm first — mirrors the
    // ProjectInfoPage delete (shares the same wording key) instead of deleting on a single click.
    if (!await confirmAction(t('projectInfo.deleteConfirm', { name: project.config.name }))) return
    try {
      await window.electronAPI.deleteProject(workspaceId, project.config.slug)
      toast.success(t('projectsList.deleted', { name: project.config.name }))
    } catch (err) {
      console.error('[ProjectsListPanel] Failed to delete project:', err)
      toast.error(t('projectsList.deleteFailed'))
    }
  }, [workspaceId, t])

  const wrapBlankContextMenu = (content: React.ReactNode) => {
    if (!onAddProject && !onAddProjectGroup) return content
    return (
      <ContextMenu modal={true}>
        <ContextMenuTrigger asChild>
          <div className={cn('flex flex-col flex-1 min-h-0', className)}>
            {content}
          </div>
        </ContextMenuTrigger>
        <StyledContextMenuContent>
          {onAddProjectGroup && (
            <StyledContextMenuItem onClick={onAddProjectGroup}>
              <FolderPlus className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectTree.newRootDirectory')}</span>
            </StyledContextMenuItem>
          )}
          {onAddProject && (
            <StyledContextMenuItem onClick={onAddProject}>
              <Box className="h-3.5 w-3.5" />
              <span className="flex-1">{t('sidebarMenu.addProject')}</span>
            </StyledContextMenuItem>
          )}
        </StyledContextMenuContent>
      </ContextMenu>
    )
  }

  if (projects.length === 0) {
    return wrapBlankContextMenu(
      <div className="flex flex-col flex-1 min-h-0">
        <EntityListEmptyScreen
          icon={<Box />}
          title={t('projectsList.empty')}
          description={t('projectsList.emptyDescription')}
        >
          {onAddProject && (
            <button
              type="button"
              onClick={onAddProject}
              className="inline-flex items-center gap-1 h-7 px-3 text-xs font-medium rounded-[8px] bg-background shadow-minimal hover:bg-foreground/[0.03] transition-colors"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('projectsList.addProject')}
            </button>
          )}
        </EntityListEmptyScreen>
      </div>,
    )
  }

  return wrapBlankContextMenu(
    <div className="flex flex-col flex-1 min-h-0">
      <ScrollArea className="flex-1">
        <div className="pb-2" data-list-role="projects">
          <div className="pt-1">
            {projects.map((project, index) => (
              <ProjectRow
                key={project.config.slug}
                project={project}
                groupPath={getGroupPathSegments(projectGroups, project.config.groupId).join(' / ')}
                hasUnread={unreadProjectIds?.has(project.config.id)}
                isProcessing={runningProjectIds?.has(project.config.id)}
                isSelected={selectedProjectSlug === project.config.slug}
                isFirst={index === 0}
                onClick={() => onProjectClick(project.config.slug)}
                onDelete={() => handleDelete(project)}
                onNewSession={onNewSession ? () => onNewSession(project.config.id) : undefined}
                onJumpToSessions={onJumpToSessions ? () => onJumpToSessions(project.config.id) : undefined}
              />
            ))}
          </div>
        </div>
      </ScrollArea>
    </div>,
  )
}

interface ProjectRowProps {
  hasUnread?: boolean
  isProcessing?: boolean
  project: LoadedProject
  groupPath?: string
  isSelected: boolean
  isFirst: boolean
  onClick: () => void
  onDelete: () => void
  onNewSession?: () => void
  onJumpToSessions?: () => void
}

function ProjectRow({ hasUnread, isProcessing, project, groupPath, isSelected, isFirst, onClick, onDelete, onNewSession, onJumpToSessions }: ProjectRowProps) {
  const config = project.config
  const description = config.description?.trim()
  const baseSubtitle = description
    ? description
    : config.workingDirectory
      ? config.workingDirectory
      : ''
  const subtitleText = groupPath
    ? (baseSubtitle ? `${groupPath} · ${baseSubtitle}` : groupPath)
    : baseSubtitle
  const subtitle = subtitleText
    ? <span className="block w-full truncate" title={subtitleText}>{subtitleText}</span>
    : ''

  return (
    <div onContextMenu={(e) => e.stopPropagation()}>
      <EntityRow
        showSeparator={!isFirst}
        separatorClassName="pl-10 pr-4"
        isSelected={isSelected}
        onMouseDown={(e: React.MouseEvent) => {
          if (e.button === 0) onClick()
        }}
        icon={<Box className="h-3.5 w-3.5 text-foreground/70" />}
        title={config.name}
        trailing={hasUnread || isProcessing ? <span className="inline-flex items-center gap-1.5">{isProcessing && <SessionRunningMark />}{hasUnread && <CompletionUnreadMark />}</span> : undefined}
        subtitle={subtitle}
        menuContent={
          <ProjectRowMenu
            onDelete={onDelete}
            onNewSession={onNewSession}
            onJumpToSessions={onJumpToSessions}
            onOpenSettings={onClick}
          />
        }
      />
    </div>
  )
}

function ProjectRowMenu({
  onDelete,
  onNewSession,
  onJumpToSessions,
  onOpenSettings,
}: {
  onDelete: () => void
  onNewSession?: () => void
  onJumpToSessions?: () => void
  onOpenSettings: () => void
}) {
  const { t } = useTranslation()
  const { MenuItem, Separator } = useMenuComponents()
  return (
    <>
      {onNewSession && (
        <MenuItem onClick={onNewSession}>
          <SquarePen className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.newSessionInProject')}</span>
        </MenuItem>
      )}
      {onJumpToSessions && (
        <MenuItem onClick={onJumpToSessions}>
          <MessageSquare className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectsList.jumpToSessions')}</span>
        </MenuItem>
      )}
      <MenuItem onClick={onOpenSettings}>
        <Settings2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('projectTree.projectSettings')}</span>
      </MenuItem>
      <Separator />
      <MenuItem onClick={onDelete} variant="destructive">
        <Trash2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('projectsList.delete')}</span>
      </MenuItem>
    </>
  )
}
