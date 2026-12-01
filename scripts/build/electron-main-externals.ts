/**
 * Single source of truth for Electron main-process esbuild `--external` packages.
 *
 * Native/worker-spawning Office packages (`@deepseek-ai/libreoffice-kit`, `koffi`,
 * `fontkit`, `saxes`, `fflate`) MUST NOT be bundled into `apps/electron/dist/main.cjs`:
 * `@deepseek-ai/libreoffice-kit` spawns sibling worker files via `import.meta.url`
 * and loads native bindings via `createRequire(import.meta.url)('koffi')`.
 *
 * Referenced uniformly by:
 * - `scripts/electron-build-main.ts`
 * - `scripts/build/win32.ts`
 * - `apps/electron/package.json` (build:main / build:main:win)
 */

export const ELECTRON_MAIN_EXTERNALS = [
  'electron',
  '@deepseek-ai/libreoffice-kit',
  'koffi',
  'fontkit',
  'saxes',
  'fflate',
] as const;

export type ElectronMainExternal = (typeof ELECTRON_MAIN_EXTERNALS)[number];

/**
 * Convert `ELECTRON_MAIN_EXTERNALS` into CLI flags for esbuild (`--external:<pkg>`).
 */
export function toEsbuildExternalFlags(
  externals: readonly string[] = ELECTRON_MAIN_EXTERNALS,
): string[] {
  return externals.map((pkg) => `--external:${pkg}`);
}
