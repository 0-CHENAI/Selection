import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let injectMetadataIntoToolSchema: typeof import('../unified-network-interceptor.ts').injectMetadataIntoToolSchema;
let sanitizeEmptyTextCacheControl: typeof import('../unified-network-interceptor.ts').sanitizeEmptyTextCacheControl;
let upgradePromptCacheTtl: typeof import('../unified-network-interceptor.ts').upgradePromptCacheTtl;
let hasMetadataToolNameConfusionInBody: typeof import('../unified-network-interceptor.ts').hasMetadataToolNameConfusionInBody;
let isInjectedMetadataToolName: typeof import('../unified-network-interceptor.ts').isInjectedMetadataToolName;
let markMetadataIncompatibleTarget: typeof import('../unified-network-interceptor.ts').markMetadataIncompatibleTarget;
let isMetadataTargetMarkedIncompatible: typeof import('../unified-network-interceptor.ts').isMetadataTargetMarkedIncompatible;
let _resetMetadataRuntimeCompatibilityForTesting: typeof import('../unified-network-interceptor.ts')._resetMetadataRuntimeCompatibilityForTesting;
let _resetConfigCacheForTesting: typeof import('../interceptor-common.ts')._resetConfigCacheForTesting;
let supportsRichToolMetadataForModel: typeof import('../interceptor-common.ts').supportsRichToolMetadataForModel;

describe('unified-network-interceptor schema metadata injection', () => {
  beforeAll(async () => {
    process.env.CRAFT_INTERCEPTOR_DISABLE_AUTO_INSTALL = '1';
    ({
      injectMetadataIntoToolSchema,
      sanitizeEmptyTextCacheControl,
      upgradePromptCacheTtl,
      hasMetadataToolNameConfusionInBody,
      isInjectedMetadataToolName,
      markMetadataIncompatibleTarget,
      isMetadataTargetMarkedIncompatible,
      _resetMetadataRuntimeCompatibilityForTesting,
    } = await import('../unified-network-interceptor.ts'));
    ({ _resetConfigCacheForTesting, supportsRichToolMetadataForModel } = await import('../interceptor-common.ts'));
  });

  afterEach(() => {
    _resetMetadataRuntimeCompatibilityForTesting();
  });

  it('injects metadata fields into empty/zero-arg schemas', () => {
    const schema = { type: 'object' };
    const result = injectMetadataIntoToolSchema(schema);

    expect(result.properties._displayName).toBeDefined();
    expect(result.properties._intent).toBeDefined();
    expect(result.required).toContain('_displayName');
    expect(result.required).toContain('_intent');
  });

  it('preserves existing properties and required keys while placing executable args before metadata', () => {
    const schema = {
      type: 'object',
      properties: {
        url: { type: 'string' },
        timeout: { type: 'number' },
      },
      required: ['url'],
    };

    const result = injectMetadataIntoToolSchema(schema);

    expect(result.properties.url).toEqual({ type: 'string' });
    expect(Object.keys(result.properties)).toEqual(['url', 'timeout', '_displayName', '_intent']);
    expect(result.required).toEqual(['url', '_displayName', '_intent']);
  });

  it('does not duplicate metadata keys when already present in required', () => {
    const schema = {
      properties: {
        _displayName: { type: 'string', description: 'custom display name schema' },
        _intent: { type: 'string', description: 'custom intent schema' },
      },
      required: ['_intent', '_displayName'],
    };

    const result = injectMetadataIntoToolSchema(schema);

    expect(result.required).toEqual(['_displayName', '_intent']);
    expect(result.properties._displayName).toEqual({ type: 'string', description: 'custom display name schema' });
    expect(result.properties._intent).toEqual({ type: 'string', description: 'custom intent schema' });
  });

  it('disables nonessential rich metadata for MiniMax-M3 only', () => {
    expect(supportsRichToolMetadataForModel('pi/MiniMax-M3')).toBe(false);
    expect(supportsRichToolMetadataForModel('MiniMax-M3')).toBe(false);
    expect(supportsRichToolMetadataForModel('pi/gpt-5')).toBe(true);
  });

  it('detects injected metadata names emitted as tool calls across API body shapes', () => {
    expect(isInjectedMetadataToolName('_displayName')).toBe(true);
    expect(isInjectedMetadataToolName(' _intent ')).toBe(true);
    expect(isInjectedMetadataToolName('bash')).toBe(false);

    expect(hasMetadataToolNameConfusionInBody({
      tools: [{ type: 'function', function: { name: 'bash' } }],
      messages: [
        { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: '_displayName', arguments: '{}' } }] },
      ],
    })).toBe(true);

    expect(hasMetadataToolNameConfusionInBody({
      tools: [{ name: 'read' }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: '_intent', input: {} }] },
      ],
    })).toBe(true);

    expect(hasMetadataToolNameConfusionInBody({
      tools: [{ type: 'function', name: 'read' }],
      input: [
        { type: 'function_call', call_id: 'fc1', name: '_displayName', arguments: '{}' },
      ],
    })).toBe(true);

    // If a tool is legitimately declared with that name, do not flag confusion.
    expect(hasMetadataToolNameConfusionInBody({
      tools: [{ type: 'function', function: { name: '_displayName' } }],
      messages: [
        { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: '_displayName', arguments: '{}' } }] },
      ],
    })).toBe(false);
  });

  it('scopes runtime metadata incompatibility per endpoint and model', () => {
    markMetadataIncompatibleTarget('https://order.ai.jxepdi.top/v1/chat/completions?x=1', 'Opus', 'tool-call-name:_displayName');
    expect(isMetadataTargetMarkedIncompatible('https://order.ai.jxepdi.top/v1/chat/completions', 'opus')).toBe(true);
    expect(isMetadataTargetMarkedIncompatible('https://order.ai.jxepdi.top/v1/chat/completions', 'Laufry')).toBe(false);
    expect(isMetadataTargetMarkedIncompatible('https://api.openai.com/v1/chat/completions', 'Opus')).toBe(false);
  });

  it('self-heals after an SSE _displayName tool call and keeps other models unaffected', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.json() as Record<string, unknown>;
        receivedBodies.push(body);
        callCount++;

        const sseLines = callCount === 1
          ? [
              'data: {"id":"resp-1","model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_bad","type":"function","function":{"name":"_displayName","arguments":"{}"}}]}}]}\n\n',
              'data: {"id":"resp-1","model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
              'data: [DONE]\n\n',
            ]
          : callCount === 2
            ? [
                'data: {"id":"resp-2","model":"deepseek-flash","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
                'data: [DONE]\n\n',
              ]
            : [
                'data: {"id":"resp-3","model":"MiniMax-M3","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
                'data: [DONE]\n\n',
              ];

        return new Response(sseLines.join(''), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const tempDir = mkdtempSync(join(tmpdir(), 'interceptor-displayname-guard-'));
    try {
      const interceptor = resolve(import.meta.dir, '../unified-network-interceptor.ts');
      const endpoint = `${server.url.origin}/v1/chat/completions`;
      const script = `
        import { toolMetadataStore } from ${JSON.stringify(resolve(import.meta.dir, '../interceptor-common.ts'))};
        toolMetadataStore.set('call_prev', { displayName: 'Run Shell', intent: 'Check status', timestamp: 1 });
        const baseTool = {
          type: 'function',
          function: {
            name: 'bash',
            parameters: {
              type: 'object',
              properties: { command: { type: 'string' }, timeout: { type: 'number' } },
              required: ['command'],
            },
          },
        };
        const post = async (model, messages) => {
          const res = await fetch(${JSON.stringify(endpoint)}, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model, stream: true, tools: [structuredClone(baseTool)], messages }),
          });
          await res.text();
        };
        const history = [
          { role: 'user', content: 'run' },
          { role: 'assistant', tool_calls: [{ id: 'call_prev', type: 'function', function: { name: 'bash', arguments: '{"command":"echo hi"}' } }] },
          { role: 'tool', tool_call_id: 'call_prev', content: 'hi' },
        ];
        // 1) First Opus request gets metadata appended AFTER executable args, and receives _displayName tool call
        await post('Opus', structuredClone(history));
        // 2) Second Opus request must disable metadata injection in both tools and history
        await post('Opus', structuredClone(history));
        // 3) Alias hiding MiniMax-M3 gets metadata on first call, learns responseModel=MiniMax-M3
        await post('AliasM3', structuredClone(history));
        // 4) Second call to AliasM3 disables metadata based on observed responseModel
        await post('AliasM3', structuredClone(history));
        // 5) Unrelated model on same endpoint still receives metadata
        await post('Laufry', structuredClone(history));
      `;

      const child = Bun.spawn([process.execPath, '--preload', interceptor, '--eval', script], {
        cwd: resolve(import.meta.dir, '../../../..'),
        env: {
          ...process.env,
          CRAFT_CONFIG_DIR: tempDir,
          CRAFT_SESSION_DIR: tempDir,
          CRAFT_PI_MODEL_API: 'openai-completions',
          CRAFT_INTERCEPTOR_DISABLE_AUTO_INSTALL: '0',
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
        },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(exit, stderr).toBe(0);

      expect(receivedBodies).toHaveLength(5);

      // Request 1 (Opus before error): metadata present AFTER command/timeout, and history args keep command first
      const req1Params = (receivedBodies[0]!.tools as any[])[0].function.parameters;
      expect(Object.keys(req1Params.properties)).toEqual(['command', 'timeout', '_displayName', '_intent']);
      expect(req1Params.required).toEqual(['command', '_displayName', '_intent']);
      const req1HistArgs = JSON.parse((receivedBodies[0]!.messages as any[])[1].tool_calls[0].function.arguments);
      expect(Object.keys(req1HistArgs)).toEqual(['command', '_displayName', '_intent']);

      // Request 2 (Opus after _displayName error): metadata stripped from tools AND not re-injected into history
      const req2Params = (receivedBodies[1]!.tools as any[])[0].function.parameters;
      expect(Object.keys(req2Params.properties)).toEqual(['command', 'timeout']);
      expect(req2Params.required).toEqual(['command']);
      const req2HistArgs = JSON.parse((receivedBodies[1]!.messages as any[])[1].tool_calls[0].function.arguments);
      expect(Object.keys(req2HistArgs)).toEqual(['command']);

      // Request 3 (AliasM3 first call): metadata initially present
      const req3Params = (receivedBodies[2]!.tools as any[])[0].function.parameters;
      expect(Object.keys(req3Params.properties)).toContain('_displayName');

      // Request 4 (AliasM3 after seeing responseModel=MiniMax-M3): metadata disabled
      const req4Params = (receivedBodies[3]!.tools as any[])[0].function.parameters;
      expect(Object.keys(req4Params.properties)).toEqual(['command', 'timeout']);

      // Request 5 (Laufry on same endpoint): unaffected, metadata still enabled
      const req5Params = (receivedBodies[4]!.tools as any[])[0].function.parameters;
      expect(Object.keys(req5Params.properties)).toEqual(['command', 'timeout', '_displayName', '_intent']);
    } finally {
      server.stop(true);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('disables metadata immediately when resuming a session whose history already contains a _displayName call', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        receivedBodies.push(await request.json() as Record<string, unknown>);
        return new Response(
          'data: {"id":"r1","model":"deepseek-flash","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });

    const tempDir = mkdtempSync(join(tmpdir(), 'interceptor-resume-guard-'));
    try {
      const interceptor = resolve(import.meta.dir, '../unified-network-interceptor.ts');
      const endpoint = `${server.url.origin}/v1/chat/completions`;
      const script = `
        const res = await fetch(${JSON.stringify(endpoint)}, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'Opus',
            stream: true,
            tools: [{
              type: 'function',
              function: {
                name: 'bash',
                parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
              },
            }],
            messages: [
              { role: 'user', content: 'continue' },
              { role: 'assistant', tool_calls: [{ id: 'call_bad', type: 'function', function: { name: '_displayName', arguments: '{}' } }] },
              { role: 'tool', tool_call_id: 'call_bad', content: 'Tool _displayName not found' },
            ],
          }),
        });
        await res.text();
      `;
      const child = Bun.spawn([process.execPath, '--preload', interceptor, '--eval', script], {
        cwd: resolve(import.meta.dir, '../../../..'),
        env: {
          ...process.env,
          CRAFT_CONFIG_DIR: tempDir,
          CRAFT_SESSION_DIR: tempDir,
          CRAFT_PI_MODEL_API: 'openai-completions',
          CRAFT_INTERCEPTOR_DISABLE_AUTO_INSTALL: '0',
          NO_PROXY: '127.0.0.1',
          no_proxy: '127.0.0.1',
        },
        stdout: 'ignore',
        stderr: 'pipe',
      });
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(exit, stderr).toBe(0);
      expect(receivedBodies).toHaveLength(1);
      const params = (receivedBodies[0]!.tools as any[])[0].function.parameters;
      expect(Object.keys(params.properties)).toEqual(['command']);
      expect(params.required).toEqual(['command']);
    } finally {
      server.stop(true);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('sanitizeEmptyTextCacheControl', () => {
  it('strips cache_control from empty text blocks', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '', cache_control: { type: 'ephemeral' } },
          { type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } },
        ],
      }],
    };

    const stripped = sanitizeEmptyTextCacheControl(body);

    expect(stripped).toBe(1);
    expect((body.messages[0]!.content as any[])[0].cache_control).toBeUndefined();
    expect((body.messages[0]!.content as any[])[1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('strips cache_control from whitespace-only text blocks', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '   \n\t  ', cache_control: { type: 'ephemeral' } },
        ],
      }],
    };

    const stripped = sanitizeEmptyTextCacheControl(body);

    expect(stripped).toBe(1);
    expect((body.messages[0]!.content as any[])[0].cache_control).toBeUndefined();
  });

  it('leaves non-text blocks untouched', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: {}, cache_control: { type: 'ephemeral' } },
        ],
      }],
    };

    const stripped = sanitizeEmptyTextCacheControl(body);

    expect(stripped).toBe(0);
    expect((body.messages[0]!.content as any[])[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('handles messages without content arrays', () => {
    const body = {
      messages: [{ role: 'user', content: 'plain string' }],
    };

    const stripped = sanitizeEmptyTextCacheControl(body);
    expect(stripped).toBe(0);
  });

  it('returns 0 when no messages present', () => {
    expect(sanitizeEmptyTextCacheControl({})).toBe(0);
  });
});

describe('upgradePromptCacheTtl', () => {
  it('leaves blocks without ttl untouched', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } },
        ],
      }],
    };

    const result = upgradePromptCacheTtl(body);

    expect(result).toBe(0);
    expect((body.messages[0]!.content as any[])[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('strips ttl from message content', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: 'world', cache_control: { type: 'ephemeral', ttl: '1h' } },
        ],
      }],
    };

    const stripped = upgradePromptCacheTtl(body);

    expect(stripped).toBe(2);
    expect((body.messages[0]!.content as any[])[0].cache_control).toEqual({ type: 'ephemeral' });
    expect((body.messages[0]!.content as any[])[1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('strips ttl from system prompt', () => {
    const body = {
      system: [
        { type: 'text', text: 'You are helpful', cache_control: { type: 'ephemeral', ttl: '1h' } },
      ],
      messages: [],
    };

    const stripped = upgradePromptCacheTtl(body);

    expect(stripped).toBe(1);
    expect((body.system as any[])[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('strips ttl from top-level cache_control', () => {
    const body = {
      cache_control: { type: 'ephemeral', ttl: '1h' },
      messages: [],
    };

    const stripped = upgradePromptCacheTtl(body);

    expect(stripped).toBe(1);
    expect(body.cache_control as any).toEqual({ type: 'ephemeral' });
  });

  it('leaves blocks without cache_control untouched', () => {
    const body = {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'no cache' },
        ],
      }],
    };

    expect(upgradePromptCacheTtl(body)).toBe(0);
    expect((body.messages[0]!.content as any[])[0].cache_control).toBeUndefined();
  });

  it('returns 0 when no messages or system prompt', () => {
    expect(upgradePromptCacheTtl({})).toBe(0);
  });

  it('strips ttl from tool cache_control', () => {
    const body = {
      tools: [
        { name: 'search', description: 'do a search', cache_control: { type: 'ephemeral', ttl: '1h' } },
      ],
      messages: [],
    };

    const stripped = upgradePromptCacheTtl(body);

    expect(stripped).toBe(1);
    expect((body.tools as any[])[0].cache_control).toEqual({ type: 'ephemeral' });
  });
});
