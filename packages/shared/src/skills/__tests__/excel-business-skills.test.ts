import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { toSkillCatalogEntries } from '../catalog.ts'
import { loadAllSkills } from '../storage.ts'

// 三个 Excel 业务技能必须出现在 bundled catalog，供模型和用户按 slug 读取。
describe('Excel business skills', () => {
  test('saas-metrics-coach, dataset-health-audit and data-viz-gen are callable from the catalog', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'excel-skills-'))
    const skills = loadAllSkills(workspace)
    const catalog = toSkillCatalogEntries(skills)
    for (const slug of ['saas-metrics-coach', 'dataset-health-audit', 'data-viz-gen']) {
      const skill = skills.find(item => item.slug === slug && item.source === 'bundled')
      const entry = catalog.find(item => item.slug === slug)
      expect(skill?.metadata.description.length).toBeGreaterThan(20)
      expect(entry?.skillMdPath.endsWith(join(slug, 'SKILL.md'))).toBe(true)
      expect(skill?.content.includes('document_recalculate')).toBe(true)
      expect(skill?.content.includes('xlsx_recalculate')).toBe(false)
      expect(skill?.content.includes('office_business')).toBe(false)
      expect(skill?.content.includes('officecli')).toBe(false)
    }
  })
})
