import { describe, expect, it } from 'bun:test';
import {
  BUNDLED_PYTHON_UNAVAILABLE_CODE,
  buildLoadWorkspaceDependenciesResult,
  handleLoadWorkspaceDependencies,
  type LoadWorkspaceDependenciesContext,
} from './load-workspace-dependencies.ts';
import {
  LoadWorkspaceDependenciesSchema,
  type LoadWorkspaceDependenciesArgs,
  type LoadWorkspaceDependenciesResult,
} from '../office-tool-contracts.ts';

const COMPLETE_PACKAGES: Record<string, string> = {
  'python-pptx': '1.0.2',
  'python-docx': '1.2.0',
  openpyxl: '3.1.5',
  XlsxWriter: '3.3.5',
  lxml: '5.4.0',
  Pillow: '12.3.0',
  pypdf: '6.21.4',
  defusedxml: '0.7.1',
  numpy: '2.5.5',
  pandas: '3.1.2',
  matplotlib: '3.11.2',
};

const VALID_RESULT: LoadWorkspaceDependenciesResult = buildLoadWorkspaceDependenciesResult({
  python: '/app/vendor/python/bin/python3',
  pythonVersion: '3.12.16',
  packages: COMPLETE_PACKAGES,
});

function createCtx(
  extra: Partial<LoadWorkspaceDependenciesContext> = {},
): LoadWorkspaceDependenciesContext {
  return { sessionId: 'session-office-1', ...extra } as unknown as LoadWorkspaceDependenciesContext;
}

describe('load_workspace_dependencies', () => {
  describe('Zod schema validation', () => {
    it('accepts empty input and explicit runtime: "python"', () => {
      expect(LoadWorkspaceDependenciesSchema.safeParse({}).success).toBe(true);
      expect(LoadWorkspaceDependenciesSchema.safeParse({ runtime: 'python' }).success).toBe(true);
    });

    it('rejects unsupported runtimes and unknown strict properties', async () => {
      const ctx = createCtx({ loadWorkspaceDependencies: async () => VALID_RESULT });

      const badRuntime = await handleLoadWorkspaceDependencies(ctx, { runtime: 'node' });
      expect(badRuntime.isError).toBe(true);
      expect(badRuntime.content[0].text).toContain('[ERROR]');
      expect(badRuntime.content[0].text).toContain('Invalid load_workspace_dependencies input');

      const extraField = await handleLoadWorkspaceDependencies(ctx, { runtime: 'python', install: true });
      expect(extraField.isError).toBe(true);
      expect(extraField.content[0].text).toContain('Invalid load_workspace_dependencies input');

      const nonObject = await handleLoadWorkspaceDependencies(ctx, 'python');
      expect(nonObject.isError).toBe(true);
      expect(nonObject.content[0].text).toContain('Invalid load_workspace_dependencies input');
    });

    it('strips stray UI metadata keys before strict Zod validation', async () => {
      let receivedArgs: LoadWorkspaceDependenciesArgs | undefined;
      const ctx = createCtx({
        loadWorkspaceDependencies: async (args) => {
          receivedArgs = args;
          return VALID_RESULT;
        },
      });

      const result = await handleLoadWorkspaceDependencies(ctx, {
        runtime: 'python',
        _intent: 'Inspect Office Python runtime',
        intent: 'Inspect Office Python runtime',
        _displayName: 'Load Dependencies',
        displayName: 'Load Dependencies',
      });

      expect(result.isError).toBe(false);
      expect(receivedArgs).toEqual({ runtime: 'python' });
    });
  });

  describe('successful offline runtime resolution', () => {
    it('returns absolute python path, pythonVersion, isolatedFlag -s, offlineOnly true, packages, and usage guidance', async () => {
      const controller = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      const ctx = createCtx({
        signal: controller.signal,
        loadWorkspaceDependencies: async (_args, signal) => {
          receivedSignal = signal;
          return VALID_RESULT;
        },
      });

      const result = await handleLoadWorkspaceDependencies(ctx, {});

      expect(receivedSignal).toBe(controller.signal);
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as LoadWorkspaceDependenciesResult;
      expect(parsed.python).toBe('/app/vendor/python/bin/python3');
      expect(parsed.pythonVersion).toBe('3.12.16');
      expect(parsed.isolatedFlag).toBe('-s');
      expect(parsed.invocation).toBe('"/app/vendor/python/bin/python3" -s <script.py>');
      expect(parsed.offlineOnly).toBe(true);
      expect(parsed.packages['python-pptx']).toBe('1.0.2');
      expect(parsed.packages['python-docx']).toBe('1.2.0');
      expect(parsed.packages.openpyxl).toBe('3.1.5');
      expect(parsed.packages.XlsxWriter).toBe('3.3.5');
      expect(parsed.note).toContain('-s');
      expect(parsed.note).toContain('pip install');
      expect(result.structuredContent).toEqual({ ...parsed });
    });

    it('accepts case-insensitive package names such as pillow and xlsxwriter', async () => {
      const lowerPackages = Object.fromEntries(
        Object.entries(COMPLETE_PACKAGES).map(([k, v]) => [k.toLowerCase(), v]),
      );
      const ctx = createCtx({
        loadWorkspaceDependencies: async () =>
          buildLoadWorkspaceDependenciesResult({
            python: 'C:\\Selection\\vendor\\python\\python.exe',
            pythonVersion: '3.12.16',
            packages: lowerPackages,
          }),
      });

      const result = await handleLoadWorkspaceDependencies(ctx, undefined);
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text) as LoadWorkspaceDependenciesResult;
      expect(parsed.python).toBe('C:\\Selection\\vendor\\python\\python.exe');
      expect(parsed.invocation).toBe('"C:\\Selection\\vendor\\python\\python.exe" -s <script.py>');
    });
  });

  describe('bundled_python_unavailable error handling', () => {
    it('returns bundled_python_unavailable when host callback is not configured (never falls back to system Python)', async () => {
      const result = await handleLoadWorkspaceDependencies(createCtx(), {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('[ERROR]');
      expect(result.content[0].text).toContain(BUNDLED_PYTHON_UNAVAILABLE_CODE);
      expect(result.structuredContent).toMatchObject({
        error: BUNDLED_PYTHON_UNAVAILABLE_CODE,
        offlineOnly: true,
      });
    });

    it('returns bundled_python_unavailable when host callback throws', async () => {
      const ctx = createCtx({
        loadWorkspaceDependencies: async () => {
          throw new Error('CRAFT_OFFICE_PYTHON points to a missing file');
        },
      });

      const result = await handleLoadWorkspaceDependencies(ctx, { runtime: 'python' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(BUNDLED_PYTHON_UNAVAILABLE_CODE);
      expect(result.content[0].text).toContain('CRAFT_OFFICE_PYTHON points to a missing file');
      expect(result.structuredContent?.error).toBe(BUNDLED_PYTHON_UNAVAILABLE_CODE);
    });

    it('returns bundled_python_unavailable when required preinstalled Office packages are missing', async () => {
      const ctx = createCtx({
        loadWorkspaceDependencies: async () =>
          buildLoadWorkspaceDependenciesResult({
            python: '/app/vendor/python/bin/python3',
            pythonVersion: '3.12.16',
            packages: {
              'python-pptx': '1.0.2',
              lxml: '5.4.0',
            },
          }),
      });

      const result = await handleLoadWorkspaceDependencies(ctx, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(BUNDLED_PYTHON_UNAVAILABLE_CODE);
      expect(result.content[0].text).toContain('python-docx');
      expect(result.content[0].text).toContain('openpyxl');
      expect(result.content[0].text).toContain('XlsxWriter');
      expect(result.structuredContent?.error).toBe(BUNDLED_PYTHON_UNAVAILABLE_CODE);
    });

    it('returns bundled_python_unavailable when host returns empty python path', async () => {
      const ctx = createCtx({
        loadWorkspaceDependencies: async () => ({
          ...VALID_RESULT,
          python: '   ',
        }),
      });

      const result = await handleLoadWorkspaceDependencies(ctx, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(BUNDLED_PYTHON_UNAVAILABLE_CODE);
    });
  });
});
