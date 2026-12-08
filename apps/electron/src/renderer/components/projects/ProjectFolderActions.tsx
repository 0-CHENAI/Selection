import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Check,
  FolderInput,
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  Settings2,
  SquarePen,
  Star,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import type { LoadedProject, ProjectGroup } from '@craft-agent/shared/projects/types'
import { confirmAction } from '@/lib/confirmation'
import { getFileManagerName } from '@/lib/platform'
import { RenameDialog } from '@/components/ui/rename-dialog'
import { DropdownMenuProvider, useMenuComponents } from '@/components/ui/menu-context'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
} from '@/components/ui/styled-dropdown'
import { cn } from '@/lib/utils'
import { buildGroupOptionList } from './project-tree-model'

export interface ProjectFolderMenuItemsProps {
  project: LoadedProject
  workspaceId: string
  groups?: readonly ProjectGroup[]
  onOpenSettings?: (slug: string) => void
  onNewSession?: (projectId: string) => void
  onTogglePin?: (project: LoadedProject) => void
  onToggleStar?: (project: LoadedProject) => void
  onRequestRename: (project: LoadedProject) => void
}

/**
 * Shared menu items for a project row (works in both DropdownMenu and ContextMenu
 * via MenuComponentsProvider).
 */
export function ProjectFolderMenuItems({
  project,
  workspaceId,
  groups = [],
  onOpenSettings,
  onNewSession,
  onTogglePin,
  onToggleStar,
  onRequestRename,
}: ProjectFolderMenuItemsProps) {
  const { t } = useTranslation()
  const { MenuItem, Separator, Sub, SubTrigger, SubContent } = useMenuComponents()
  const [deleting, setDeleting] = useState(false)

  const groupOptions = useMemo(() => buildGroupOptionList(groups), [groups])

  async function moveToGroup(groupId: string | null) {
    if ((project.config.groupId ?? null) === groupId) return
    try {
      await window.electronAPI.updateProject(workspaceId, project.config.slug, { groupId })
      toast.success(t('projectInfo.saved'))
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }

  async function showInFolder() {
    try {
      await window.electronAPI.showInFolder(project.folderPath)
    } catch {
      toast.error(t('toast.failedToOpenFile'))
    }
  }

  async function deleteProject() {
    if (deleting) return
    setDeleting(true)
    try {
      if (!await confirmAction(t('projectInfo.deleteConfirm', { name: project.config.name }))) return
      await window.electronAPI.deleteProject(workspaceId, project.config.slug)
      toast.success(t('projectsList.deleted', { name: project.config.name }))
    } catch {
      toast.error(t('projectsList.deleteFailed'))
    } finally {
      setDeleting(false)
    }
  }

  const hasQuickSection = Boolean(onNewSession || onTogglePin || onToggleStar)

  return (
    <>
      {onNewSession && (
        <MenuItem onClick={() => onNewSession(project.config.id)}>
          <SquarePen className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.newSessionInProject')}</span>
        </MenuItem>
      )}
      {onTogglePin && (
        <MenuItem onClick={() => onTogglePin(project)}>
          <Pin className="h-3.5 w-3.5" />
          <span className="flex-1">{project.config.pinned ? t('projectTree.unpin') : t('projectTree.pin')}</span>
        </MenuItem>
      )}
      {onToggleStar && (
        <MenuItem onClick={() => onToggleStar(project)}>
          <Star className="h-3.5 w-3.5" />
          <span className="flex-1">{project.config.starred ? t('projectTree.unstar') : t('projectTree.star')}</span>
        </MenuItem>
      )}
      {hasQuickSection && <Separator />}
      {onOpenSettings && (
        <MenuItem onClick={() => onOpenSettings(project.config.slug)}>
          <Settings2 className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.projectSettings')}</span>
        </MenuItem>
      )}
      <MenuItem onClick={() => onRequestRename(project)}>
        <Pencil className="h-3.5 w-3.5" />
        <span className="flex-1">{t('common.rename')}</span>
      </MenuItem>
      {groupOptions.length > 0 && (
        <Sub>
          <SubTrigger className="pr-2">
            <FolderInput className="h-3.5 w-3.5" />
            <span className="flex-1">{t('projectTree.moveToGroup')}</span>
          </SubTrigger>
          <SubContent>
            <MenuItem onClick={() => void moveToGroup(null)}>
              {!project.config.groupId && <Check className="h-3.5 w-3.5" />}
              <span className={project.config.groupId ? 'flex-1 ml-[18px]' : 'flex-1'}>
                {t('projectTree.ungroupedOption')}
              </span>
            </MenuItem>
            <Separator />
            {groupOptions.map((option) => {
              const isCurrent = project.config.groupId === option.id
              return (
                <MenuItem key={option.id} onClick={() => void moveToGroup(option.id)}>
                  {isCurrent && <Check className="h-3.5 w-3.5" />}
                  <span className={cn('flex-1 truncate max-w-[200px]', !isCurrent && 'ml-[18px]')}>
                    {option.pathLabel}
                  </span>
                </MenuItem>
              )
            })}
          </SubContent>
        </Sub>
      )}
      <MenuItem onClick={showInFolder}>
        <FolderOpen className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.showInFileManager', { fileManager: getFileManagerName() })}</span>
      </MenuItem>
      <Separator />
      <MenuItem onClick={deleteProject} variant="destructive" disabled={deleting}>
        <Trash2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('projectsList.delete')}</span>
      </MenuItem>
    </>
  )
}

export interface ProjectFolderActionsProps {
  project: LoadedProject
  workspaceId: string
  groups?: readonly ProjectGroup[]
  onOpenSettings?: (slug: string) => void
  onNewSession?: (projectId: string) => void
  triggerClassName?: string
}

export function ProjectFolderActions({
  project,
  workspaceId,
  groups = [],
  onOpenSettings,
  onNewSession,
  triggerClassName,
}: ProjectFolderActionsProps) {
  const { t } = useTranslation()
  const [renameOpen, setRenameOpen] = useState(false)
  const [name, setName] = useState('')

  async function rename() {
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      await window.electronAPI.updateProject(workspaceId, project.config.slug, { name: trimmed })
      setRenameOpen(false)
      toast.success(t('projectInfo.saved'))
    } catch {
      toast.error(t('projectInfo.saveFailed'))
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-no-drag="1"
            aria-label={t('projectsList.folderActions', { name: project.config.name })}
            data-touch-reveal="true"
            className={cn(
              'flex h-6 w-6 items-center justify-center rounded-[6px] text-foreground/50 opacity-0 scale-90 transition-[opacity,scale] duration-150 ease-out motion-reduce:transition-none hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:scale-100 data-[state=open]:opacity-100',
              triggerClassName ?? 'group-hover/project-row:scale-100 group-focus-within/project-row:scale-100 group-hover/project-row:opacity-100 group-focus-within/project-row:opacity-100',
            )}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end">
          <DropdownMenuProvider>
            <ProjectFolderMenuItems
              project={project}
              workspaceId={workspaceId}
              groups={groups}
              onOpenSettings={onOpenSettings}
              onNewSession={onNewSession}
              onRequestRename={(target) => {
                setName(target.config.name)
                setRenameOpen(true)
              }}
            />
          </DropdownMenuProvider>
        </StyledDropdownMenuContent>
      </DropdownMenu>
      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        title={t('common.rename')}
        value={name}
        onValueChange={setName}
        onSubmit={rename}
      />
    </>
  )
}
