import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { AgentEvent } from '@craft-agent/shared/agent'

type Phase = 'model_wait' | 'tool' | 'validation' | 'readback_render' | 'recompute' | 'delivery_gate'
type FileChanged = boolean | null

interface OfficeStage {
  phase: Phase
  type: string
  durationMs: number
  fileChanged: FileChanged
  commandTypes?: string[]
}

type ClassifiedTool = Pick<OfficeStage, 'phase' | 'type' | 'commandTypes'> & { file?: unknown }

const tools = new Map<string, Phase>([
  ['load_workspace_dependencies', 'tool'],
  ['document_render', 'readback_render'],
  ['document_convert', 'tool'],
  ['document_recalculate', 'recompute'],
])

export function isTimedOfficeFile(path: string): boolean {
  return /\.(?:docx|docm|xlsx|xlsm|pptx|pptm|pdf)$/i.test(path)
}

function fingerprint(path: string): string | null | undefined {
  try {
    const file = lstatSync(path, { bigint: true })
    return file.isFile() ? `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}` : undefined
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

function fileObserver(root: string, raw: unknown): () => FileChanged {
  if (typeof raw !== 'string' || !isTimedOfficeFile(raw) || raw.length > 4096) return () => null
  const path = resolve(root, raw)
  const rel = relative(root, path)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return () => null
  const before = fingerprint(path)
  return () => {
    const after = fingerprint(path)
    return before === undefined || after === undefined ? null : before !== after
  }
}

function classify(event: Extract<AgentEvent, { type: 'tool_start' }>): ClassifiedTool | undefined {
  const tool = event.toolName.replace(/^(?:mcp__session__|session__)/, '')
  const phase = tools.get(tool)
  if (!phase) return undefined
  return {
    phase,
    type: tool,
    file: tool === 'document_convert' ? event.input.output_path ?? event.input.path : event.input.path,
  }
}

export class OfficeTurnTiming {
  private modelStart: number | undefined
  private stages: OfficeStage[] = []
  private tools = new Map<string, () => void>()
  private readonly startedAt: number

  constructor(
    private office: boolean,
    private readonly shellRoot: string,
    private readonly toolRoot: string,
    private readonly now = () => performance.now(),
  ) {
    this.startedAt = now()
  }

  start(phase: Phase, type: string, fileChanged: () => FileChanged, commandTypes?: string[]): () => void {
    this.office = true
    const start = this.now()
    return () => this.record(phase, type, start, fileChanged(), commandTypes)
  }

  private record(phase: Phase, type: string, start: number, fileChanged: FileChanged, commandTypes?: string[]): void {
    this.stages.push({ phase, type, durationMs: Math.round(this.now() - start), fileChanged,
      ...(commandTypes?.length ? { commandTypes } : {}) })
  }

  private closeModel(): void {
    if (this.modelStart === undefined) return
    this.record('model_wait', 'model', this.modelStart, false)
    this.modelStart = undefined
  }

  async excludeFromModelWait<T>(run: () => Promise<T>): Promise<T> {
    if (this.modelStart === undefined) return run()
    const start = this.now()
    try {
      return await run()
    } finally {
      if (this.modelStart !== undefined) this.modelStart += this.now() - start
    }
  }

  deliveryGate(start: number, fileChanged: FileChanged): void {
    if (fileChanged) this.office = true
    if (this.office) this.record('delivery_gate', 'office_delivery_guard', start, fileChanged)
  }

  observe(event: AgentEvent): void {
    switch (event.type) {
      case 'model_call_start':
        this.closeModel()
        this.modelStart = this.now()
        break
      case 'usage_update':
      case 'complete':
        this.closeModel()
        break
      case 'tool_start': {
        this.closeModel()
        const tool = classify(event)
        if (tool && !this.tools.has(event.toolUseId)) {
          const root = tool.type === 'document_render' ? this.shellRoot : this.toolRoot
          this.tools.set(event.toolUseId, this.start(tool.phase, tool.type, fileObserver(root, tool.file), tool.commandTypes))
        }
        break
      }
      case 'tool_result': {
        const finish = this.tools.get(event.toolUseId)
        this.tools.delete(event.toolUseId)
        finish?.()
        break
      }
    }
  }

  finish() {
    this.closeModel()
    if (!this.office) return undefined
    return {
      durationMs: Math.round(this.now() - this.startedAt),
      incompleteToolCount: this.tools.size,
      stages: this.stages,
    }
  }
}
