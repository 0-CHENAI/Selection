/** Shared session menu after the classification workflow removal (#180). */
import { useTranslation } from 'react-i18next'
import {
  Box,
  Check,
  ArrowRightLeft,
  ArrowUpLeft,
  Columns2,
  Copy,
  FolderOpen,
  MailOpen,
  Pencil,
  RefreshCw,
  Send,
  Trash2,
} from 'lucide-react'

import { useMenuComponents } from '@/components/ui/menu-context'
import { getFileManagerName } from '@/lib/platform'
import type { SessionMeta } from '@/atoms/sessions'
import { hasMessagesMeta, hasUnreadMeta } from '@/utils/session'
import { LarkIcon, WeixinIcon } from '@/components/messaging/MessagingPlatformIcon'
import { useSessionMenuActions } from '@/hooks/useSessionMenuActions'

export interface SessionMenuProjectOption {
  id: string
  slug: string
  name: string
  /** Optional full directory breadcrumb label shown in project assignment menus. */
  pathLabel?: string
  /** Optional parent directory path shown as muted context alongside project name. */
  groupPathLabel?: string
}

export interface SessionMenuProps {
  item: SessionMeta
  hasTransferTargets?: boolean
  projects?: SessionMenuProjectOption[]
  onSetProjectId?: (projectId: string | null) => void
  onRename: () => void
  onMarkUnread: () => void
  onOpenInNewWindow: () => void
  onSendToWorkspace?: () => void
  onDelete: () => void
}

export function SessionMenu({
  item,
  onRename,
  onMarkUnread,
  onSendToWorkspace,
  onDelete,
  hasTransferTargets,
  projects = [],
  onSetProjectId,
}: SessionMenuProps) {
  const { t } = useTranslation()
  const actions = useSessionMenuActions({ item })
  const { MenuItem, Separator, Sub, SubTrigger, SubContent } = useMenuComponents()
  const showMarkUnread = !hasUnreadMeta(item) && hasMessagesMeta(item)
  const hasPreRenameItems = Boolean(
    (hasTransferTargets && onSendToWorkspace) ||
    (projects.length > 0 && onSetProjectId) ||
    showMarkUnread,
  )

  return (
    <>
      {hasTransferTargets && onSendToWorkspace && (
        <MenuItem onClick={onSendToWorkspace}>
          <Send className="h-3.5 w-3.5" />
          <span className="flex-1">{t('sessionMenu.sendToWorkspace')}</span>
        </MenuItem>
      )}

      {projects.length > 0 && onSetProjectId && (
        <Sub>
          <SubTrigger className="pr-2">
            <Box className="h-3.5 w-3.5" />
            <span className="flex-1">{t('sessionMenu.projects')}</span>
          </SubTrigger>
          <SubContent>
            <MenuItem onClick={() => onSetProjectId(null)}>
              {!item.projectId && <Check className="h-3.5 w-3.5" />}
              <span className={item.projectId ? 'flex-1 ml-[18px]' : 'flex-1'}>
                {t('sessionMenu.noProject')}
              </span>
            </MenuItem>
            <Separator />
            {projects.map(project => {
              const isBound = item.projectId === project.id
              return (
                <MenuItem key={project.id} onClick={() => onSetProjectId(project.id)}>
                  {isBound && <Check className="h-3.5 w-3.5 shrink-0" />}
                  <span
                    className={
                      isBound
                        ? 'flex flex-1 min-w-0 max-w-[260px] items-center gap-2'
                        : 'flex flex-1 min-w-0 max-w-[260px] ml-[18px] items-center gap-2'
                    }
                    title={project.pathLabel ?? project.name}
                  >
                    <span className="truncate">{project.name}</span>
                    {project.groupPathLabel && (
                      <span className="ml-auto max-w-[120px] truncate text-[11px] text-muted-foreground">
                        {project.groupPathLabel}
                      </span>
                    )}
                  </span>
                </MenuItem>
              )
            })}
          </SubContent>
        </Sub>
      )}

      {showMarkUnread && (
        <MenuItem onClick={onMarkUnread}>
          <MailOpen className="h-3.5 w-3.5" />
          <span className="flex-1">{t('sessionMenu.markAsUnread')}</span>
        </MenuItem>
      )}

      {hasPreRenameItems && <Separator />}
      <MenuItem onClick={onRename}>
        <Pencil className="h-3.5 w-3.5" />
        <span className="flex-1">{t('common.rename')}</span>
      </MenuItem>
      <MenuItem onClick={actions.bindToLark}>
        <LarkIcon size={14} />
        <span className="flex-1">{t('sessionMenu.bindToLark')}</span>
      </MenuItem>
      <MenuItem onClick={actions.bindToWeixin}>
        <WeixinIcon size={14} />
        <span className="flex-1">{t('sessionMenu.bindToWeixin')}</span>
      </MenuItem>
      <MenuItem onClick={actions.refreshTitle}>
        <RefreshCw className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.regenerateTitle')}</span>
      </MenuItem>

      <Separator />
      {item.handover && <>
        <MenuItem onClick={actions.viewHandover}><ArrowRightLeft className="h-3.5 w-3.5" /><span className="flex-1">{t('handover.viewBackground')}</span></MenuItem>
        <MenuItem onClick={actions.openHandoverSource} disabled={!actions.canOpenHandoverSource}><ArrowUpLeft className="h-3.5 w-3.5" /><span className="flex-1">{t(actions.canOpenHandoverSource ? 'handover.openSource' : 'handover.sourceRemoved')}</span></MenuItem>
        <Separator />
      </>}
      <MenuItem onClick={actions.openInNewPanel}>
        <Columns2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.openInNewPanel')}</span>
      </MenuItem>
      <MenuItem onClick={actions.showInFinder}>
        <FolderOpen className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.showInFileManager', { fileManager: getFileManagerName() })}</span>
      </MenuItem>
      <MenuItem onClick={actions.copyPath}>
        <Copy className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.copyPath')}</span>
      </MenuItem>

      <Separator />
      <MenuItem onClick={onDelete} variant="destructive">
        <Trash2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('common.delete')}</span>
      </MenuItem>
    </>
  )
}
