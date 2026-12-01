/** @deprecated // WAVE2-DELETE — compat stub for packages/server-core/src/services/ppt-live.test.ts */
export interface LegacyDeckElement {
  id: string
  type: string
  bounds: { x: number; y: number; w: number; h: number }
  text?: string
  [key: string]: unknown
}

export interface LegacyDeckPage {
  id: string
  layout: string
  name: string
  background: string
  elements: LegacyDeckElement[]
  notes: string
}

export interface LegacyDeck {
  title: string
  theme: Record<string, unknown>
  pages: LegacyDeckPage[]
}

export const fixtureTheme: Record<string, unknown> = {}

export function text(
  id: string,
  value: string,
  x: number,
  y: number,
  w: number,
  h: number,
  _size: number,
  _opts?: Record<string, unknown>,
): LegacyDeckElement {
  return { id, type: 'text', bounds: { x, y, w, h }, text: value }
}

export function makeDeck(title: string, theme: Record<string, unknown>, pages: LegacyDeckPage[]): LegacyDeck {
  return { title, theme, pages }
}

export function makePage(
  id: string,
  layout: string,
  name: string,
  background: string,
  elements: LegacyDeckElement[],
  notes: string,
): LegacyDeckPage {
  return { id, layout, name, background, elements, notes }
}
