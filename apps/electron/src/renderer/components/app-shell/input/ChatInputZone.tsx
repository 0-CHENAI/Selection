import * as React from 'react'
import { cn } from '@/lib/utils'
import { CHAT_CLASSES } from '@/config/layout'
import { flattenLabels, type LabelConfig } from '@craft-agent/shared/labels'
import type { PermissionMode } from '@craft-agent/shared/agent/modes'
import type { SessionStatus } from '@/config/session-status-config'
import type { BackgroundTask } from '../ActiveTasksBar'
import type { Message } from '../../../../shared/types'
import { BrowserStatusBadge } from './ToolbarStatusSlot'
import { ActiveOptionBadges } from '../ActiveOptionBadges'
import { InputContainer } from './InputContainer'
import { InputErrorBoundary } from './InputErrorBoundary'
import { QueuedMessagePanel } from './QueuedMessagePanel'

interface ChatInputZoneProps {
  messagingWorkspaceId?: string
  compactMode?: boolean
  showOptionBadges?: boolean
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  tasks?: BackgroundTask[]
  sessionId?: string
  sessionFolderPath?: string
  onKillTask?: (taskId: string) => void
  onOpenSession?: (sessionId: string) => void
  onInsertMessage?: (text: string) => void
  sessionLabels?: string[]
  labels?: LabelConfig[]
  onLabelsChange?: (labels: string[]) => void
  sessionStatuses?: SessionStatus[]
  currentSessionStatus?: string
  onSessionStatusChange?: (stateId: string) => void
  swarmEnabled?: boolean
  onSwarmEnabledChange?: (enabled: boolean) => void | Promise<void>
  swarmToggleDisabled?: boolean
  swarmRunning?: boolean
  className?: string
  queuedMessages?: Message[]
  /** Sits in the composer column, directly above the input card. */
  beforeInput?: React.ReactNode
  /** Task capsule centered in the permission / session-files row. */
  toolbarCenter?: (slot: { shellMaxWidth: number }) => React.ReactNode
  inputProps: React.ComponentProps<typeof InputContainer>
}

export function ChatInputZone({
  messagingWorkspaceId,
  compactMode = false,
  showOptionBadges,
  permissionMode = 'ask',
  onPermissionModeChange,
  tasks = [],
  sessionId,
  sessionFolderPath,
  onKillTask,
  onOpenSession,
  onInsertMessage,
  sessionLabels = [],
  labels = [],
  onLabelsChange,
  sessionStatuses = [],
  currentSessionStatus = 'todo',
  onSessionStatusChange,
  swarmEnabled = false,
  onSwarmEnabledChange,
  swarmToggleDisabled = false,
  swarmRunning = false,
  className,
  queuedMessages = [],
  beforeInput,
  toolbarCenter,
  inputProps,
}: ChatInputZoneProps) {
  const [autoOpenLabelId, setAutoOpenLabelId] = React.useState<string | null>(null)
  const shouldShowOptionBadges = showOptionBadges ?? !compactMode
  const inputResetKey = `${sessionId ?? 'draft'}::${inputProps.structuredInput?.type ?? 'freeform'}`

  const handleClearDraft = React.useCallback(() => {
    inputProps.onInputChange?.('')
    inputProps.onAttachmentsChange?.([])
  }, [inputProps])

  const handleLabelAdd = React.useCallback((labelId: string) => {
    const current = sessionLabels || []
    if (current.includes(labelId)) return

    onLabelsChange?.([...current, labelId])

    const config = flattenLabels(labels || []).find(label => label.id === labelId)
    if (config?.valueType) {
      setAutoOpenLabelId(labelId)
    }
  }, [labels, onLabelsChange, sessionLabels])

  return (
    <div className={cn(
      CHAT_CLASSES.composerColumn,
      'mt-1',
      compactMode ? 'px-2 pb-3' : 'px-3 @xs/panel:px-4 pb-4',
      className,
    )}>
      {!shouldShowOptionBadges && sessionId && (
        <div className="mb-1 flex justify-end empty:hidden">
          <BrowserStatusBadge sessionId={sessionId} />
        </div>
      )}
      {shouldShowOptionBadges && (
        <ActiveOptionBadges
          messagingWorkspaceId={messagingWorkspaceId}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          tasks={tasks}
          sessionId={sessionId}
          sessionFolderPath={sessionFolderPath}
          onKillTask={onKillTask}
          onOpenSession={onOpenSession}
          onInsertMessage={onInsertMessage ?? inputProps.onInputChange}
          sessionLabels={sessionLabels}
          labels={labels}
          onLabelsChange={onLabelsChange}
          onRemoveLabel={(labelId) => {
            const next = (sessionLabels || []).filter(entry => entry !== labelId && !entry.startsWith(`${labelId}::`))
            onLabelsChange?.(next)
          }}
          autoOpenLabelId={autoOpenLabelId}
          onAutoOpenConsumed={() => setAutoOpenLabelId(null)}
          sessionStatuses={sessionStatuses}
          currentSessionStatus={currentSessionStatus}
          onSessionStatusChange={onSessionStatusChange}
          swarmEnabled={swarmEnabled}
          onSwarmEnabledChange={onSwarmEnabledChange}
          swarmToggleDisabled={swarmToggleDisabled}
          swarmRunning={swarmRunning}
          center={toolbarCenter}
        />
      )}

      {sessionId && (
        <QueuedMessagePanel
          sessionId={sessionId}
          messages={queuedMessages}
          compactMode={compactMode}
        />
      )}

      {beforeInput}

      <InputErrorBoundary
        sessionId={sessionId}
        resetKey={inputResetKey}
        onClearDraft={handleClearDraft}
      >
        <InputContainer
          {...inputProps}
          compactMode={compactMode}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          labels={labels}
          sessionLabels={sessionLabels}
          onLabelAdd={handleLabelAdd}
          sessionFolderPath={sessionFolderPath}
          sessionId={sessionId}
          currentSessionStatus={currentSessionStatus}
        />
      </InputErrorBoundary>
    </div>
  )
}
