/**
 * Helpers for agent subprocess spawn sites.
 *
 * Extracted to its own module so directory probes, ENOENT/transport error
 * formatting, and Windows env normalization can be unit-tested cleanly.
 */

import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export type PiSubprocessStartupErrorKind =
  | 'working_directory_missing'
  | 'runtime_binary_missing'
  | 'server_script_missing';

/**
 * Structured error thrown before spawning the Pi subprocess when a required
 * local prerequisite (working directory, runtime binary, or server script)
 * is missing or inaccessible.
 */
export class PiSubprocessStartupError extends Error {
  readonly kind: PiSubprocessStartupErrorKind;
  readonly cwd: string;
  readonly targetPath?: string;

  constructor(
    kind: PiSubprocessStartupErrorKind,
    message: string,
    options: { cwd: string; targetPath?: string },
  ) {
    super(message);
    this.name = 'PiSubprocessStartupError';
    this.kind = kind;
    this.cwd = options.cwd;
    this.targetPath = options.targetPath;
  }
}

/**
 * Returns true iff `p` resolves to an existing directory.
 *
 * Uses `statSync` so valid directory symlinks / Windows NTFS junctions count as
 * usable directories (matching OS `spawn({ cwd })` semantics), while broken
 * symlinks throw `ENOENT` and cleanly return false.
 */
export function isExistingDirectory(p: string | null | undefined): boolean {
  if (!p) return false;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Returns true when `command` looks like an explicit filesystem path rather
 * than a bare executable name resolved via PATH (e.g. `node` or `bun`).
 */
export function isExplicitFilePath(command: string | null | undefined): boolean {
  if (!command) return false;
  return isAbsolute(command)
    || command.includes('/')
    || command.includes('\\')
    || /^[a-zA-Z]:/.test(command);
}

/**
 * Format a Node.js child_process transport/spawn error without discarding
 * `err.code` or `err.message`.
 */
export function formatSubprocessTransportError(label: string, error?: unknown): string {
  if (!error) return label;
  const errObj = error as NodeJS.ErrnoException;
  const code = typeof errObj.code === 'string' && errObj.code.trim() ? errObj.code.trim() : undefined;
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String(error);
  const message = rawMessage.replace(/\s+/g, ' ').trim();
  if (code && message) return `${label} (${code}): ${message}`;
  if (code) return `${label} (${code})`;
  if (message) return `${label}: ${message}`;
  return label;
}

/**
 * Assemble the environment passed to `child_process.spawn`.
 *
 * On Windows, `process.env` commonly carries `Path` (mixed case). Spreading
 * `{ ...process.env, PATH: ... }` produces both `Path` and `PATH`, bloating the
 * 32KB `CreateProcessW` environment block and risking casing precedence bugs.
 * Deduplicate case-insensitive `PATH` entries on win32 before setting `PATH`.
 */
export function buildSubprocessEnv(input: {
  baseEnv: NodeJS.ProcessEnv;
  extraEnvs: Array<Record<string, string | undefined> | undefined>;
  inheritedPath?: string;
  platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const platform = input.platform ?? process.platform;
  const merged: NodeJS.ProcessEnv = { ...input.baseEnv };
  for (const layer of input.extraEnvs) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }

  if (input.inheritedPath) {
    if (platform === 'win32') {
      for (const key of Object.keys(merged)) {
        if (key.toLowerCase() === 'path' && key !== 'PATH') {
          delete merged[key];
        }
      }
    }
    merged.PATH = input.inheritedPath;
  }

  return merged;
}

/**
 * Match the SDK's `ReferenceError("Claude Code native binary not found at <path>")`
 * (and the older `executable not found at <path>` variant) and return the
 * captured path. Greedy capture to end-of-line to preserve macOS bundle paths
 * like `/Applications/Selection.app/...`. A single trailing sentence period
 * is stripped only when present (the SDK historically appends one).
 */
const SDK_BINARY_NOT_FOUND_RE = /Claude Code (?:native binary|executable) not found at\s+(.+)$/m;

export function extractSdkReportedBinaryPath(rawErrorMsg: string | null | undefined): string | undefined {
  if (!rawErrorMsg) return undefined;
  const match = SDK_BINARY_NOT_FOUND_RE.exec(rawErrorMsg);
  if (!match || !match[1]) return undefined;
  return match[1].replace(/\.\s*$/, '');
}

/**
 * Detect spawn ENOENT from any of the channels Node and the SDK use to surface it:
 * - structured fields on the thrown error (`code === 'ENOENT'`, `syscall === 'spawn …'`)
 * - stringified `spawn … ENOENT` in either the raw error or captured stderr
 * - the SDK's own wrapper string (`Claude Code native binary not found at …`)
 */
export function isSpawnEnoent(input: {
  errorCode?: string;
  errorSyscall?: string;
  rawErrorMsg?: string | null;
  stderr?: string | null;
}): boolean {
  const { errorCode, errorSyscall, rawErrorMsg, stderr } = input;
  if (errorCode === 'ENOENT' && errorSyscall && errorSyscall.startsWith('spawn')) return true;
  if (rawErrorMsg && /\bspawn\b[\s\S]*\bENOENT\b/.test(rawErrorMsg)) return true;
  if (stderr && /\bspawn\b[\s\S]*\bENOENT\b/.test(stderr)) return true;
  if (rawErrorMsg && SDK_BINARY_NOT_FOUND_RE.test(rawErrorMsg)) return true;
  return false;
}
