/**
 * @deprecated // WAVE2-DELETE
 * Thin compatibility stub retained in Wave 1 B1 solely so legacy callers in
 * `packages/server-core` and `packages/pi-agent-server` compile cleanly until
 * Wave 2 A4 deletes those callers alongside this file.
 */

export interface ResolveOfficecliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  appRootPath?: string;
  resourcesPath?: string;
  trustEnvironment?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** @deprecated // WAVE2-DELETE */
export function resolveOfficecliBinary(_options: ResolveOfficecliOptions = {}): string | undefined {
  return undefined;
}

/** @deprecated // WAVE2-DELETE */
export function isOfficecliShellCommand(_command: string): boolean {
  return false;
}

/** @deprecated // WAVE2-DELETE */
export function isBundledOfficecliLoadSkillCommand(_command: string): boolean {
  return false;
}
