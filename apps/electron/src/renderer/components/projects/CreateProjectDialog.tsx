/**
 * CreateProjectDialog — Name plus a required working folder.
 *
 * The folder is chosen with the native picker (or the server browser when
 * the app is remote). An empty name is filled from the folder name unless
 * the user has already typed one.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@craft-agent/ui'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useRegisterModal } from '@/context/ModalContext'
import { useDirectoryPicker } from '@/hooks/useDirectoryPicker'
import { ServerDirectoryBrowser } from '@/components/ServerDirectoryBrowser'
import { cn } from '@/lib/utils'
import {
  createProjectBlocker,
  suggestProjectNameFromFolder,
} from '@craft-agent/shared/projects/working-directory'
import { shouldSubmitProjectNameOnKeyDown } from './project-name-submit'
import type { ProjectGroupOption } from './project-tree-model'

interface CreateProjectDialogProps {
  open: boolean
  onCancel: () => void
  onSubmit: (input: { name: string; workingDirectory: string; groupId?: string | null }) => void
  /** Optional directory group options for placing the new project directly inside a group. */
  groupOptions?: ProjectGroupOption[]
  /** Initial group selection when opened from inside a specific directory group. */
  defaultGroupId?: string | null
  /** Playground and tests can supply a folder instead of the native dialog. */
  pickFolder?: () => Promise<string | null | undefined>
}

export function CreateProjectDialog({
  open,
  onCancel,
  onSubmit,
  groupOptions = [],
  defaultGroupId = null,
  pickFolder,
}: CreateProjectDialogProps) {
  const { t } = useTranslation()
  const [name, setName] = React.useState('')
  const [folder, setFolder] = React.useState('')
  const [groupId, setGroupId] = React.useState<string>('')
  const [suggestion, setSuggestion] = React.useState('')
  const [attempted, setAttempted] = React.useState(false)
  const isComposingRef = React.useRef(false)
  const nameRef = React.useRef(name)
  const suggestionRef = React.useRef(suggestion)
  nameRef.current = name
  suggestionRef.current = suggestion

  useRegisterModal(open, onCancel)

  React.useEffect(() => {
    if (open) {
      setName('')
      setFolder('')
      setGroupId(defaultGroupId ?? '')
      setSuggestion('')
      setAttempted(false)
      isComposingRef.current = false
    }
  }, [open, defaultGroupId])

  const applyFolder = React.useCallback((path: string) => {
    const trimmed = path.trim()
    if (!trimmed) return
    const next = suggestProjectNameFromFolder({
      currentName: nameRef.current,
      previousSuggestion: suggestionRef.current,
      folderPath: trimmed,
    })
    setFolder(trimmed)
    setName(next.name)
    setSuggestion(next.suggestion)
    setAttempted(false)
  }, [])

  const {
    pickDirectory,
    showServerBrowser,
    serverBrowserMode,
    cancelServerBrowser,
    confirmServerBrowser,
  } = useDirectoryPicker(applyFolder)

  const blocker = createProjectBlocker({ name, workingDirectory: folder })
  const showFolderError = attempted && blocker === 'folder'

  const handleChooseFolder = () => {
    if (pickFolder) {
      void pickFolder().then((path) => {
        if (typeof path === 'string') applyFolder(path)
      })
      return
    }
    pickDirectory()
  }

  const handleSubmit = () => {
    if (blocker) {
      setAttempted(true)
      return
    }
    onSubmit({
      name: name.trim(),
      workingDirectory: folder.trim(),
      ...(groupId ? { groupId } : {}),
    })
  }

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onCancel()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('projectsList.createDialogTitle')}</DialogTitle>
        </DialogHeader>

        <div className="min-w-0 space-y-4 pt-2">
          <div className="min-w-0 space-y-1.5">
            <div className="text-sm font-medium">{t('projectsList.createDialogFolderLabel')}</div>
            <div
              role="group"
              aria-invalid={showFolderError || undefined}
              aria-describedby="create-project-folder-hint"
              className={cn(
                'flex min-w-0 items-center gap-3 overflow-hidden rounded-xl border bg-background px-3 py-3',
                showFolderError ? 'border-destructive/60' : 'border-border/60',
              )}
            >
              <FolderOpen className="h-4 w-4 shrink-0 text-foreground/70" />
              {folder ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <p
                      tabIndex={0}
                      className="min-w-0 flex-1 truncate text-sm font-mono text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {folder}
                    </p>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm break-all">{folder}</TooltipContent>
                </Tooltip>
              ) : (
                <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                  {t('projectsList.createDialogFolderPlaceholder')}
                </p>
              )}
              <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={handleChooseFolder}>
                {t('projectsList.createDialogFolderButton')}
              </Button>
            </div>
            <p id="create-project-folder-hint" className={cn('text-xs', showFolderError ? 'text-destructive' : 'text-muted-foreground')}>
              {showFolderError ? t('projectsList.createDialogFolderRequired') : t('projectsList.createDialogFolderHint')}
            </p>
          </div>

          <div className="min-w-0 space-y-1.5">
            <label className="text-sm font-medium" htmlFor="create-project-name">
              {t('projectInfo.title')}
            </label>
            <Input
              id="create-project-name"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('projectsList.createDialogNamePlaceholder')}
              aria-invalid={attempted && blocker === 'name' || undefined}
              aria-describedby={attempted && blocker === 'name' ? 'create-project-name-error' : undefined}
              onCompositionStart={() => {
                isComposingRef.current = true
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false
              }}
              onBlur={() => {
                isComposingRef.current = false
              }}
              onKeyDown={(e) => {
                if (shouldSubmitProjectNameOnKeyDown(e.nativeEvent, blocker === null, isComposingRef.current)) {
                  e.preventDefault()
                  handleSubmit()
                }
              }}
            />
            {attempted && blocker === 'name' && (
              <p id="create-project-name-error" className="text-xs text-destructive">{t('projectsList.createDialogNameRequired')}</p>
            )}
          </div>

          {groupOptions.length > 0 && (
            <div className="min-w-0 space-y-1.5">
              <label className="text-sm font-medium" htmlFor="create-project-group">
                {t('projectTree.groupFieldLabel')}
              </label>
              <select
                id="create-project-group"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none transition-colors focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="">{t('projectTree.ungroupedOption')}</option>
                {groupOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.pathLabel}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSubmit}>
            {t('projectsList.createButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
      {!pickFolder && (
        <ServerDirectoryBrowser
          open={showServerBrowser}
          mode={serverBrowserMode}
          onSelect={confirmServerBrowser}
          onCancel={cancelServerBrowser}
          initialPath={folder || undefined}
        />
      )}
    </Dialog>
  )
}
