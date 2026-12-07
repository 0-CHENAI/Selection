import { describe, expect, it } from 'bun:test'
import { MAX_ATTACHMENT_BYTES } from '@craft-agent/shared/protocol'
import zhHans from '../../../../../packages/shared/src/i18n/locales/zh-Hans.json'
import { confirmationController } from './confirmation'
import { formatAttachmentSizeProblem, showAttachmentSizeAlert } from './attachment-size'

function makeZhTranslate() {
  const dict = zhHans as Record<string, string>
  return (key: string, defaultValue: string, options?: Record<string, unknown>) => {
    let text = dict[key] ?? defaultValue
    if (options) {
      for (const [k, v] of Object.entries(options)) {
        text = text.replaceAll(`{{${k}}}`, String(v))
      }
    }
    return text
  }
}

describe('attachment size alert', () => {
  it('formats oversized single attachment as 附件应<200MB in zh-Hans', () => {
    const t = makeZhTranslate()
    const text = formatAttachmentSizeProblem({
      kind: 'file',
      name: 'huge.pptx',
      size: 220 * 1024 * 1024,
      limit: MAX_ATTACHMENT_BYTES,
    }, t)
    expect(text).toBe('附件应<200MB')
  })

  it('opens a single-button alert dialog via confirmationController with 附件应<200MB', () => {
    const t = makeZhTranslate()
    const unsub = confirmationController.subscribe(() => {})
    try {
      showAttachmentSizeAlert({
        kind: 'file',
        name: 'huge.pptx',
        size: 220 * 1024 * 1024,
        limit: MAX_ATTACHMENT_BYTES,
      }, t)

      const snapshot = confirmationController.getSnapshot()
      expect(snapshot).not.toBeNull()
      expect(snapshot?.message).toBe('附件应<200MB')
      expect(snapshot?.title).toBe('附件过大')
      expect(snapshot?.hideCancel).toBe(true)
      expect(snapshot?.warning).toBe(true)
      expect(snapshot?.destructive).toBe(false)
      expect(snapshot?.confirmLabel).toBe('确定')
      expect(snapshot?.detail).toContain('huge.pptx')
    } finally {
      confirmationController.settle(true)
      unsub()
    }
  })
})
