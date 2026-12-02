import { describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiAgent } from '../pi-agent.ts';
import {
  buildSubprocessEnv,
  formatSubprocessTransportError,
  isExistingDirectory,
  isExplicitFilePath,
} from '../spawn-helpers.ts';
import * as configStorage from '../../config/storage.ts';

function createTempRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-spawn-diag-')));
  const script = join(root, 'child.cjs');
  writeFileSync(script, 'process.exit(0);');
  return {
    root,
    script,
    async cleanup() {
      for (let attempt = 0; ; attempt++) {
        try {
          await rm(root, { recursive: true, force: true });
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt >= 20) throw error;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    },
  };
}

function createAgent(options: {
  workspaceRootPath: string;
  workingDirectory?: string;
  nodePath: string;
  piServerPath: string;
}) {
  const agent = new PiAgent({
    provider: 'pi',
    isHeadless: true,
    workspace: { id: 'ws-test', name: 'ws-test', rootPath: options.workspaceRootPath },
    session: {
      id: 'session-test',
      ...(options.workingDirectory !== undefined ? { workingDirectory: options.workingDirectory } : {}),
    },
    runtime: {
      paths: {
        node: options.nodePath,
        piServer: options.piServerPath,
      },
    },
  } as any);
  const internal = agent as any;
  internal.getPiAuth = async () => null;
  internal.getApiKey = async () => null;
  return { agent, internal };
}

describe('spawn-helpers', () => {
  it('detects existing directories, files, missing paths, and valid directory links', async () => {
    const tmp = createTempRoot();
    try {
      const subDir = join(tmp.root, 'real-dir');
      mkdirSync(subDir);
      const filePath = join(tmp.root, 'file.txt');
      writeFileSync(filePath, 'hello');
      const linkDir = join(tmp.root, 'link-dir');
      symlinkSync(subDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

      expect(isExistingDirectory(subDir)).toBe(true);
      expect(isExistingDirectory(linkDir)).toBe(true);
      expect(isExistingDirectory(filePath)).toBe(false);
      expect(isExistingDirectory(join(tmp.root, 'missing-dir'))).toBe(false);
      expect(isExistingDirectory('')).toBe(false);
      expect(isExistingDirectory(undefined)).toBe(false);
    } finally {
      await tmp.cleanup();
    }
  });

  it('distinguishes explicit file paths from bare PATH commands', () => {
    expect(isExplicitFilePath('node')).toBe(false);
    expect(isExplicitFilePath('bun')).toBe(false);
    expect(isExplicitFilePath('')).toBe(false);
    expect(isExplicitFilePath('/usr/local/bin/bun')).toBe(true);
    expect(isExplicitFilePath('C:\\Program Files\\Selection\\bun.exe')).toBe(true);
    expect(isExplicitFilePath('vendor\\bun\\bun.exe')).toBe(true);
    expect(isExplicitFilePath('./bun')).toBe(true);
  });

  it('formats transport errors with code and message', () => {
    const err = Object.assign(new Error('spawn bun.exe EACCES'), { code: 'EACCES' });
    expect(formatSubprocessTransportError('process error', err)).toBe('process error (EACCES): spawn bun.exe EACCES');
    expect(formatSubprocessTransportError('process error')).toBe('process error');
    expect(formatSubprocessTransportError('stdin failed', new Error('write EPIPE'))).toBe('stdin failed: write EPIPE');
  });

  it('deduplicates case-insensitive Path/PATH keys on Windows', () => {
    const env = buildSubprocessEnv({
      baseEnv: { Path: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\test' },
      extraEnvs: [{ CRAFT_BUN: 'C:\\Selection\\bun.exe', UNUSED: undefined }],
      inheritedPath: 'C:\\Selection\\bin;C:\\Windows\\System32',
      platform: 'win32',
    });

    const pathKeys = Object.keys(env).filter(k => k.toLowerCase() === 'path');
    expect(pathKeys).toEqual(['PATH']);
    expect(env.PATH).toBe('C:\\Selection\\bin;C:\\Windows\\System32');
    expect(env.CRAFT_BUN).toBe('C:\\Selection\\bun.exe');
    expect('UNUSED' in env).toBe(false);
  });
});

describe('PiAgent spawn preflight and diagnostics', () => {
  it('fails fast with Working Directory Unavailable when explicit workingDirectory is missing', async () => {
    const tmp = createTempRoot();
    const missingDir = join(tmp.root, 'missing-project-folder');
    const { agent } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: missingDir,
      nodePath: 'node',
      piServerPath: tmp.script,
    });

    try {
      const events: any[] = [];
      for await (const event of agent.chat('hello')) {
        events.push(event);
      }

      const typedError = events.find(e => e.type === 'typed_error')?.error;
      expect(typedError).toBeDefined();
      expect(typedError.code).toBe('service_error');
      expect(typedError.title).toBe('Working Directory Unavailable');
      expect(typedError.message).toContain(missingDir);
      expect(typedError.canRetry).toBe(true);
      expect(typedError.details).toContain(`Working directory: ${missingDir}`);
      expect(typedError.originalError).toContain(missingDir);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('expands Windows backslash tilde paths in resolvedCwd()', async () => {
    const tmp = createTempRoot();
    const { agent, internal } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: '~\\selection-test-dir',
      nodePath: 'node',
      piServerPath: tmp.script,
    });

    try {
      expect(internal.resolvedCwd()).toBe(join(homedir(), 'selection-test-dir'));
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('fails fast with Agent Runtime Missing when explicit node binary is missing on disk', async () => {
    const tmp = createTempRoot();
    const missingBin = join(tmp.root, 'vendor', 'bun', 'bun.exe');
    const { agent } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: tmp.root,
      nodePath: missingBin,
      piServerPath: tmp.script,
    });

    try {
      const events: any[] = [];
      for await (const event of agent.chat('hello')) {
        events.push(event);
      }

      const typedError = events.find(e => e.type === 'typed_error')?.error;
      expect(typedError).toBeDefined();
      expect(typedError.title).toBe('Agent Runtime Missing');
      expect(typedError.message).toContain(missingBin);
      expect(typedError.details).toContain(`Missing file: ${missingBin}`);
      expect(typedError.canRetry).toBe(true);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('fails fast with Agent Runtime Missing when piServer script is missing on disk', async () => {
    const tmp = createTempRoot();
    const missingScript = join(tmp.root, 'pi-agent-server', 'index.js');
    const { agent } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: tmp.root,
      nodePath: 'node',
      piServerPath: missingScript,
    });

    try {
      const events: any[] = [];
      for await (const event of agent.chat('hello')) {
        events.push(event);
      }

      const typedError = events.find(e => e.type === 'typed_error')?.error;
      expect(typedError).toBeDefined();
      expect(typedError.title).toBe('Agent Runtime Missing');
      expect(typedError.message).toContain(missingScript);
      expect(typedError.details).toContain(`Missing file: ${missingScript}`);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('preserves real OS spawn error details instead of bare "process error"', async () => {
    const tmp = createTempRoot();
    const { agent } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: tmp.root,
      nodePath: 'selection-nonexistent-runtime-binary-xyz',
      piServerPath: tmp.script,
    });

    try {
      const events: any[] = [];
      for await (const event of agent.chat('hello')) {
        events.push(event);
      }

      const typedError = events.find(e => e.type === 'typed_error')?.error;
      expect(typedError).toBeDefined();
      expect(typedError.title).toBe('Agent Process Unavailable');
      expect(typedError.originalError).toContain('ENOENT');
      expect(typedError.originalError).not.toBe('Pi subprocess exited unexpectedly (process error)');
      expect(typedError.details?.some((d: string) => d.includes('ENOENT'))).toBe(true);
      expect(typedError.details?.some((d: string) => d.includes('selection-nonexistent-runtime-binary-xyz'))).toBe(true);
      expect(typedError.details?.some((d: string) => d.includes(tmp.root))).toBe(true);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('surfaces Agent Process Blocked when OS denies execution (EACCES)', async () => {
    const tmp = createTempRoot();
    const { agent, internal } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: tmp.root,
      nodePath: join(tmp.root, 'bun.exe'),
      piServerPath: tmp.script,
    });

    try {
      internal.lastSpawnDiagnostics = {
        nodePath: join(tmp.root, 'bun.exe'),
        piServerPath: tmp.script,
        cwd: tmp.root,
        errorCode: 'EACCES',
        errorSyscall: 'spawn',
        errorMessage: 'spawn bun.exe EACCES',
      };
      const parsed = internal.parsePiError(
        new Error('Pi subprocess exited unexpectedly (process error (EACCES): spawn bun.exe EACCES)'),
      );
      expect(parsed.title).toBe('Agent Process Blocked');
      expect(parsed.message).toContain('EACCES');
      expect(parsed.message).toContain(join(tmp.root, 'bun.exe'));
      expect(parsed.details?.some((d: string) => d.includes('EACCES'))).toBe(true);
      expect(parsed.canRetry).toBe(true);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('includes captured stderr in technical details when subprocess exits before ready', async () => {
    const tmp = createTempRoot();
    writeFileSync(tmp.script, 'console.error("fatal: missing native addon"); process.exit(1);');
    const { agent } = createAgent({
      workspaceRootPath: tmp.root,
      workingDirectory: tmp.root,
      nodePath: 'node',
      piServerPath: tmp.script,
    });

    try {
      const events: any[] = [];
      for await (const event of agent.chat('hello')) {
        events.push(event);
      }

      const typedError = events.find(e => e.type === 'typed_error')?.error;
      expect(typedError).toBeDefined();
      expect(typedError.title).toBe('Agent Process Unavailable');
      expect(typedError.details?.some((d: string) => d.includes('fatal: missing native addon'))).toBe(true);
    } finally {
      agent.destroy();
      await tmp.cleanup();
    }
  });

  it('falls back to an existing directory when no explicit session workingDirectory was configured', async () => {
    const browserSetting = spyOn(configStorage, 'getBrowserToolEnabled').mockReturnValue(false);
    const tmp = createTempRoot();
    writeFileSync(tmp.script, `
      const send = message => console.log(JSON.stringify(message));
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line);
        if (message.type === 'init') send({ type: 'ready' });
        if (message.type === 'set_auto_compaction') send({ type: 'set_auto_compaction_result', id: message.id, enabled: true });
        if (message.type === 'mini_completion') send({ type: 'mini_completion_result', id: message.id, text: process.cwd() });
        if (message.type === 'shutdown') process.exit(0);
      });
    `);
    const missingWorkspaceRoot = join(tmp.root, 'deleted-workspace-root');
    const { agent } = createAgent({
      workspaceRootPath: missingWorkspaceRoot,
      nodePath: 'node',
      piServerPath: tmp.script,
    });

    try {
      const cwd = await agent.runMiniCompletion('check');
      expect(cwd).toBeTruthy();
      expect(isExistingDirectory(cwd)).toBe(true);
    } finally {
      agent.destroy();
      browserSetting.mockRestore();
      await tmp.cleanup();
    }
  });
});
