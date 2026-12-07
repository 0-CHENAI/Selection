import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadSession } from '../storage'
import { readSessionHeader } from '../jsonl'
import { loadAllSkills, invalidateSkillsCache } from '../../skills/storage'

const REPO_ROOT = resolve(import.meta.dir, '../../../../..')
const BUNDLED_SKILLS_DIR = join(REPO_ROOT, 'apps', 'electron', 'resources', 'skills')

describe('Legacy Office/PPT session read-only compatibility & 23 clean bundled skills', () => {
  test('deserializes legacy JSONL with session.ppt, session.office, turnContext.ppt/office, officeInjection, and <ppt_g4> with zero errors', () => {
    const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'legacy-office-jsonl-')))
    try {
      const sessionId = '20260401-legacy-office-01'
      const sessionDir = join(workspaceRoot, 'sessions', sessionId)
      mkdirSync(sessionDir, { recursive: true })

      const header = {
        id: sessionId,
        workspaceRootPath: workspaceRoot,
        createdAt: 1743465600000,
        lastUsedAt: 1743465660000,
        messageCount: 3,
        preview: '请生成季度汇报',
        workMode: 'NORM',
        ppt: {
          templateId: 'corp-blue',
          mode: 'generate',
        },
        office: {
          mode: 'word' as const,
          templateId: 'meeting-minutes',
          revision: '20260301.1',
          injectionFingerprint: 'word:meeting-minutes@20260301.1',
        },
      }
      const messages = [
        {
          id: 'm-inj',
          type: 'user',
          content: '[legacy hidden office injection]',
          hidden: true,
          officeInjection: {
            source: 'selection-office-composer',
            fingerprint: 'word:meeting-minutes@20260301.1',
            status: 'active',
          },
          timestamp: 1743465601000,
        },
        {
          id: 'm-user',
          type: 'user',
          content: '请生成季度汇报',
          turnContext: {
            workMode: 'NORM',
            ppt: { templateId: 'corp-blue', mode: 'generate' },
            office: { mode: 'word', templateId: 'meeting-minutes' },
          },
          timestamp: 1743465602000,
        },
        {
          id: 'm-asst',
          type: 'assistant',
          content: '已完成导出 [report.pptx](report.pptx)。\n\n<ppt_g4>{"verdict":"pass","coveredPages":[1,2]}</ppt_g4>',
          timestamp: 1743465605000,
        },
      ]

      const jsonlPath = join(sessionDir, 'session.jsonl')
      writeFileSync(
        jsonlPath,
        [JSON.stringify(header), ...messages.map(m => JSON.stringify(m))].join('\n') + '\n',
        'utf8',
      )

      const loadedHeader = readSessionHeader(jsonlPath)
      expect(loadedHeader).not.toBeNull()
      expect(loadedHeader?.ppt).toEqual(header.ppt)
      expect(loadedHeader?.office).toEqual(header.office)

      const loaded = loadSession(workspaceRoot, sessionId)
      expect(loaded).not.toBeNull()
      expect(loaded?.ppt).toEqual(header.ppt)
      expect(loaded?.office).toEqual(header.office)
      expect(loaded?.messages).toHaveLength(3)
      expect(loaded?.messages[0]?.hidden).toBe(true)
      expect(loaded?.messages[0]?.officeInjection?.source).toBe('selection-office-composer')
      expect(loaded?.messages[1]?.turnContext?.ppt).toEqual({ templateId: 'corp-blue', mode: 'generate' })
      expect(loaded?.messages[1]?.turnContext?.office).toEqual({ mode: 'word', templateId: 'meeting-minutes' })
      expect(loaded?.messages[2]?.content).toContain('<ppt_g4>{"verdict":"pass"')
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })

  test('loadAllSkills discovers exactly 23 clean bundled skills with zero officecli/ppt-design/office_render/<ppt_g4> residue', () => {
    const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), 'clean-bundled-skills-')))
    const prevBundled = process.env.CRAFT_BUNDLED_SKILLS_DIR
    process.env.CRAFT_BUNDLED_SKILLS_DIR = BUNDLED_SKILLS_DIR
    invalidateSkillsCache()
    try {
      const skills = loadAllSkills(workspaceRoot)
      const bundled = skills.filter(s => s.source === 'bundled')
      const slugs = bundled.map(s => s.slug).sort()

      expect(bundled).toHaveLength(23)
      expect(slugs).toContain('office')
      expect(slugs).toContain('academic-humanizer')
      expect(slugs).toContain('humanizer')
      expect(slugs).toContain('natural-writing')
      expect(slugs).toContain('deep-research')
      expect(slugs.some(s => s.includes('officecli') || s === 'ppt-design')).toBe(false)

      for (const skill of bundled) {
        const raw = readFileSync(join(skill.path, 'SKILL.md'), 'utf8')
        expect(raw).not.toMatch(/officecli/i)
        expect(raw).not.toMatch(/office_render/i)
        expect(raw).not.toMatch(/<ppt_g4>/i)
      }

      const officeSkillRaw = readFileSync(join(BUNDLED_SKILLS_DIR, 'office', 'SKILL.md'), 'utf8')
      const officeLines = officeSkillRaw.trim().split(/\r?\n/)
      expect(officeLines.length).toBeLessThanOrEqual(40)
      expect(officeSkillRaw).toContain('gradFill')
      expect(officeSkillRaw).toContain('document_render')
      expect(officeSkillRaw).toContain('144')
    } finally {
      if (prevBundled === undefined) delete process.env.CRAFT_BUNDLED_SKILLS_DIR
      else process.env.CRAFT_BUNDLED_SKILLS_DIR = prevBundled
      invalidateSkillsCache()
      rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })
})
