import { expect, test } from 'bun:test'
import { expandSessionPath, makeSessionPathPortable } from '../jsonl'

test('Windows delivery paths round-trip alongside portable links without mixed separators', () => {
  const root = 'C:\\会议\\$&资料'
  const message = {
    artifactVersions: [{ path: root + '\\outputs\\纪要.docx' }],
    content: '[纪要](C:/会议/$&资料/outputs/纪要.docx)',
  }
  const portable = makeSessionPathPortable(JSON.stringify(message), root)
  expect(portable).not.toContain('会议')
  expect(JSON.parse(expandSessionPath(portable, root))).toEqual(message)
})
