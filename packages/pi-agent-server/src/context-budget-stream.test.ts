import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat';
import { describe, expect, it } from 'bun:test';
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  isContextOverflow,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { createContextBudgetedStream } from './context-budget-stream.ts';
import { setModelRequestGate } from '../../shared/src/model-request-gate';
import { PiEventAdapter } from '../../shared/src/agent/backend/pi/event-adapter.ts';

const model = {
  id: 'test-model',
  name: 'Test model',
  api: 'openai-responses',
  provider: 'openai',
  baseUrl: 'https://example.test',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 262_144,
  maxTokens: 214_575,
} as Model<'openai-responses'>;

const emptyContext: Context = { messages: [] };

function message(
  stopReason: AssistantMessage['stopReason'],
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: 1,
  };
}

function eventsStream(events: AssistantMessageEvent[]): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  for (const event of events) stream.push(event);
  return stream;
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const overflowText =
  'This model maximum context length is 262144 tokens. However, you requested 214575 output tokens and your prompt contains at least 47570 input tokens. (context_length_exceeded)';

describe('createContextBudgetedStream', () => {
  it('repairs only the missing browser namespace separator in new calls, including streamed events', async () => {
    const name = 'mcp__session__browser_tool';
    const typo = 'mcp__session_browser_tool';
    const call = { type: 'toolCall' as const, name: typo, id: 'call-1', arguments: { command: 'scroll down 700' } };
    const other = { ...call, id: 'call-2', name: 'mcp__external_browser_tool' };
    const partial = { ...message('toolUse'), content: [call, other] };
    const tool = { name, description: 'Browser', parameters: { type: 'object' as const, properties: {} } };
    const run = (context: Context) => createContextBudgetedStream(() => eventsStream([
      { type: 'toolcall_start', contentIndex: 0, partial },
      { type: 'toolcall_delta', contentIndex: 0, partial, delta: '{}' },
      { type: 'toolcall_end', contentIndex: 0, partial, toolCall: call },
      { type: 'done', reason: 'toolUse', message: partial },
    ]), model, context);
    const stream = run({ messages: [{ role: 'system', content: '', toolsAdded: [tool], timestamp: 0 }] });
    const expected = { ...call, name };
    for (const event of await collect(stream)) {
      if ('partial' in event) expect(event.partial.content).toEqual([expected, other]);
      if (event.type === 'toolcall_end') expect(event.toolCall).toEqual(expected);
    }
    expect((await stream.result()).content).toEqual([expected, other]);
    expect(call.name).toBe(typo);
    for (const context of [
      emptyContext,
      { tools: [tool, { ...tool, name: typo }], messages: [] },
      { tools: [tool], messages: [{ role: 'system' as const, content: '', timestamp: 1, toolsRemoved: [tool] }] },
    ]) {
      expect((await run(context).result()).content).toEqual([call, other]);
    }
  });

  it('preserves the early Codex response phase so text deltas can stream immediately', async () => {
    const codexModel = {
      ...model,
      api: 'openai-codex-responses',
      provider: 'openai-codex',
    } as Model<'openai-codex-responses'>;
    const partial: AssistantMessage = {
      ...message('stop'),
      api: codexModel.api,
      provider: codexModel.provider,
      content: [
        { type: 'text', text: '' },
        { type: 'text', text: 'Working', textSignature: JSON.stringify({ phase: 'commentary' }) },
        { type: 'thinking', thinking: 'Reasoning' },
        { type: 'text', text: 'Streaming answer' },
      ],
    };
    let observed = false;

    const events = await collect(createContextBudgetedStream((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onProviderStreamEvent?.({
          type: 'response.output_item.added',
          output_index: 2,
          item: { type: 'message' },
        }, codexModel);
        stream.push({ type: 'text_start', contentIndex: 0, partial });
        await options?.onProviderStreamEvent?.({
          type: 'response.output_item.added',
          output_index: 3,
          item: { type: 'message', phase: 'commentary' },
        }, codexModel);
        stream.push({ type: 'text_start', contentIndex: 1, partial });
        await options?.onProviderStreamEvent?.({
          type: 'response.output_item.added',
          output_index: 7,
          item: { type: 'message', phase: 'final_answer' },
        }, codexModel);
        stream.push({ type: 'text_start', contentIndex: 3, partial });
        stream.push({ type: 'text_delta', contentIndex: 3, delta: 'Streaming answer', partial });
        stream.push({ type: 'done', reason: 'stop', message: partial });
      })();
      return stream;
    }, codexModel, emptyContext, {
      onProviderStreamEvent: () => { observed = true; },
    }));

    const delta = events.find(event => event.type === 'text_delta');
    const unclassifiedStart = events.find(event => event.type === 'text_start' && event.contentIndex === 0);
    expect(unclassifiedStart?.type === 'text_start' && unclassifiedStart.partial.content[0]?.type === 'text'
      ? unclassifiedStart.partial.content[0].textSignature
      : undefined).toBeUndefined();
    expect(delta?.type).toBe('text_delta');
    if (delta?.type === 'text_delta') {
      const part = delta.partial.content[delta.contentIndex];
      expect(part?.type).toBe('text');
      if (part?.type === 'text') expect(JSON.parse(part.textSignature ?? '{}').phase).toBe('final_answer');

      const adapter = new PiEventAdapter();
      adapter.startTurn();
      const streamed = [...adapter.adaptEvent({ type: 'message_update', assistantMessageEvent: delta } as never)];
      expect(streamed).toEqual([expect.objectContaining({
        type: 'text_delta',
        text: 'Streaming answer',
        phase: 'final',
      })]);
    }
    expect(partial.content[3]?.type === 'text' ? partial.content[3].textSignature : undefined).toBeUndefined();
    expect(observed).toBe(true);
  });

  it('uses the cancellable idle deadline and accounted SSE transport for gated Codex requests', async () => {
    setModelRequestGate(async () => ({ release() {} }));
    try {
      let seen: ModelsSimpleStreamOptions | undefined;
      await createContextBudgetedStream((_model, _context, options) => {
        seen = options;
        return eventsStream([{ type: 'done', reason: 'stop', message: message('stop') }]);
      }, { ...model, api: 'openai-codex-responses' }, emptyContext, { timeoutMs: 20, transport: 'auto' }).result();
      expect(seen?.timeoutMs).toBe(2_147_483_647);
      expect(seen?.transport).toBe('sse');
      expect(seen?.signal).toBeInstanceOf(AbortSignal);
    } finally { setModelRequestGate(undefined); }
  });
  it('never sends an input that cannot fit with reserve and even one output token', async () => {
    let calls = 0;
    const smallModel = { ...model, contextWindow: 4096, maxTokens: 1024 };
    const streamSimple = () => { calls++; return eventsStream([{ type: 'done', reason: 'stop', message: message('stop') }]); };
    const content = '文'.repeat(4096);
    const oversized = [
      { systemPrompt: content, messages: [] },
      { tools: [{ name: 'read', description: content, parameters: {} }], messages: [] },
      { messages: [{ role: 'user', content, timestamp: 1 }] },
      { messages: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text: content }], isError: false, timestamp: 1 }] },
    ] as Context[];
    for (const context of oversized) {
      const original = structuredClone(context);
      const result = await createContextBudgetedStream(streamSimple, smallModel, context).result();
      expect(result.errorMessage).toContain('分批读取附件');
      expect(result).toMatchObject({ craftContextLimit: true });
      expect(result.stopReason).toBe('error');
      expect(isContextOverflow(result, smallModel.contextWindow)).toBe(false);
      expect(isRetryableAssistantError(result)).toBe(false);
      expect(context).toEqual(original);
    }
    expect(calls).toBe(0);
    const controller = new AbortController(); controller.abort();
    const cancelled = await createContextBudgetedStream(streamSimple, smallModel, oversized[0]!, { signal: controller.signal }).result();
    expect(cancelled.stopReason).toBe('aborted');
    expect(calls).toBe(0);
    await createContextBudgetedStream(streamSimple, smallModel, { messages: [{ role: 'user', content: 'Continue', timestamp: 2 }] }).result();
    expect(calls).toBe(1);
  });

  it('pre-caps output using system, tools, attachments, and history', async () => {
    const seen: number[] = [];
    const context = {
      systemPrompt: 'Rules '.repeat(4_000),
      tools: [{ name: 'search', description: 'x'.repeat(8_000), parameters: {} }],
      messages: [{ role: 'user', content: [
        { type: 'image', data: 'base64', mimeType: 'image/png' },
        { type: 'text', text: '长上下文'.repeat(10_000) },
      ], timestamp: 1 }],
    } as Context;
    const streamSimple = (_model: Model, _context: Context, options?: ModelsSimpleStreamOptions) => {
      seen.push(options?.maxTokens ?? 0);
      return eventsStream([{ type: 'done', reason: 'stop', message: message('stop') }]);
    };

    await collect(createContextBudgetedStream(streamSimple, model, context));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeLessThan(model.maxTokens);
  });

  it('retries one preflight overflow with a lower provider-informed budget', async () => {
    const seen: number[] = [];
    const streamSimple = (_model: Model, _context: Context, options?: ModelsSimpleStreamOptions) => {
      seen.push(options?.maxTokens ?? 0);
      if (seen.length === 1) {
        return eventsStream([
          { type: 'start', partial: message('stop') },
          { type: 'error', reason: 'error', error: message('error', overflowText) },
        ]);
      }
      return eventsStream([
        { type: 'start', partial: message('stop') },
        { type: 'text_delta', contentIndex: 0, delta: 'ok', partial: message('stop') },
        { type: 'done', reason: 'stop', message: message('stop') },
      ]);
    };

    const events = await collect(createContextBudgetedStream(streamSimple, model, emptyContext));
    expect(seen).toEqual([214_575, 206_382]);
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.filter(event => event.type === 'start')).toHaveLength(1);
    expect(events.some(event => event.type === 'text_delta')).toBe(true);
  });

  it('never retries after visible output has begun', async () => {
    let calls = 0;
    const streamSimple = () => {
      calls += 1;
      return eventsStream([
        { type: 'start', partial: message('stop') },
        { type: 'text_delta', contentIndex: 0, delta: 'visible', partial: message('stop') },
        { type: 'error', reason: 'error', error: message('error', overflowText) },
      ]);
    };

    const events = await collect(createContextBudgetedStream(streamSimple, model, emptyContext));
    expect(calls).toBe(1);
    expect(events.map(event => event.type)).toEqual(['start', 'text_delta', 'error']);
  });

  it('does not retry aborted requests', async () => {
    let calls = 0;
    const streamSimple = () => {
      calls += 1;
      return eventsStream([
        { type: 'error', reason: 'aborted', error: message('aborted', overflowText) },
      ]);
    };

    const events = await collect(createContextBudgetedStream(streamSimple, model, emptyContext));
    expect(calls).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
  });

  it('stops after one retry and exposes the second overflow for SDK compaction', async () => {
    let calls = 0;
    const streamSimple = () => {
      calls += 1;
      return eventsStream([
        { type: 'error', reason: 'error', error: message('error', overflowText) },
      ]);
    };

    const events = await collect(createContextBudgetedStream(streamSimple, model, emptyContext));
    expect(calls).toBe(2);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('error');
  });

  it('turns a malformed unterminated stream into a terminal error', async () => {
    const streamSimple = () => {
      const stream = eventsStream([{ type: 'start', partial: message('stop') }]);
      stream.end();
      return stream;
    };

    const stream = createContextBudgetedStream(streamSimple, model, emptyContext);
    const events = await collect(stream);
    expect(events.map(event => event.type)).toEqual(['start', 'error']);
    expect((await stream.result()).errorMessage).toContain('without a terminal event');
  });
});

describe('request lifecycle bounds (#360)', () => {
  it('terminates a silent provider and cancels its underlying request without retrying', async () => {
    let signal: AbortSignal | undefined;
    let calls = 0;
    const result = await createContextBudgetedStream((_model, _context, options) => {
      calls++;
      signal = options?.signal;
      return createAssistantMessageEventStream();
    }, model, emptyContext, { timeoutMs: 20 }).result();
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('time limit');
    expect(isRetryableAssistantError(result)).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it('unblocks user cancellation even when the provider ignores abort', async () => {
    const controller = new AbortController();
    const stream = createContextBudgetedStream(() => createAssistantMessageEventStream(), model, emptyContext,
      { signal: controller.signal, timeoutMs: 1000 });
    controller.abort();
    const result = await stream.result();
    expect(result.stopReason).toBe('aborted');
  });

  it('does not start a request after user cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const result = await createContextBudgetedStream(() => {
      calls++;
      return createAssistantMessageEventStream();
    }, model, emptyContext, { signal: controller.signal }).result();
    expect(calls).toBe(0);
    expect(result.stopReason).toBe('aborted');
  });

  it('keeps partial output, refuses a truncated tool call, and permits a subsequent request', async () => {
    const partial = message('stop');
    partial.content = [{ type: 'text', text: 'Recorded work' }];
    partial.usage.output = 17;
    const events = await collect(createContextBudgetedStream(() => eventsStream([
      { type: 'start', partial },
      { type: 'text_delta', contentIndex: 0, delta: 'Recorded work', partial },
      { type: 'toolcall_delta', contentIndex: 1, delta: '{"path":', partial },
    ]), model, emptyContext, { timeoutMs: 20 }));
    expect(events.map(event => event.type)).toEqual(['start', 'text_delta', 'toolcall_delta', 'error']);
    const terminal = events.at(-1);
    expect(terminal?.type).toBe('error');
    if (terminal?.type === 'error') {
      expect(terminal.error.content).toEqual(partial.content);
      expect(terminal.error.usage.output).toBe(17);
    }
    const result = await createContextBudgetedStream(() => eventsStream([
      { type: 'done', reason: 'stop', message: message('stop') },
    ]), model, emptyContext, { timeoutMs: 20 }).result();
    expect(result.stopReason).toBe('stop');
  });
});

describe('model-visible tool schemas', () => {
  it('hides an alias when its canonical tool is declared by a later system patch', async () => {
    const alias = { name: 'call_llm', description: 'Legacy', parameters: { type: 'object' as const } };
    const canonical = { name: 'mcp__session__call_llm', description: 'Current', parameters: { type: 'object' as const } };
    const context: Context = { messages: [
      { role: 'system', content: 'Initial', toolsAdded: [alias], timestamp: 1 },
      { role: 'user', content: 'Continue', timestamp: 2 },
      { role: 'system', content: '', toolsAdded: [canonical], timestamp: 3 },
    ] };
    const original = structuredClone(context);
    let sent: Context | undefined;
    await createContextBudgetedStream((_model, request) => {
      sent = request;
      return eventsStream([{ type: 'done', reason: 'stop', message: message('stop') }]);
    }, model, context).result();
    expect(getCurrentTools(sent!.messages).map(tool => tool.name)).toEqual(['mcp__session__call_llm']);
    expect(context).toEqual(original);
  });

  it('deduplicates the actual provider request on first call and overflow retry', async () => {
    const tools = [
      { name: 'mcp__session__call_llm', description: 'Delegate', parameters: { type: 'object' as const } },
      { name: 'call_llm', description: 'Delegate', parameters: { type: 'object' as const } },
      { name: 'Read', description: 'Read', parameters: { type: 'object' as const } },
    ];
    const original: Context = { systemPrompt: 'Instructions', messages: [], tools };
    const requests: Context[] = [];
    const stream = createContextBudgetedStream((_model, context) => {
      requests.push(context);
      const output = createAssistantMessageEventStream();
      const result = requests.length === 1
        ? message('error', 'context_length_exceeded')
        : message('stop');
      if (result.stopReason === 'error') output.push({ type: 'error', reason: 'error', error: result });
      else output.push({ type: 'done', reason: 'stop', message: result });
      output.end(result);
      return output;
    }, model, original);
    await collect(stream);
    expect(requests.length).toBe(2);
    for (const request of requests) {
      expect(request.tools?.map(tool => tool.name)).toEqual(['mcp__session__call_llm', 'Read']);
      expect(request.messages).toBe(original.messages);
      expect(request.tools?.[0]).toBe(tools[0]);
    }
    expect(original.tools).toHaveLength(3);
  });
});

it('executes legacy aliases through the real Agent registry after hiding their schemas', async () => {
  const { Agent } = await import('@earendil-works/pi-agent-core');
  const { Type } = await import('@sinclair/typebox');
  const executed: string[] = [];
  const tools = ['mcp__session__call_llm', 'call_llm'].map(name => ({
    name, label: name, description: 'Legacy execution test', parameters: Type.Object({}),
    execute: async () => { executed.push(name); return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }; },
  }));
  let requests = 0;
  const agent = new Agent({
    initialState: { model, tools, systemPrompt: 'Test' },
    streamFn: (_model, context) => createContextBudgetedStream((_model, request) => {
      expect(getCurrentTools(request.messages).map(tool => tool.name)).toEqual(['mcp__session__call_llm']);
      const output = createAssistantMessageEventStream();
      const result = message(requests++ === 0 ? 'toolUse' : 'stop');
      if (result.stopReason === 'toolUse') result.content = [{ type: 'toolCall', id: 'legacy-call', name: 'call_llm', arguments: {} }];
      output.push({ type: 'done', reason: result.stopReason as 'toolUse' | 'stop', message: result });
      output.end(result);
      return output;
    }, model, context),
  });
  await agent.prompt('Continue the legacy call');
  expect(executed).toEqual(['call_llm']);
  expect(agent.state.tools).toHaveLength(2);
  expect(agent.state.messages.some(m => m.role === 'toolResult' && m.toolName === 'call_llm' && !m.isError)).toBe(true);
});

it.each([true, false])('keeps Pi validation, approval and the unknown-tool guard intact (browser enabled: %s)', async enabled => {
  const { Agent } = await import('@earendil-works/pi-agent-core');
  const { Type } = await import('@sinclair/typebox');
  const { installUnknownToolGuard } = await import('./unknown-tool-guard');
  const name = 'mcp__session__browser_tool';
  const approvals: string[] = [];
  const executions: string[] = [];
  const commands = ['evaluate "window.scrollTo(0, 760)"', 'screenshot', 'scroll down 700'];
  let requests = 0;
  const agent = new Agent({
    initialState: { model, tools: enabled ? [{
      name, label: name, description: 'Browser', parameters: Type.Object({ command: Type.String() }),
      execute: async (_id, args) => {
        executions.push(args.command);
        return { content: [{ type: 'text' as const, text: 'ok' }], details: {} };
      },
    }] : [] },
    beforeToolCall: async ({ toolCall }) => {
      approvals.push(toolCall.name);
      return toolCall.id === '1' ? { block: true, reason: 'Permission denied' } : undefined;
    },
    streamFn: (_model, context) => createContextBudgetedStream(() => {
      const step = requests++;
      const reason = step <= commands.length ? 'toolUse' : 'stop';
      const result = message(reason);
      if (reason === 'toolUse') result.content = [{
        type: 'toolCall', name: 'mcp__session_browser_tool', id: String(step),
        arguments: commands[step] ? { command: commands[step] } : {},
      }];
      return eventsStream([{ type: 'done', reason, message: result }]);
    }, model, context),
  });
  installUnknownToolGuard({ agent } as Parameters<typeof installUnknownToolGuard>[0]);
  await agent.prompt('Continue');
  const results = agent.state.messages.filter(m => m.role === 'toolResult');
  expect(approvals).toEqual(enabled ? [name, name, name] : []);
  expect(executions).toEqual(enabled ? [commands[0], commands[2]] : []);
  if (enabled) {
    expect(results.map(m => m.isError)).toEqual([false, true, false, true]);
    expect(results.every(m => m.toolName === name)).toBe(true);
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: 'stop' });
  } else {
    expect(requests).toBe(3);
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('已停止重复调用') });
  }
});
