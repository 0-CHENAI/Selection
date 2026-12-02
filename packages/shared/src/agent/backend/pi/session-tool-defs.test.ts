import { describe, expect, it } from 'bun:test';
import {
  PI_SESSION_TOOL_PREFIX,
  PI_SESSION_TOOL_SHORT_NAME_ALIASES,
  getSessionToolProxyDefs,
  resolveSessionToolProxyName,
} from './session-tool-defs.ts';

describe('resolveSessionToolProxyName', () => {
  it('keeps the MCP-prefixed spawn_session name', () => {
    expect(resolveSessionToolProxyName('mcp__session__spawn_session')).toBe(
      'mcp__session__spawn_session',
    );
  });

  it('maps the prompt-facing short name to the prefixed dispatch name', () => {
    expect(resolveSessionToolProxyName('spawn_session')).toBe('mcp__session__spawn_session');
    expect(resolveSessionToolProxyName('call_llm')).toBe('mcp__session__call_llm');
  });

  it('maps session__ aliases to the MCP prefix only for known session tools', () => {
    expect(resolveSessionToolProxyName('session__spawn_session')).toBe(
      'mcp__session__spawn_session',
    );
    expect(resolveSessionToolProxyName('session__not_a_tool')).toBe('session__not_a_tool');
  });

  it('leaves unrelated tools unchanged', () => {
    expect(resolveSessionToolProxyName('write')).toBe('write');
    expect(resolveSessionToolProxyName('mcp__slack__post_message')).toBe('mcp__slack__post_message');
  });
});

describe('getSessionToolProxyDefs', () => {
  it('exposes node submissions only to assigned nodes, retaining root verification', () => {
    const root = { id: 'root', workMode: 'PRO' as const, taskSlug: 'plan' };
    const rootNames = getSessionToolProxyDefs({ executionSession: root }).map(def => def.name);
    const nodeNames = getSessionToolProxyDefs({ executionSession: { ...root, id: 'worker', parentSessionId: 'root', taskRunId: 'run', taskNodeId: 'review' } }).map(def => def.name);
    for (const name of ['submit_task_output', 'submit_task_node_verdict']) {
      expect(rootNames).not.toContain(`mcp__session__${name}`);
      expect(nodeNames).toContain(`mcp__session__${name}`);
    }
    expect(rootNames).toContain('mcp__session__task_help');
    expect(nodeNames).toContain('mcp__session__task_help');
    expect(rootNames).toContain('mcp__session__submit_task_verdict');
  });
  it('limits root help replies to eligible workflow coordinators', () => {
    // A root can create a plan during this turn; its advertised tools must
    // already include help replies before the task binding is persisted.
    expect(getSessionToolProxyDefs({ executionSession: { id: 'root', workMode: 'PRO' } }).map(def => def.name)).toContain('mcp__session__task_help');
    for (const session of [
      { id: 'norm', workMode: 'NORM' as const, taskSlug: 'plan' },
      { id: 'root', workMode: 'PRO' as const, taskSlug: 'plan', workModeNeedsReview: true },
      { id: 'worker', workMode: 'PRO' as const, taskSlug: 'plan', parentSessionId: 'root' },
      { id: 'worker', workMode: 'PRO' as const, taskSlug: 'plan', executionRootSessionId: 'root' },
    ]) expect(getSessionToolProxyDefs({ executionSession: session }).map(def => def.name)).not.toContain('mcp__session__task_help');
  });
  it('exposes the managed artifact version tool to the model', () => {
    expect(getSessionToolProxyDefs().map(def => def.name)).toContain('mcp__session__artifact_versions');
  });
  it('advertises canonical creation only to eligible PRO roots', () => {
    const pro = getSessionToolProxyDefs({ executionSession: { id: 'root', workMode: 'PRO' } }).map(def => def.name);
    expect(pro).toContain('mcp__session__create_task');
    for (const session of [{ id: 'norm', workMode: 'NORM' as const }, { id: 'worker', workMode: 'PRO' as const, parentSessionId: 'root' }]) {
      expect(getSessionToolProxyDefs({ executionSession: session }).map(def => def.name)).not.toContain('mcp__session__create_task');
    }
  });

  it('registers prompt-facing aliases next to MCP-prefixed names', () => {
    const defs = getSessionToolProxyDefs();
    const names = defs.map(def => def.name);

    for (const shortName of PI_SESSION_TOOL_SHORT_NAME_ALIASES) {
      expect(names).toContain(`${PI_SESSION_TOOL_PREFIX}${shortName}`);
      expect(names).toContain(shortName);
    }
    expect(names).not.toContain('browser_tool');
    expect(new Set(names).size).toBe(names.length);
  });

  it('gives the short-name alias the same schema as the prefixed tool', () => {
    const defs = getSessionToolProxyDefs();
    const prefixed = defs.find(def => def.name === `${PI_SESSION_TOOL_PREFIX}spawn_session`);
    const alias = defs.find(def => def.name === 'spawn_session');

    expect(prefixed).toBeDefined();
    expect(alias).toBeDefined();
    expect(alias?.inputSchema).toEqual(prefixed?.inputSchema);
    expect(alias?.description).toBe(prefixed?.description);
  });

  it('context-gates source, messaging, GitHub, project, sandbox, and idle Conductor tools for lean Turn-0 budgets', () => {
    const leanNorm = getSessionToolProxyDefs({
      executionSession: { id: 'norm', workMode: 'NORM' },
      hasSources: false,
      hasProjectContext: false,
      hasMessagingChannels: false,
      hasGitHubContext: false,
      hasExploreMode: false,
    }).map(d => d.name);

    for (const omitted of [
      'mcp__session__render_template',
      'mcp__session__project_history',
      'mcp__session__list_messaging_channels',
      'mcp__session__unbind_messaging_channel',
      'mcp__session__github_repository',
      'mcp__session__github_issue',
      'mcp__session__script_sandbox',
      'mcp__session__get_task_results',
      'mcp__session__submit_task_verdict',
      'mcp__session__list_background_tasks',
      'mcp__session__spawn_session',
      'mcp__session__create_task',
    ]) {
      expect(leanNorm).not.toContain(omitted);
    }
    // Keep source setup bootstrap tools registered so first-source creation works in the same turn
    expect(leanNorm).toContain('mcp__session__source_test');
    expect(leanNorm).toContain('mcp__session__source_oauth_trigger');
    expect(leanNorm).toContain('mcp__session__source_credential_prompt');

    // Idle PRO root keeps create_task/run_task/spawn_session/task_help/get_task_results but hides run-phase-only mutation tools
    const idlePro = getSessionToolProxyDefs({
      executionSession: { id: 'pro', workMode: 'PRO' },
      hasSources: false,
      hasProjectContext: false,
      hasMessagingChannels: false,
      hasGitHubContext: false,
      hasExploreMode: false,
    }).map(d => d.name);
    expect(idlePro).toContain('mcp__session__create_task');
    expect(idlePro).toContain('mcp__session__run_task');
    expect(idlePro).toContain('mcp__session__spawn_session');
    expect(idlePro).toContain('mcp__session__task_help');
    expect(idlePro).toContain('mcp__session__get_task_results');
    for (const runOnly of [
      'mcp__session__submit_orchestration_decision',
      'mcp__session__submit_orchestration_patch',
      'mcp__session__submit_task_verdict',
      'mcp__session__control_task_run',
      'mcp__session__submit_task_definition',
    ]) {
      expect(idlePro).not.toContain(runOnly);
    }

    // Draft sessions expose submit_task_definition; bound task sessions expose checkpoint/verdict tools
    const draftPro = getSessionToolProxyDefs({
      executionSession: { id: 'draft', workMode: 'PRO', taskDraft: true },
    }).map(d => d.name);
    expect(draftPro).toContain('mcp__session__submit_task_definition');

    const boundPro = getSessionToolProxyDefs({
      executionSession: { id: 'bound', workMode: 'PRO', taskSlug: 'weekly-review' },
    }).map(d => d.name);
    expect(boundPro).toContain('mcp__session__submit_orchestration_decision');
    expect(boundPro).toContain('mcp__session__submit_orchestration_patch');
    expect(boundPro).toContain('mcp__session__submit_task_verdict');
    expect(boundPro).toContain('mcp__session__control_task_run');
  });
});
