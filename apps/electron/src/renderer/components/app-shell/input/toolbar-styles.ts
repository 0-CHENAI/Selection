import type { CSSProperties } from 'react'
import { TOOLBAR_CONTROL_HEIGHT } from '@craft-agent/ui/chat'
import { cn } from '@/lib/utils'

const toolbarControlBase = 'flex shrink-0 items-center rounded-[8px] text-xs font-medium'
export const toolbarAccentSurface = 'bg-accent/5 text-accent'
export const toolbarNeutralSurface = 'bg-[color-mix(in_srgb,var(--background)_97%,var(--foreground)_3%)] text-foreground/80 shadow-minimal'
export const toolbarNeutralInteraction = 'transition-colors hover:bg-foreground/5 data-[state=open]:bg-foreground/5'

export function toolbarControlLayout(iconsOnly: boolean, side: 'permission' | 'files') {
  return cn(
    toolbarControlBase,
    iconsOnly
      ? 'justify-center px-0'
      : side === 'permission'
        ? 'gap-1.5 pl-2.5 pr-2'
        : 'gap-1.5 pl-[12px] pr-[14px]',
  )
}

export function toolbarControlStyle(iconsOnly: boolean): CSSProperties {
  return iconsOnly
    ? { height: TOOLBAR_CONTROL_HEIGHT, width: TOOLBAR_CONTROL_HEIGHT }
    : { height: TOOLBAR_CONTROL_HEIGHT }
}
