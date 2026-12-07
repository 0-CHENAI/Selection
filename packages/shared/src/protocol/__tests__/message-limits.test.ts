import { describe, expect, it } from 'bun:test'
import { IMAGE_LIMITS } from '../../utils/files.ts'
import {
  BUN_WS_MAX_MESSAGE_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_SENT_IMAGE_BYTES,
  NODE_WS_MAX_MESSAGE_BYTES,
  checkAttachmentSizes,
  formatAttachmentBytes,
  formatAttachmentLimit,
  maxAttachmentBytes,
  runtimeMaxMessageBytes,
  utf8ByteLength,
} from '../message-limits.ts'

const pdf = (name: string, size: number) => ({ name, size, type: 'pdf' })
const ppt = (name: string, size: number) => ({ name, size, type: 'office' })
const image = (name: string, size: number) => ({ name, size, type: 'image' })

describe('checkAttachmentSizes', () => {
  it('allows a 95,940 KB PPT and files up to 200 MB on the desktop server', () => {
    const deck = ppt('deck.pptx', 95_940 * 1024)
    expect(checkAttachmentSizes([deck], NODE_WS_MAX_MESSAGE_BYTES)).toBeNull()
    expect(checkAttachmentSizes([ppt('exact-200mb.pptx', MAX_ATTACHMENT_BYTES)], NODE_WS_MAX_MESSAGE_BYTES)).toBeNull()
    expect(maxAttachmentBytes(NODE_WS_MAX_MESSAGE_BYTES)).toBe(MAX_ATTACHMENT_BYTES)
  })

  it('refuses multiple files whose combined size exceeds 200 MB on the desktop server', () => {
    const decks = [ppt('part1.pptx', 120 * 1024 * 1024), ppt('part2.pptx', 110 * 1024 * 1024)]
    expect(checkAttachmentSizes(decks, NODE_WS_MAX_MESSAGE_BYTES)).toEqual({
      kind: 'total',
      size: 230 * 1024 * 1024,
      limit: MAX_ATTACHMENT_BYTES,
    })
    // One at a time they fit
    for (const deck of decks) expect(checkAttachmentSizes([deck], NODE_WS_MAX_MESSAGE_BYTES)).toBeNull()
  })

  it('names a single file that exceeds the 200 MB limit (or Bun limit)', () => {
    expect(checkAttachmentSizes([pdf('a.pdf', 1_000), ppt('huge.pptx', MAX_ATTACHMENT_BYTES + 1)], NODE_WS_MAX_MESSAGE_BYTES))
      .toMatchObject({ kind: 'file', name: 'huge.pptx', limit: MAX_ATTACHMENT_BYTES })
    // The Bun server (headless, WebUI) takes far less: a 15 MB file already fails there
    expect(checkAttachmentSizes([pdf('scan.pdf', 15_000_000)], BUN_WS_MAX_MESSAGE_BYTES)).toMatchObject({ kind: 'file' })
  })

  it('counts images at their resized size, since big ones are resized before sending', () => {
    const photos = [image('a.jpg', 8_000_000), image('b.jpg', 8_000_000)]
    expect(checkAttachmentSizes(photos, BUN_WS_MAX_MESSAGE_BYTES)).toBeNull()
    expect(checkAttachmentSizes([...photos, image('c.jpg', 8_000_000)], BUN_WS_MAX_MESSAGE_BYTES)).toMatchObject({ kind: 'total' })
    expect(MAX_SENT_IMAGE_BYTES).toBe(IMAGE_LIMITS.MAX_SIZE)
  })

  it('leaves room for base64 and the rest of the message', () => {
    const limit = maxAttachmentBytes(NODE_WS_MAX_MESSAGE_BYTES)
    expect(Math.ceil(limit / 3) * 4).toBeLessThan(NODE_WS_MAX_MESSAGE_BYTES * 0.95)
  })
})

describe('message limits', () => {
  it('uses the limit of the runtime it runs in', () => {
    expect(runtimeMaxMessageBytes()).toBe(typeof Bun !== 'undefined' ? BUN_WS_MAX_MESSAGE_BYTES : NODE_WS_MAX_MESSAGE_BYTES)
  })

  it('formats sizes like Finder does and labels the 200 MB desktop cap as 200MB', () => {
    expect(formatAttachmentBytes(59_740_351)).toBe('59.7 MB')
    expect(formatAttachmentBytes(85_557)).toBe('86 KB')
    expect(formatAttachmentBytes(512)).toBe('512 B')
    expect(formatAttachmentLimit(MAX_ATTACHMENT_BYTES)).toBe('200MB')
    expect(formatAttachmentLimit(maxAttachmentBytes(BUN_WS_MAX_MESSAGE_BYTES))).toBe('11.7 MB')
  })

  it('counts UTF-8 bytes the same way a socket frame does', () => {
    expect(utf8ByteLength('plain')).toBe(Buffer.byteLength('plain'))
    expect(utf8ByteLength('附件')).toBe(Buffer.byteLength('附件'))
    expect(utf8ByteLength('😀')).toBe(Buffer.byteLength('😀'))
  })
})
