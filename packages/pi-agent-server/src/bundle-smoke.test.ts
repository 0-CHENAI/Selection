import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectImageDimensions } from './tools/read/image-processing.ts';
import { proxyReplyDeadlineMs } from './proxy-reply-deadline.ts';

const packageDir = dirname(import.meta.dir);
const bundlePath = join(packageDir, 'dist', 'index.js');
const RUN_TIMEOUT_MS = 30_000;
let scratchDir: string;

beforeAll(() => {
  const build = spawnSync('bun', ['run', 'build'], {
    cwd: packageDir,
    stdio: 'pipe',
    timeout: 120_000,
  });
  if (build.status !== 0) {
    throw new Error(`bundle build failed: ${build.stderr?.toString() ?? build.stdout?.toString()}`);
  }
  scratchDir = mkdtempSync(join(tmpdir(), 'selection-pi-bundle-smoke-'));
  mkdirSync(join(scratchDir, 'plans'), { recursive: true });
}, 120_000);

afterAll(() => {
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
});

function driveBundle(messages: object[], done: (output: string, send: (message: object) => void) => boolean, preload = false, bundle = bundlePath): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = preload ? ['--preload', join(packageDir, '../shared/src/unified-network-interceptor.ts'), bundle] : [bundle];
    const child = spawn(process.execPath, args, {
      cwd: scratchDir,
      env: { ...process.env, CRAFT_SESSION_DIR: scratchDir, CRAFT_INTERCEPTOR_DISABLE_AUTO_INSTALL: '0', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let output = '';
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.kill();
      error ? reject(error) : resolve(output);
    };
    const timer = setTimeout(() => {
      finish(new Error(`timed out waiting for terminal marker; output so far:\n${output.slice(-2000)}`));
    }, RUN_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (done(output, send)) finish();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', error => finish(error));
    child.on('exit', () => {
      if (!done(output, send)) finish(new Error(`bundle exited early; output:\n${output.slice(-2000)}`));
    });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

describe('pi-agent-server bundle', () => {
  it('delivers legacy Word text from a relocated desktop bundle', async () => {
    const relocated = join(scratchDir, 'relocated-legacy-word');
    mkdirSync(relocated);
    for (const file of ['index.js', 'legacy-word-extractor.js']) {
      copyFileSync(join(dirname(bundlePath), file), join(relocated, file));
    }
    copyFileSync(join(packageDir, 'src/tools/read/fixtures/legacy-word-bilingual.doc'), join(scratchDir, '资料一.doc'));
    let requests = 0;
    let delivered = '';
    const server = Bun.serve({ port: 0, async fetch(request) {
      const body = await request.json() as { messages: Array<{ role: string; content: unknown }> };
      if (++requests === 2) delivered = JSON.stringify(body.messages.filter(message => message.role === 'tool'));
      const delta = requests === 1 ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'legacy-read', type: 'function',
        function: { name: 'read', arguments: '{"path":"资料一.doc","offset":2,"limit":1}' },
      }] } : { role: 'assistant', content: 'Read the source.' };
      const chunks = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: requests === 1 ? 'tool_calls' : 'stop' }] },
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    let approved = false;
    try {
      const sessionPath = join(scratchDir, 'legacy-word-session');
      mkdirSync(sessionPath);
      const output = await driveBundle([
        { type: 'init', apiKey: 'local-test-only', model: 'local-model', cwd: scratchDir, thinkingLevel: 'off',
          workspaceRootPath: scratchDir, sessionId: 'legacy-word', sessionPath,
          providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
          customEndpoint: { api: 'openai-completions' },
          customModels: [{ id: 'local-model', contextWindow: 65536, maxTokens: 1024 }] },
        { type: 'prompt', id: 'legacy-word', message: 'Read the second line of the Word source.', systemPrompt: 'Local protocol test.' },
      ], (output, send) => {
        const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const permission = events.find(event => event.type === 'pre_tool_use_request');
        if (permission && !approved) {
          approved = true;
          send({ type: 'pre_tool_use_response', requestId: permission.requestId, action: 'continue' });
        }
        return events.some(event => event.type === 'event' && event.event?.type === 'agent_end');
      }, false, join(relocated, 'index.js'));
      expect(requests).toBe(2);
      expect(delivered).toContain('第一季度巡检，设备正常。');
      expect(delivered).not.toContain('第二季度完成技术监督');
      const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line).event]; } catch { return []; } }).filter(Boolean);
      expect(events.find(event => event.partialResult?.details?.selectionToolProgress)?.partialResult.details.selectionToolProgress)
        .toMatchObject({ phase: 'running', timeoutMs: 45_000 });
    } finally { server.stop(true); }
  }, RUN_TIMEOUT_MS + 1000);

  it('delivers every Office page at the connection image size to the next model request', async () => {
    const photon = await import('@silvia-odwyer/photon-node');
    const side = 2100;
    const pixels = new Uint8Array(side * side * 4).fill(255);
    const pages = [48, 120, 204].map(gray => {
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = pixels[i + 1] = pixels[i + 2] = gray;
      }
      const page = new photon.PhotonImage(pixels, side, side);
      try { return { type: 'image', mimeType: 'image/png', data: Buffer.from(page.get_bytes()).toString('base64') }; }
      finally { page.free(); }
    });
    const toolName = 'mcp__session__document_render';
    let requests = 0;
    let received: string[] = [];
    const server = Bun.serve({ port: 0, async fetch(request) {
      const body = await request.json() as { messages: Array<{ content: string | Array<{ image_url?: { url: string } }> }> };
      requests += 1;
      if (requests > 1) {
        received = body.messages.flatMap(message => Array.isArray(message.content)
          ? message.content.flatMap(part => part.image_url ? [part.image_url.url] : []) : []);
      }
      const delta = requests === 1 ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'office-call', type: 'function',
        function: { name: toolName, arguments: '{"path":"example.docx","pages":"1-3"}' },
      }] } : { role: 'assistant', content: 'Received the page images.' };
      const chunks = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: requests === 1 ? 'tool_calls' : 'stop' }] },
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    let approved = false;
    let replied = false;
    try {
      const sessionPath = join(scratchDir, 'office-page-images');
      mkdirSync(sessionPath);
      await driveBundle([
        { type: 'init', apiKey: 'local-test-only', model: 'local-vision', cwd: scratchDir, thinkingLevel: 'off',
          workspaceRootPath: scratchDir, sessionId: 'office-page-images', sessionPath,
          providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
          customEndpoint: { api: 'openai-completions', supportsImages: true },
          customModels: [{ id: 'local-vision', contextWindow: 65536, maxTokens: 1024, supportsImages: true }] },
        { type: 'register_tools', tools: [{ name: toolName, description: 'Render Office pages.',
          inputSchema: { type: 'object', properties: { path: { type: 'string' }, pages: { type: 'string' } } } }] },
        { type: 'prompt', id: 'office-page-images', message: 'Inspect all three pages.', systemPrompt: 'Local protocol test.' },
      ], (output, send) => {
        const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const permission = events.find(event => event.type === 'pre_tool_use_request');
        if (permission && !approved) {
          approved = true;
          send({ type: 'pre_tool_use_response', requestId: permission.requestId, action: 'continue' });
        }
        const execution = events.find(event => event.type === 'tool_execute_request');
        if (execution && !replied) {
          replied = true;
          send({ type: 'tool_execute_response', requestId: execution.requestId,
            result: { isError: false, content: [{ type: 'text', text: 'Three pages' }, ...pages] } });
        }
        return events.some(event => event.type === 'event' && event.event?.type === 'agent_end');
      });
      expect(requests).toBe(2);
      expect(received).toHaveLength(3);
      const shades = received.map(url => {
        const [, mime, data] = /^data:([^;]+);base64,(.+)$/.exec(url)!;
        const bytes = Buffer.from(data!, 'base64');
        expect(inspectImageDimensions(bytes, mime!)).toEqual({ width: 2048, height: 2048 });
        const decoded = photon.PhotonImage.new_from_byteslice(bytes);
        try { return decoded.get_raw_pixels()[0]; }
        finally { decoded.free(); }
      });
      shades.forEach((gray, index) => expect(gray).toBeCloseTo([48, 120, 204][index]!, 0));
    } finally { server.stop(true); }
  }, RUN_TIMEOUT_MS + 1000);

  it('orders rapid model/effort changes and sends only legal reasoning parameters', async () => {
    const requests: Array<{ model: string; reasoning_effort?: string }> = [];
    const server = Bun.serve({ port: 0, async fetch(request) {
      requests.push(await request.json() as typeof requests[number]);
      const chunks = [
        { id: 'effort', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
        { id: 'effort', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    const sessionPath = join(scratchDir, 'effort-switch');
    mkdirSync(sessionPath, { recursive: true });
    const steps = [['wide', 'xhigh'], ['narrow', 'high'], ['plain', 'off'], ['wide', 'xhigh']];
    let sent = 0;
    try {
      await driveBundle([
        { type: 'init', apiKey: 'local-test-only', model: 'single-low', thinkingLevel: 'low', cwd: scratchDir,
          workspaceRootPath: scratchDir, sessionId: 'effort-switch', sessionPath,
          providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
          customEndpoint: { api: 'openai-completions' }, customModels: [
            { id: 'single-low', contextWindow: 32768, maxTokens: 1024, supportedThinkingLevels: ['low'] },
            { id: 'wide', contextWindow: 32768, maxTokens: 1024, supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'] },
            { id: 'narrow', contextWindow: 32768, maxTokens: 1024, supportedThinkingLevels: ['low', 'high'] },
            { id: 'plain', contextWindow: 32768, maxTokens: 1024, supportedThinkingLevels: [] },
          ] },
        { type: 'ensure_session_ready', id: 'effort-ready' },
      ], (output, send) => {
        const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const completed = events.filter(event => event.type === 'event' && event.event?.type === 'agent_end').length;
        if (completed === steps.length) return true;
        if (events.some(event => event.type === 'ensure_session_ready_result') && sent === completed) {
          const [model, level] = steps[sent]!;
          sent++;
          send({ type: 'set_model', model });
          send({ type: 'set_thinking_level', level });
          send({ type: 'prompt', id: `effort-${sent}`, message: 'Reply OK.', systemPrompt: 'Local reasoning parameter regression.' });
        }
        return false;
      });
      expect(requests.map(request => [request.model, request.reasoning_effort])).toEqual([
        ['wide', 'xhigh'], ['narrow', 'high'], ['plain', undefined], ['wide', 'xhigh'],
      ]);
    } finally { server.stop(true); }
  }, RUN_TIMEOUT_MS + 1000);

  it('cancels the underlying HTTP evaluation without running business tools', async () => {
    let started!: () => void; let disconnected!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    const requestDisconnected = new Promise<void>(resolve => { disconnected = resolve; });
    const server = Bun.serve({ port: 0, fetch(request) {
      request.signal.addEventListener('abort', disconnected, { once: true });
      started();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: {"id":"test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')); },
        cancel() { disconnected(); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    } });
    const child = spawn(process.execPath, [bundlePath], { cwd: scratchDir, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
    let output = ''; child.stdout.on('data', chunk => { output += chunk.toString(); });
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    try {
      send({ type: 'init', apiKey: 'test-only', model: 'Laufry', cwd: scratchDir, workspaceRootPath: scratchDir,
        sessionId: 'evaluation', sessionPath: scratchDir, providerType: 'pi_compat', authType: 'api_key',
        baseUrl: `http://127.0.0.1:${server.port}/v1`, customEndpoint: { api: 'openai-completions' },
        customModels: [{ id: 'Laufry', contextWindow: 8192, maxTokens: 2048 }] });
      send({ type: 'llm_query', id: 'evaluation-1', request: { purpose: 'progress-evaluation', model: 'Laufry', prompt: 'Evaluate.', maxTokens: 2048, timeoutMs: 5000 } });
      await requestStarted;
      send({ type: 'cancel_llm_query', id: 'evaluation-1' });
      await requestDisconnected;
      expect(output).not.toContain('pre_tool_use');
      expect(output).not.toContain('session_tool_completed');
    } finally { child.kill(); server.stop(true); }
  }, 10_000);

  it('sends the exact utility prompt and image through a relocated SDK bundle', async () => {
    // Run from the release layout without access to the Photon path on the build machine.
    const relocated = join(scratchDir, 'relocated-pi');
    mkdirSync(relocated);
    const photonPath = JSON.stringify(dirname(Bun.resolveSync('@silvia-odwyer/photon-node', packageDir))).slice(1, -1);
    for (const file of ['index.js', 'image-resize-worker.js']) {
      const source = readFileSync(join(dirname(bundlePath), file), 'utf8');
      expect(source).toContain(photonPath);
      writeFileSync(join(relocated, file), source.replaceAll(photonPath, '/missing-build-machine/photon-node'));
    }
    copyFileSync(join(dirname(bundlePath), 'photon_rs_bg.wasm'), join(relocated, 'photon_rs_bg.wasm'));
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4AQEFAPr/ANcyFP8FHgIdBOVbKQAAAABJRU5ErkJggg==';
    let sentPrompt = '';
    let sentUserContent: unknown;
    const server = Bun.serve({ port: 0, async fetch(request) {
      const body = await request.json() as { messages?: Array<{ role: string; content: string | Array<unknown> }> };
      sentUserContent = body.messages?.find(message => message.role === 'user')?.content;
      sentPrompt = String(body.messages?.find(message => message.role === 'system')?.content ?? '');
      const chunks = [
        { id: 'utility', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Utility OK' }, finish_reason: null }] },
        { id: 'utility', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    } });
    try {
      const output = await driveBundle([
        { type: 'init', apiKey: 'test-only', model: 'Laufry', cwd: scratchDir,
          workspaceRootPath: scratchDir, sessionId: 'utility', sessionPath: scratchDir,
          providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
          customEndpoint: { api: 'openai-completions' }, customModels: [{ id: 'Laufry', contextWindow: 8192, maxTokens: 2048 }] },
        { type: 'llm_query', id: 'utility-1', request: { purpose: 'progress-evaluation', model: 'Laufry',
          systemPrompt: 'Exact utility prompt', prompt: 'Evaluate.', images: [{ type: 'image', mimeType: 'image/png', data: pixel }], maxTokens: 128, timeoutMs: 5000 } },
      ], output => output.includes('"type":"llm_query_result"'), false, join(relocated, 'index.js'));
      expect(sentUserContent).toContainEqual(expect.objectContaining({
        type: 'image_url', image_url: expect.objectContaining({ url: 'data:image/png;base64,' + pixel }),
      }));
      expect(output).toContain('Utility OK');
      expect(sentPrompt).toBe('Exact utility prompt');
    } finally { server.stop(true); }
  }, RUN_TIMEOUT_MS + 1000);

  it('carries request diagnostics from the preload through bundled SDK message_end', async () => {
    const server = Bun.serve({ port: 0, fetch() {
      return new Response('data: {"error":{"message":"The model service is taking too long to respond."}}\n\n',
        { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'bundle-297' } });
    } });
    try {
      const output = await driveBundle([
        { type: 'init', apiKey: 'test-only', model: 'local-model', cwd: scratchDir, thinkingLevel: 'off',
          workspaceRootPath: scratchDir, sessionId: 'bundle-297', sessionPath: scratchDir,
          workingDirectory: scratchDir, plansFolderPath: join(scratchDir, 'plans'),
          providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
          customEndpoint: { api: 'openai-completions' }, customModels: [{id:'local-model',contextWindow:8192,maxTokens:128}] },
        { type: 'prompt', id: 'p297', message: 'hello', systemPrompt: 'Local protocol test.' },
      ], output => output.split('\n').some(line => {
        try { const e = JSON.parse(line); return e.type === 'event' && e.event?.type === 'message_end' && !!e.event.message?.craftTransportDiagnostics; } catch { return false; }
      }), true);
      const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const terminal = events.find(e => e.type === 'event' && e.event?.type === 'message_end' && e.event.message?.craftTransportDiagnostics);
      expect(terminal).toBeDefined();
      expect(JSON.parse(terminal.event.message.craftTransportDiagnostics[0])).toMatchObject({ providerRequestId: 'bundle-297', phase: 'provider-error', httpStatus: 200 });
    } finally { server.stop(true); }
  }, RUN_TIMEOUT_MS + 130_000);

  it('resolves a ChatGPT bearer credential through the bundled Pi auth pipeline', async () => {
    const output = await driveBundle([
      {
        type: 'init',
        apiKey: '',
        model: 'pi/gpt-6.1-sol',
        cwd: scratchDir,
        thinkingLevel: 'off',
        workspaceRootPath: scratchDir,
        sessionId: 'bundle-smoke',
        sessionPath: scratchDir,
        workingDirectory: scratchDir,
        plansFolderPath: join(scratchDir, 'plans'),
        providerType: 'pi',
        authType: 'oauth',
        piAuth: {
          provider: 'openai-codex',
          credential: { type: 'api_key', key: 'fake-not-a-jwt' },
        },
      },
      { type: 'prompt', id: 'p1', message: 'hi', systemPrompt: 'You are a smoke test.' },
    ], output => (
      output.includes('accountId') ||
      output.includes('No API key found') ||
      output.includes('OAuth auth derivation failed')
    ));

    expect(output).not.toContain('No API key found');
    expect(output).not.toContain('OAuth auth derivation failed');
    expect(output).not.toContain('Cannot find module');
    expect(output).toContain('Failed to extract accountId from token');
  }, RUN_TIMEOUT_MS + 130_000);

  it('rejects a retired model before the SDK can fall back to another provider', async () => {
    const output = await driveBundle([
      {
        type: 'init', apiKey: '', model: 'pi/gpt-5.2-codex', cwd: scratchDir,
        workspaceRootPath: scratchDir, sessionId: 'retired-model', sessionPath: scratchDir,
        workingDirectory: scratchDir, plansFolderPath: join(scratchDir, 'plans'),
        providerType: 'pi', authType: 'oauth', piAuth: {
          provider: 'openai-codex', credential: { type: 'api_key', key: 'fake-not-a-jwt' },
        },
      },
      { type: 'prompt', id: 'retired-model', message: 'hi', systemPrompt: 'Smoke test.' },
    ], output => output.includes('不在当前 Pi SDK 目录中'));
    expect(output).toContain('模型 pi/gpt-5.2-codex 不在当前 Pi SDK 目录中');
    expect(output).not.toContain('anthropic-messages');
  }, RUN_TIMEOUT_MS + 1000);
});


it.each([
  ['permission', 'test_wait', 'unknown'], ['proxy', 'test_wait', 'unknown'],
  ['proxy', 'mcp__session__task_help', 'read-only'], ['proxy', 'mcp__external__task_help', 'unknown'],
])('abort releases a pending %s bridge for %s with recovery %s', async (stage, toolName, recovery) => {
  const server = Bun.serve({ port: 0, fetch() {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_wait', type: 'function', function: { name: toolName, arguments: '{}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  let aborted = false;
  let acknowledged = false;
  try {
    const output = await driveBundle([
      { type: 'init', apiKey: 'test-only', model: 'local-model', cwd: scratchDir, thinkingLevel: 'off',
        workspaceRootPath: scratchDir, sessionId: `abort-${stage}`, sessionPath: scratchDir,
        workingDirectory: scratchDir, plansFolderPath: join(scratchDir, 'plans'),
        providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
        customEndpoint: { api: 'openai-completions' }, customModels: [{ id: 'local-model', contextWindow: 8192, maxTokens: 128 }] },
      { type: 'register_tools', tools: [{ name: toolName, description: 'Test pending bridge.', inputSchema: { type: 'object', properties: {} } }] },
      { type: 'prompt', id: `abort-${stage}`, message: `Run ${toolName}.`, systemPrompt: 'Local protocol test.' },
    ], (output, send) => {
      const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const permission = events.find(event => event.type === 'pre_tool_use_request');
      if (permission && !acknowledged && stage === 'proxy') {
        acknowledged = true;
        send({ type: 'pre_tool_use_response', requestId: permission.requestId, action: 'continue' });
      }
      const waiting = stage === 'permission' ? permission : events.find(event => event.type === 'tool_execute_request');
      if (waiting && !aborted) { aborted = true; send({ type: 'abort' }); }
      return aborted && events.some(event => event.type === 'event' && event.event?.type === 'agent_end');
    });
    expect(aborted).toBe(true);
    expect(output).toContain('agent_end');
    const permission = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).find(event => event.type === 'pre_tool_use_request');
    expect(permission.recoveryClass).toBe(recovery);
  } finally { server.stop(true); }
}, RUN_TIMEOUT_MS + 1000);

it('continues the same turn when a standalone browser screenshot never replies', async () => {
  const toolName = 'mcp__session__browser_tool';
  const toolCallId = 'call_screenshot_timeout';
  const command = { command: 'screenshot' };
  // Pi resumes the most recent SDK transcript in sessionPath, so a test must
  // own its session directory instead of inheriting the preceding abort cases.
  const sessionPath = mkdtempSync(join(scratchDir, 'screenshot-timeout-'));
  const launcher = join(sessionPath, 'launcher.js');
  const deadline = proxyReplyDeadlineMs(toolName, command);
  // Accelerate only the screenshot bridge timer in the actual bundled worker.
  writeFileSync(launcher, [
    'const schedule = globalThis.setTimeout;',
    'globalThis.setTimeout = (callback, delay, ...args) => schedule(callback, delay === ' + deadline + ' ? 10 : delay, ...args);',
    'await import(' + JSON.stringify(pathToFileURL(bundlePath).href) + ');',
  ].join('\n'));

  const requests: Array<{ messages: Array<{ role: string; content: unknown; tool_call_id?: string }> }> = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    requests.push(await request.json() as typeof requests[number]);
    const first = requests.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [{
      index: 0, id: toolCallId, type: 'function',
      function: { name: toolName, arguments: JSON.stringify(command) },
    }] } : { role: 'assistant', content: 'Continuing after the failed capture.' };
    const chunks = [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] },
    ];
    return new Response(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  } });
  let approved = false;
  try {
    const output = await driveBundle([
      { type: 'init', apiKey: 'test-only', model: 'local-model', cwd: scratchDir, thinkingLevel: 'off',
        workspaceRootPath: scratchDir, sessionId: 'screenshot-timeout', sessionPath, workingDirectory: scratchDir,
        providerType: 'pi_compat', authType: 'api_key', baseUrl: 'http://127.0.0.1:' + server.port + '/v1',
        customEndpoint: { api: 'openai-completions' }, customModels: [{ id: 'local-model', contextWindow: 65536, maxTokens: 256 }] },
      { type: 'register_tools', tools: [{ name: toolName, description: 'Capture a browser image.',
        inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }] },
      { type: 'prompt', id: 'screenshot-timeout', message: 'Capture the page and continue.', systemPrompt: 'Local protocol test.' },
    ], (output, send) => {
      const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const permission = events.find(event => event.type === 'pre_tool_use_request');
      if (permission && !approved) {
        approved = true;
        send({ type: 'pre_tool_use_response', requestId: permission.requestId, action: 'continue' });
      }
      return events.some(event => event.type === 'event' && event.event?.type === 'agent_end');
    }, false, launcher);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.messages.some(message => message.role === 'tool')).toBe(false);
    expect(JSON.stringify(requests[1]?.messages.find(message => message.role === 'tool' && message.tool_call_id === toolCallId)?.content))
      .toContain('Browser screenshot did not return');
    const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    expect(events.find(event => event.type === 'tool_execute_request' && event.toolCallId === toolCallId))
      .toMatchObject({ toolName, args: command });
    expect(events.some(event => event.code === 'tool_wait_timeout')).toBe(false);
    expect(events.find(event => event.event?.type === 'tool_execution_end' && event.event.toolCallId === toolCallId)?.event).toMatchObject({
      isError: true, result: { details: { selectionExecutionOutcome: 'completed' } },
    });
  } finally { server.stop(true); }
}, RUN_TIMEOUT_MS + 1000);

it('large native Bash completion retains exit failure and emits phases without a summary request', async () => {
  const requests: any[] = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    requests.push(await request.json());
    const chunks = requests.length === 1 ? [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_large_bash', type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({ command: "printf '%050000d' 0; printf '\\nfailed'; exit 7" }),
      } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ] : [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ];
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  let approved = false;
  try {
    const output = await driveBundle([
      { type: 'init', apiKey: 'test-only', model: 'local-model', cwd: scratchDir, thinkingLevel: 'off',
        workspaceRootPath: scratchDir, sessionId: 'large-bash', sessionPath: scratchDir,
        workingDirectory: scratchDir, plansFolderPath: join(scratchDir, 'plans'),
        providerType: 'pi_compat', authType: 'api_key', baseUrl: `http://127.0.0.1:${server.port}/v1`,
        customEndpoint: { api: 'openai-completions' }, customModels: [{ id: 'local-model', contextWindow: 65536, maxTokens: 256 }] },
      { type: 'prompt', id: 'large-bash', message: 'Run the local test command.', systemPrompt: 'Local protocol test.' },
    ], (output, send) => {
      const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      const permission = events.find(event => event.type === 'pre_tool_use_request');
      if (permission && !approved) { approved = true; send({ type: 'pre_tool_use_response', requestId: permission.requestId, action: 'continue' }); }
      return events.some(event => event.type === 'event' && event.event?.type === 'tool_execution_end');
    });
    const events = output.split('\n').flatMap(line => { try { return [JSON.parse(line).event]; } catch { return []; } }).filter(Boolean);
    const end = events.find(event => event.type === 'tool_execution_end');
    expect(end.isError).toBe(true);
    expect(end.result.structuredContent, JSON.stringify(end.result).slice(0, 1200)).toMatchObject({ exit_code: 7 });
    expect(end.result.details.selectionExecutionOutcome).toBe('unknown');
    expect(JSON.stringify(end.result.content)).toContain('Full data saved to:');
    expect(JSON.stringify(end.result.content)).toContain('Command exited with code 7');
    expect(JSON.stringify(end.result.content).length).toBeLessThan(4000);
    expect(events.filter(event => event.type === 'tool_execution_update').map(event => event.partialResult?.details?.selectionToolProgress?.phase).filter(Boolean)).toEqual(['running', 'processing_result']);
    const running = events.find(event => event.partialResult?.details?.selectionToolProgress?.phase === 'running');
    expect(running.partialResult.details.selectionToolProgress.timeoutMs).toBe(process.platform === 'win32' ? 120_000 : undefined);
    expect(JSON.stringify(requests)).not.toContain('Tool result to summarize:');
  } finally { server.stop(true); }
}, RUN_TIMEOUT_MS + 1000);
