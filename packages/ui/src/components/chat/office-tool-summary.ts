/**
 * Concise text-only summaries & payload sanitization for Office document tools
 * (`document_render`, `document_convert`, `document_recalculate`, `load_workspace_dependencies`),
 * aligned with DeepSeek Harness `ui-tool/office-row.tsx`.
 *
 * Visual inspection PNG images produced by `document_render` go to the model
 * context only and must never spam the chat UI or tool detail overlay.
 */

const OFFICE_DOCUMENT_TOOL_NAMES = new Set([
  'document_render',
  'document_convert',
  'document_recalculate',
  'load_workspace_dependencies',
])

const LEGACY_PPT_G4_COMPLETE = /\n?[ \t]*<ppt_g4>[\s\S]*?<\/ppt_g4>[ \t]*\n?/gi
const LEGACY_PPT_G4_UNCLOSED = /\n?[ \t]*<ppt_g4>[\s\S]*$/i

/** Normalize MCP / session prefixes to compare against canonical tool names. */
export function normalizeOfficeToolName(toolName: string | undefined): string {
  if (!toolName) return ''
  return toolName
    .replace(/^(?:mcp__session__|session__|mcp__workspace__)/, '')
    .toLowerCase()
}

export function isOfficeDocumentTool(toolName: string | undefined): boolean {
  return OFFICE_DOCUMENT_TOOL_NAMES.has(normalizeOfficeToolName(toolName))
}

function basenameOf(filePath: unknown): string | null {
  if (typeof filePath !== 'string') return null
  const trimmed = filePath.trim()
  if (!trimmed) return null
  const parts = trimmed.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] ?? trimmed
}

function parseJsonObject(content: string | undefined): Record<string, unknown> | null {
  if (!content) return null
  const trimmed = content.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function formatMissingFontsPart(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const fonts = [...new Set(
    value
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim())
      .filter(Boolean),
  )]
  if (fonts.length === 0) return null
  if (fonts.length <= 2) return `missing fonts: ${fonts.join(', ')}`
  return `missing fonts: ${fonts.slice(0, 2).join(', ')} (+${fonts.length - 2})`
}

/**
 * Format a single-line concise text summary for Office document tools:
 * path, page count, DPI, backend, missingFonts (no PNG images).
 */
export function formatOfficeToolSummary(
  toolName: string | undefined,
  content: string | undefined,
  toolInput?: Record<string, unknown>,
): string | null {
  const name = normalizeOfficeToolName(toolName)
  if (!OFFICE_DOCUMENT_TOOL_NAMES.has(name)) return null

  const parsed = parseJsonObject(content)
  const parts: string[] = []

  if (name === 'document_render') {
    const file = basenameOf(parsed?.path ?? parsed?.filePath ?? toolInput?.path ?? toolInput?.filePath)
    if (file) parts.push(file)

    const renderedCount = typeof parsed?.renderedPages === 'number'
      ? parsed.renderedPages
      : typeof parsed?.pageCount === 'number'
        ? parsed.pageCount
        : Array.isArray(parsed?.images)
          ? parsed.images.length
          : Array.isArray(parsed?.pages)
            ? parsed.pages.length
            : null
    const totalPages = typeof parsed?.totalPages === 'number' ? parsed.totalPages : null
    if (renderedCount !== null && renderedCount > 0) {
      if (totalPages !== null && totalPages > renderedCount) {
        parts.push(`${renderedCount}/${totalPages} pages`)
      } else {
        parts.push(`${renderedCount} ${renderedCount === 1 ? 'page' : 'pages'}`)
      }
    }

    const dpi = typeof parsed?.dpi === 'number'
      ? parsed.dpi
      : typeof toolInput?.dpi === 'number'
        ? toolInput.dpi
        : null
    if (dpi !== null) parts.push(`${dpi} dpi`)

    const backend = typeof parsed?.backend === 'string'
      ? parsed.backend
      : typeof parsed?.renderer === 'string'
        ? parsed.renderer
        : null
    if (backend) parts.push(backend)

    const missing = formatMissingFontsPart(parsed?.missingFonts)
    if (missing) parts.push(missing)
  } else if (name === 'document_convert') {
    const inputFile = basenameOf(parsed?.inputPath ?? parsed?.sourcePath ?? parsed?.path ?? toolInput?.inputPath ?? toolInput?.path)
    const outputFile = basenameOf(parsed?.outputPath ?? toolInput?.outputPath)
    if (inputFile && outputFile && inputFile !== outputFile) {
      parts.push(`${inputFile} → ${outputFile}`)
    } else if (outputFile || inputFile) {
      parts.push((outputFile || inputFile)!)
    }

    const pageCount = typeof parsed?.pageCount === 'number' ? parsed.pageCount : null
    if (pageCount !== null && pageCount > 0) {
      parts.push(`${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`)
    }

    const backend = typeof parsed?.backend === 'string' ? parsed.backend : null
    if (backend) parts.push(backend)

    const missing = formatMissingFontsPart(parsed?.missingFonts)
    if (missing) parts.push(missing)
  } else if (name === 'document_recalculate') {
    const file = basenameOf(parsed?.path ?? parsed?.outputPath ?? toolInput?.path)
    if (file) parts.push(file)

    const backend = typeof parsed?.backend === 'string' ? parsed.backend : null
    if (backend) parts.push(backend)

    if (Array.isArray(parsed?.formulaErrors)) {
      const errorCount = parsed.formulaErrors.length
      parts.push(errorCount === 0 ? '0 formula errors' : `${errorCount} formula ${errorCount === 1 ? 'error' : 'errors'}`)
    } else if (Array.isArray(parsed?.errors)) {
      const errorCount = parsed.errors.length
      parts.push(errorCount === 0 ? '0 formula errors' : `${errorCount} formula ${errorCount === 1 ? 'error' : 'errors'}`)
    }

    const missing = formatMissingFontsPart(parsed?.missingFonts)
    if (missing) parts.push(missing)
  } else if (name === 'load_workspace_dependencies') {
    const group = typeof parsed?.group === 'string'
      ? parsed.group
      : typeof toolInput?.group === 'string'
        ? toolInput.group
        : null
    if (group) parts.push(group)

    const activated = Array.isArray(parsed?.activatedTools)
      ? parsed.activatedTools.length
      : Array.isArray(parsed?.tools)
        ? parsed.tools.length
        : null
    if (activated !== null) {
      parts.push(`${activated} ${activated === 1 ? 'tool' : 'tools'}`)
    } else if (typeof parsed?.status === 'string' && parsed.status.trim()) {
      parts.push(parsed.status.trim())
    }
  }

  return parts.length > 0 ? parts.join(' · ') : null
}

function redactImagePayloads(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (value.startsWith('data:image/') && value.length > 128) {
      return '[image omitted — sent to model only]'
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map(redactImagePayloads)
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(record)) {
      if (
        (key === 'data' || key === 'base64' || key === 'pngBase64' || key === 'imageBase64')
        && typeof entry === 'string'
        && entry.length > 128
      ) {
        out[key] = `[omitted ${entry.length} chars]`
      } else {
        out[key] = redactImagePayloads(entry)
      }
    }
    return out
  }
  return value
}

/**
 * Strip inline base64 PNG payloads from Office tool output JSON so opening
 * the tool details overlay shows clean metadata instead of megabytes of base64.
 */
export function sanitizeOfficeToolOutput(
  toolName: string | undefined,
  rawContent: string,
): string {
  if (!isOfficeDocumentTool(toolName) || !rawContent) return rawContent
  const parsed = parseJsonObject(rawContent)
  if (!parsed) return rawContent
  try {
    return JSON.stringify(redactImagePayloads(parsed), null, 2)
  } catch {
    return rawContent
  }
}

/**
 * Strip persisted legacy `<ppt_g4>...</ppt_g4>` visual-gate blocks from
 * historical assistant messages so old PPT conversations render cleanly.
 */
export function stripLegacyPptG4Blocks(text: string): string {
  if (!text || !text.toLowerCase().includes('<ppt_g4>')) return text
  return text
    .replace(LEGACY_PPT_G4_COMPLETE, '\n')
    .replace(LEGACY_PPT_G4_UNCLOSED, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
