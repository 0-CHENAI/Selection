/**
 * Bundled domain business skills for Office document writing and analysis.
 * Document creation/editing itself is delegated to the bundled `office` skill.
 */

export const OFFICE_BUSINESS_SKILL_SLUGS = [
  'gov-doc-writing',
  'meeting-recap',
  'work-report-writer',
  'research-writer',
  'saas-metrics-coach',
  'dataset-health-audit',
  'data-viz-gen',
  'personal-contract',
  'personal-resume',
  'personal-quotation',
  'personal-budget',
  'personal-statement',
  'personal-gantt',
  'personal-application',
  'personal-invitation',
  'personal-okr',
  'personal-prd',
  'personal-letter',
] as const

export type OfficeBusinessSkillSlug = typeof OFFICE_BUSINESS_SKILL_SLUGS[number]

const SKILL_SET = new Set<string>(OFFICE_BUSINESS_SKILL_SLUGS)

export function isOfficeBusinessSkill(slug: string): slug is OfficeBusinessSkillSlug {
  return SKILL_SET.has(slug)
}

/**
 * @deprecated // WAVE2-DELETE
 * Legacy anti-Python/OfficeCLI delivery suffix emptied in Wave 1 B1;
 * kept as an empty string solely so `packages/server-core/src/services/office-catalog.ts`
 * compiles until Wave 2 A4 deletes that legacy module.
 */
export const OFFICE_FILE_DELIVERY_SUFFIX = ''
