import * as React from 'react'
import { motion, AnimatePresence } from 'motion/react'
import { MousePointerClick } from 'lucide-react'
import { useAtomValue } from 'jotai'
import { useTranslation, Trans } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@craft-agent/ui'
import { cn } from '@/lib/utils'
import { Kbd } from '@/components/ui/kbd'
import { browserInstancesAtom, filterInstancesForWorkspace } from '@/atoms/browser-pane'
import { useAppShellContext } from '@/context/AppShellContext'
import { toolbarAccentSurface, toolbarControlLayout, toolbarControlStyle } from './toolbar-styles'

export function ToolbarStatusSlot({ showEscapeOverlay }: { showEscapeOverlay: boolean }) {
  return (
    <AnimatePresence>
      {showEscapeOverlay && (
        <motion.div
          key="escape"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className={cn(
            "absolute inset-0 z-10",
            "rounded-b-[12px]",
            "shadow-tinted",
            "flex items-center justify-center",
            "pointer-events-auto",
          )}
          style={{
            '--shadow-color': 'var(--info-rgb)',
            backgroundColor: 'color-mix(in srgb, var(--info) 10%, var(--background))',
            color: 'color-mix(in oklab, var(--info) 30%, var(--foreground))',
          } as React.CSSProperties}
        >
          <span className="text-sm font-medium flex items-center gap-1.5">
            <Trans
              i18nKey="toolbar.escapeToInterrupt"
              components={{ kbd: <Kbd className="text-inherit bg-current/10" /> }}
            />
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function BrowserStatusBadge({ sessionId }: { sessionId?: string }) {
  // Filter to the active workspace so a session here doesn't surface a
  // browser-status banner for an agent running in a different workspace.
  // Accept both the local workspace id (manual tabs) and the remote-mirror
  // workspace id (tabs stamped by the remote agent over the WS bridge).
  const { activeWorkspaceId, workspaces } = useAppShellContext()
  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId)
  const remoteWorkspaceId = activeWorkspace?.remoteServer?.remoteWorkspaceId ?? null
  const allInstances = useAtomValue(browserInstancesAtom)
  const browserInstances = React.useMemo(
    () => filterInstancesForWorkspace(allInstances, activeWorkspaceId, remoteWorkspaceId),
    [allInstances, activeWorkspaceId, remoteWorkspaceId],
  )

  // Find the visible browser instance bound to this session with active agent control.
  // Hidden instances are intentionally excluded so the status slot mirrors actual visibility.
  const browserInstance = React.useMemo(() => {
    if (!sessionId) return null

    const visibleCandidates = browserInstances.filter(
      i => i.boundSessionId === sessionId && i.agentControlActive && i.isVisible
    )
    if (visibleCandidates.length === 0) return null

    return visibleCandidates.at(-1) ?? null
  }, [browserInstances, sessionId])

  const { t } = useTranslation()
  if (!browserInstance) return null

  const label = t('toolbar.browserActive')
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn(
            toolbarControlLayout(true, 'files'),
            toolbarAccentSurface,
            'shadow-tinted transition-colors hover:bg-accent/10',
            'cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-ring',
          )}
          style={{ ...toolbarControlStyle(true), '--shadow-color': 'var(--accent-rgb)' } as React.CSSProperties}
          onClick={() => window.electronAPI?.browserPane?.focus?.(browserInstance.id)}
        >
          <MousePointerClick aria-hidden="true" className="size-3.5 shrink-0" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  )
}
