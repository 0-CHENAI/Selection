/**
 * load_workspace_dependencies — return Selection's immutable offline Python 3.12
 * interpreter path (`CRAFT_OFFICE_PYTHON`) and preinstalled Office package versions.
 *
 * Never falls back to a system/global Python or triggers `pip install`.
 */

import type { SessionToolContext } from '../context.ts';
import {
  LoadWorkspaceDependenciesSchema,
  type LoadWorkspaceDependenciesArgs,
  type LoadWorkspaceDependenciesResult,
  type OfficeToolHandlers,
} from '../office-tool-contracts.ts';
import { errorResponse } from '../response.ts';
import type { ToolResult } from '../types.ts';

export const BUNDLED_PYTHON_UNAVAILABLE_CODE = 'bundled_python_unavailable' as const;

export const REQUIRED_OFFICE_PYTHON_PACKAGES = [
  'python-pptx',
  'python-docx',
  'openpyxl',
  'XlsxWriter',
  'lxml',
  'Pillow',
  'pypdf',
  'defusedxml',
] as const;

export const LOAD_WORKSPACE_DEPENDENCIES_DESCRIPTION = [
  'Inspect Selection\'s immutable bundled offline Python 3.12 runtime for Office document tasks (PowerPoint, Word, Excel, PDF, charts, and data analysis).',
  'Returns the exact interpreter path (`python`), isolation flag (`-s`), shell invocation template, and locked versions of all preinstalled packages.',
  'Always run Office scripts with `"<python>" -s <script.py>` and never run `pip install` or `uv pip install`.',
].join(' ');

export const DEFAULT_LOAD_WORKSPACE_DEPENDENCIES_NOTE =
  'Always run Office scripts with `"<python>" -s <script.py>` (the `-s` flag ignores user site-packages). All listed libraries are preinstalled offline; never run `pip install` or `uv pip install`.';

export type LoadWorkspaceDependenciesContext = SessionToolContext &
  Partial<Pick<OfficeToolHandlers, 'loadWorkspaceDependencies'>>;

const UI_METADATA_KEYS = new Set(['_intent', '_displayName', 'intent', 'displayName']);

function sanitizeRawArgs(rawArgs: unknown): unknown {
  if (rawArgs === undefined) return {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return Object.fromEntries(
      Object.entries(rawArgs as Record<string, unknown>).filter(
        ([key]) => !UI_METADATA_KEYS.has(key),
      ),
    );
  }
  return rawArgs;
}

function bundledPythonUnavailableResult(reason: string): ToolResult {
  const message = `${BUNDLED_PYTHON_UNAVAILABLE_CODE}: ${reason}`;
  return {
    content: [{ type: 'text', text: `[ERROR] ${message}` }],
    structuredContent: {
      error: BUNDLED_PYTHON_UNAVAILABLE_CODE,
      message: reason,
      offlineOnly: true,
    },
    isError: true,
  };
}

function findMissingRequiredPackages(packages: Record<string, string>): string[] {
  const installed = new Set(
    Object.entries(packages)
      .filter(([, version]) => typeof version === 'string' && version.trim().length > 0)
      .map(([name]) => name.toLowerCase()),
  );
  return REQUIRED_OFFICE_PYTHON_PACKAGES.filter(pkg => !installed.has(pkg.toLowerCase()));
}

/**
 * Construct a normalized `LoadWorkspaceDependenciesResult` from resolved
 * bundled Python metadata. Shared helper for host wiring and handler output.
 */
export function buildLoadWorkspaceDependenciesResult(input: {
  python: string;
  pythonVersion: string;
  packages: Record<string, string>;
  invocation?: string;
  note?: string;
}): LoadWorkspaceDependenciesResult {
  const python = input.python.trim();
  const pythonVersion = input.pythonVersion.trim();
  const invocation = input.invocation?.trim() || `"${python}" -s <script.py>`;
  const note =
    input.note?.trim() ||
    `Always run Office scripts with "${python}" -s <script.py> (the -s flag ignores user site-packages). All listed libraries are preinstalled offline; never run pip install or uv pip install.`;

  return {
    python,
    pythonVersion,
    isolatedFlag: '-s',
    invocation,
    offlineOnly: true,
    packages: { ...input.packages },
    note,
  };
}

export async function handleLoadWorkspaceDependencies(
  ctx: LoadWorkspaceDependenciesContext,
  rawArgs: unknown = {},
): Promise<ToolResult> {
  const sanitizedArgs = sanitizeRawArgs(rawArgs);
  const parsed = LoadWorkspaceDependenciesSchema.safeParse(sanitizedArgs);
  if (!parsed.success) {
    const details = parsed.error.issues.map(issue => issue.message).join('; ');
    return errorResponse(`Invalid load_workspace_dependencies input: ${details}`);
  }

  const args: LoadWorkspaceDependenciesArgs = parsed.data;

  if (!ctx.loadWorkspaceDependencies) {
    return bundledPythonUnavailableResult(
      'Selection bundled Python Office runtime is not configured on this host. Provision the bundled runtime (downloadHostRuntimes) instead of falling back to system Python or running pip install.',
    );
  }

  let rawResult: LoadWorkspaceDependenciesResult;
  try {
    rawResult = await ctx.loadWorkspaceDependencies(args, ctx.signal);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return bundledPythonUnavailableResult(
      detail.includes(BUNDLED_PYTHON_UNAVAILABLE_CODE)
        ? detail.replace(new RegExp(`^${BUNDLED_PYTHON_UNAVAILABLE_CODE}:?\\s*`, 'i'), '')
        : `${detail}. Do not fall back to system Python or run pip install.`,
    );
  }

  if (
    !rawResult
    || typeof rawResult.python !== 'string'
    || !rawResult.python.trim()
    || typeof rawResult.pythonVersion !== 'string'
    || !rawResult.pythonVersion.trim()
    || !rawResult.packages
    || typeof rawResult.packages !== 'object'
    || Array.isArray(rawResult.packages)
  ) {
    return bundledPythonUnavailableResult(
      'Host returned an incomplete bundled Python runtime descriptor. Re-provision Selection\'s bundled Python runtime; do not fall back to system Python.',
    );
  }

  const missingPackages = findMissingRequiredPackages(rawResult.packages);
  if (missingPackages.length > 0) {
    return bundledPythonUnavailableResult(
      `Bundled Python runtime is missing required preinstalled Office packages: ${missingPackages.join(', ')}. Re-provision Selection's bundled Python runtime (downloadHostRuntimes); never run pip install or fall back to system Python.`,
    );
  }

  const normalized = buildLoadWorkspaceDependenciesResult({
    python: rawResult.python,
    pythonVersion: rawResult.pythonVersion,
    packages: rawResult.packages,
    invocation: rawResult.invocation,
    note: rawResult.note,
  });

  return {
    content: [{ type: 'text', text: JSON.stringify(normalized, null, 2) }],
    structuredContent: { ...normalized },
    isError: false,
  };
}
