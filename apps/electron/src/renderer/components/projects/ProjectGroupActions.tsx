import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Box, FolderPlus, MoreHorizontal, Pencil, Plus, Unlink2 } from 'lucide-react'
import { toast } from 'sonner'
import { MAX_PROJECT_GROUP_DEPTH, type ProjectGroup } from '@craft-agent/shared/projects/types'
import { confirmAction } from '@/lib/confirmation'
import { RenameDialog } from '@/components/ui/rename-dialog'
import { DropdownMenuProvider, useMenuComponents } from '@/components/ui/menu-context'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { cn } from '@/lib/utils'

export interface ProjectGroupMenuItemsProps {
  group: ProjectGroup
  workspaceId: string
  /** 1-based depth (1 = L1 root directory, 2 = L2 subgroup, 3 = L3 subgroup). */
  depth: number
  onCreateSubgroup?: (parentGroupId: string) => void
  onCreateProjectInGroup?: (groupId: string) => void
  onRequestRename: (group: ProjectGroup) => void
  onDisbanded?: (groupId: string) => void
}

/**
 * Shared menu items for a directory group (works in both DropdownMenu and ContextMenu
 * via MenuComponentsProvider).
 */
export function ProjectGroupMenuItems({
  group,
  workspaceId,
  depth,
  onCreateSubgroup,
  onCreateProjectInGroup,
  onRequestRename,
  onDisbanded,
}: ProjectGroupMenuItemsProps) {
  const { t } = useTranslation()
  const { MenuItem, Separator } = useMenuComponents()
  const [disbanding, setDisbanding] = useState(false)

  const canCreateSubgroup = depth < MAX_PROJECT_GROUP_DEPTH && Boolean(onCreateSubgroup)

  async function handleDisband() {
    if (disbanding) return
    setDisbanding(true)
    try {
      const ok = await confirmAction(t('projectTree.disbandConfirm', { name: group.name }))
      if (!ok) return
      await window.electronAPI.disbandProjectGroup(workspaceId, group.id)
      onDisbanded?.(group.id)
      toast.success(t('projectTree.disbanded', { name: group.name }))
    } catch {
      toast.error(t('projectTree.disbandFailed'))
    } finally {
      setDisbanding(false)
    }
  }

  return (
    <>
      {canCreateSubgroup && (
        <MenuItem onClick={() => onCreateSubgroup?.(group.id)}>
          <FolderPlus className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.newSubgroup')}</span>
        </MenuItem>
      )}
      {onCreateProjectInGroup && (
        <MenuItem onClick={() => onCreateProjectInGroup(group.id)}>
          <Box className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.newProjectHere')}</span>
        </MenuItem>
      )}
      {(canCreateSubgroup || onCreateProjectInGroup) && <Separator />}
      <MenuItem onClick={() => onRequestRename(group)}>
        <Pencil className="h-3.5 w-3.5" />
        <span className="flex-1">{t('common.rename')}</span>
      </MenuItem>
      <Separator />
      <MenuItem onClick={handleDisband} disabled={disbanding}>
        <Unlink2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('projectTree.disbandGroup')}</span>
      </MenuItem>
    </>
  )
}

export interface ProjectGroupActionsProps {
  group: ProjectGroup
  workspaceId: string
  /** 1-based depth (1 = L1 root directory, 2 = L2 subgroup, 3 = L3 subgroup). */
  depth: number
  onCreateSubgroup?: (parentGroupId: string) => void
  onCreateProjectInGroup?: (groupId: string) => void
  /** Optional custom hover-reveal class (Column 1 uses group-hover/project-row, Column 2 uses group-hover/row). */
  triggerClassName?: string
  onDisbanded?: (groupId: string) => void
}

export function ProjectGroupActions({
  group,
  workspaceId,
  depth,
  onCreateSubgroup,
  onCreateProjectInGroup,
  triggerClassName,
  onDisbanded,
}: ProjectGroupActionsProps) {
  const { t } = useTranslation()
  const [renameOpen, setRenameOpen] = useState(false)
  const [name, setName] = useState('')

  async function handleRename() {
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      await window.electronAPI.updateProjectGroup(workspaceId, group.id, { name: trimmed })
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
            aria-label={t('projectTree.groupActions', { name: group.name })}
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
            <ProjectGroupMenuItems
              group={group}
              workspaceId={workspaceId}
              depth={depth}
              onCreateSubgroup={onCreateSubgroup}
              onCreateProjectInGroup={onCreateProjectInGroup}
              onRequestRename={(target) => {
                setName(target.name)
                setRenameOpen(true)
              }}
              onDisbanded={onDisbanded}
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
        onSubmit={handleRename}
      />
    </>
  )
}

/** Hover-reveal `+` dropdown button on the Column 1 "Projects" section row. */
export function ProjectSectionAddAction({
  onCreateRootDirectory,
  onCreateProject,
}: {
  onCreateRootDirectory: () => void
  onCreateProject: () => void
}) {
  const { t } = useTranslation()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t('projectTree.addProjectOrDirectory')}
          data-touch-reveal="true"
          className="flex h-6 w-6 items-center justify-center rounded-[6px] text-foreground/50 opacity-0 scale-90 transition-[opacity,scale] duration-150 ease-out motion-reduce:transition-none group-hover/project-row:scale-100 group-focus-within/project-row:scale-100 data-[state=open]:scale-100 hover:bg-foreground/10 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring group-hover/project-row:opacity-100 group-focus-within/project-row:opacity-100 data-[state=open]:opacity-100"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <StyledDropdownMenuContent align="end">
        <StyledDropdownMenuItem onClick={onCreateRootDirectory}>
          <FolderPlus className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectTree.newRootDirectory')}</span>
        </StyledDropdownMenuItem>
        <StyledDropdownMenuItem onClick={onCreateProject}>
          <Box className="h-3.5 w-3.5" />
          <span className="flex-1">{t('sidebarMenu.addProject')}</span>
        </StyledDropdownMenuItem>
      </StyledDropdownMenuContent>
    </DropdownMenu>
  )
}
