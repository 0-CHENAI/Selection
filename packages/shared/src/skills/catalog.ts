/**
 * Skill capability catalog for the agent prompt.
 *
 * Hermes-style handbook: slug + title + full description + SKILL.md path stay
 * in context every turn. The model Reads a skill on demand.
 */

import { join, resolve } from 'node:path';
import { expandPath } from '../utils/paths.ts';
import type { LoadedSkill } from './types.ts';

export const SKILL_CATALOG_MAX_DESCRIPTION_LENGTH = 1024;
export const SKILL_CATALOG_COMPACT_DESCRIPTION_LENGTH = 100;
export const AVAILABLE_SKILLS_TAG = 'available_skills';

export interface SkillCatalogOptions {
  /** Override max description length per entry (defaults to SKILL_CATALOG_MAX_DESCRIPTION_LENGTH). */
  maxDescriptionLength?: number;
}

export interface SkillCatalogEntry {
  slug: string;
  title: string;
  description: string;
  skillMdPath: string;
  requiredSources?: string[];
  globs?: string[];
}

export function isExcludedFromSkillCatalog(_slug: string): boolean {
  return false;
}

export function catalogPathKey(filePath: string): string {
  return resolve(expandPath(filePath)).replace(/\\/g, '/').toLowerCase();
}

export function findCatalogEntryBySkillMdPath(
  entries: SkillCatalogEntry[],
  filePath: string,
): SkillCatalogEntry | undefined {
  const key = catalogPathKey(filePath);
  return entries.find(entry => catalogPathKey(entry.skillMdPath) === key);
}

export function truncateSkillDescription(
  description: string,
  maxLength: number = SKILL_CATALOG_MAX_DESCRIPTION_LENGTH,
): string {
  if (description.length <= maxLength) return description;
  return `${description.slice(0, maxLength)}...`;
}

/** Neutralize a literal closing catalog tag so injected text cannot close the block. */
export function defangAvailableSkillsTag(text: string): string {
  return text.replace(/<\s*\/\s*available_skills\s*>/gi, '&lt;/available_skills&gt;');
}

function normalizeCatalogText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim();
}

function toEntry(
  skill: LoadedSkill,
  skillMdPath: string,
  description: string,
  maxDescriptionLength?: number,
): SkillCatalogEntry {
  return {
    slug: skill.slug,
    title: normalizeCatalogText(skill.displayTitle ?? skill.metadata.name),
    description: truncateSkillDescription(normalizeCatalogText(description), maxDescriptionLength),
    skillMdPath,
    requiredSources: skill.metadata.requiredSources,
    globs: skill.metadata.globs,
  };
}

export function toSkillCatalogEntries(
  skills: LoadedSkill[],
  options?: SkillCatalogOptions,
): SkillCatalogEntry[] {
  const entries: SkillCatalogEntry[] = [];

  for (const skill of skills) {
    if (isExcludedFromSkillCatalog(skill.slug)) continue;
    entries.push(
      toEntry(
        skill,
        join(skill.path, 'SKILL.md'),
        skill.metadata.description ?? '',
        options?.maxDescriptionLength,
      ),
    );
  }

  return entries.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function formatSkillCatalog(entries: SkillCatalogEntry[]): string | null {
  if (entries.length === 0) return null;

  const lines = entries.map(entry => {
    const title = defangAvailableSkillsTag(entry.title);
    const slug = defangAvailableSkillsTag(entry.slug);
    const description = defangAvailableSkillsTag(entry.description);
    const skillMdPath = defangAvailableSkillsTag(entry.skillMdPath);
    const needs = entry.requiredSources?.length
      ? ` | needs: ${defangAvailableSkillsTag(normalizeCatalogText(entry.requiredSources.join(', ')))}`
      : '';
    return `- ${title} (${slug}): ${description} | path: ${skillMdPath}${needs}`;
  });

  return `<${AVAILABLE_SKILLS_TAG}>\n${lines.join('\n')}\n</${AVAILABLE_SKILLS_TAG}>`;
}

export function buildSkillCatalog(
  skills: LoadedSkill[],
  options?: SkillCatalogOptions,
): string | null {
  return formatSkillCatalog(toSkillCatalogEntries(skills, options));
}
