import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfficeTurnTiming } from './office-stage-timing'

test('reports model, Office tool and delivery stages without logging paths, inputs or results', () => {
  const root = mkdtempSync(join(tmpdir(), 'office-stage-'))
  try {
    let now = 0
    const timing = new OfficeTurnTiming(false, root, root, () => now)
    const result = (id: string) => timing.observe({ type: 'tool_result', toolUseId: id, result: 'private output', isError: false })

    timing.observe({ type: 'model_call_start' })
    now = 100
    timing.observe({ type: 'tool_start', toolName: 'mcp__session__load_workspace_dependencies', toolUseId: 'deps',
      input: {} })
    now = 140
    result('deps')
    timing.observe({ type: 'tool_start', toolName: 'mcp__session__document_convert', toolUseId: 'convert',
      input: { path: 'private.docx', output_path: 'private spreadsheet.xlsx' } })
    writeFileSync(join(root, 'private spreadsheet.xlsx'), 'private document')
    now = 230
    result('convert')
    timing.observe({ type: 'tool_start', toolName: 'mcp__session__document_recalculate', toolUseId: 'recalc',
      input: { path: 'private spreadsheet.xlsx' } })
    now = 300
    result('recalc')
    timing.observe({ type: 'tool_start', toolName: 'document_render', toolUseId: 'render',
      input: { path: 'private spreadsheet.xlsx' } })
    now = 410
    result('render')
    now = 430
    timing.deliveryGate(410, true)
    const summary = timing.finish()
    expect(summary).toEqual({
      durationMs: 430,
      incompleteToolCount: 0,
      stages: [
        { phase: 'model_wait', type: 'model', durationMs: 100, fileChanged: false },
        { phase: 'tool', type: 'load_workspace_dependencies', durationMs: 40, fileChanged: null },
        { phase: 'tool', type: 'document_convert', durationMs: 90, fileChanged: true },
        { phase: 'recompute', type: 'document_recalculate', durationMs: 70, fileChanged: false },
        { phase: 'readback_render', type: 'document_render', durationMs: 110, fileChanged: false },
        { phase: 'delivery_gate', type: 'office_delivery_guard', durationMs: 20, fileChanged: true },
      ],
    })
    expect(JSON.stringify(summary)).not.toContain('private')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('omits non-Office turns when no Office session tool runs', () => {
  const now = 0
  const timing = new OfficeTurnTiming(false, '/', '/', () => now)
  timing.observe({ type: 'tool_start', toolName: 'Bash', toolUseId: 'echo', input: { command: 'echo "hello"' } })
  timing.observe({ type: 'tool_result', toolUseId: 'echo', result: '', isError: false })
  timing.deliveryGate(0, false)
  expect(timing.finish()).toBeUndefined()
})
