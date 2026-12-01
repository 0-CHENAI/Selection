import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  SubmitOrchestrationDecisionSchema,
  SubmitTaskNodeVerdictSchema,
  getSessionToolDefs,
  getToolDefsAsJsonSchema,
  getSessionToolNames,
  getSessionToolRegistry,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
} from './tool-defs.ts';

describe('session tool filtering helpers', () => {
  it('respects developer feedback filtering and keeps names/registry aligned', () => {
    expect(getSessionToolDefs({ includeDeveloperFeedback: false }).map(def => def.name))
      .not.toContain('send_developer_feedback');
    expect(getSessionToolDefs({ includeDeveloperFeedback: true }).map(def => def.name))
      .toContain('send_developer_feedback');

    const names = getSessionToolNames({ includeDeveloperFeedback: false });
    const registry = getSessionToolRegistry({ includeDeveloperFeedback: false });
    for (const name of names) expect(registry.has(name)).toBe(true);
    expect(registry.has('send_developer_feedback')).toBe(false);
  });

  it('classifies developer feedback as a safe-mode mutation', () => {
    expect(getSessionSafeAllowedToolNames({ includeDeveloperFeedback: true }))
      .not.toContain('send_developer_feedback');
    expect(getSessionSafeBlockedToolNames({ includeDeveloperFeedback: true }))
      .toContain('send_developer_feedback');
  });

  it('does not register native Office document tools', () => {
    const names = getSessionToolNames({ includeDeveloperFeedback: false });
    for (const name of [
      'office_document_inspect',
      'office_document_edit',
      'office_document_guide',
      'office_document_preview',
      'office_document_finalize',
    ]) {
      expect(names.has(name)).toBe(false);
    }
  });

  it('hides office activationGroup tools by default and exposes all 4 when office skill group is active', () => {
    const defaultNames = getSessionToolNames();
    const officeTools = [
      'load_workspace_dependencies',
      'document_render',
      'document_convert',
      'document_recalculate',
    ];
    for (const name of officeTools) {
      expect(defaultNames.has(name)).toBe(false);
    }

    const activeNames = getSessionToolNames({ activeSkillGroups: new Set(['office']) });
    for (const name of officeTools) {
      expect(activeNames.has(name)).toBe(true);
    }

    const jsonDefault = getToolDefsAsJsonSchema().map(d => d.name);
    for (const name of officeTools) {
      expect(jsonDefault).not.toContain(name);
    }

    const jsonActive = getToolDefsAsJsonSchema({ activeSkillGroups: new Set(['office']) });
    for (const name of officeTools) {
      const def = jsonActive.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.activationGroup).toBe('office');
    }
  });

  it('never registers removed legacy Office/PPT tools', () => {
    const names = getSessionToolNames({ includeInactiveActivationGroups: true });
    for (const removed of [
      'office_render',
      'office_template',
      'office_template_write',
      'xlsx_recalculate',
      'office_business',
      'ppt_template_create_project',
      'image_generate',
    ]) {
      expect(names.has(removed)).toBe(false);
    }
  });

  it('all canonical session tools declare safeMode metadata', () => {
    for (const def of SESSION_TOOL_DEFS) {
      expect(def.safeMode === 'allow' || def.safeMode === 'block').toBe(true);
    }
  });

  it('keeps safe-mode allow/block sets disjoint', () => {
    const allowed = getSessionSafeAllowedToolNames();
    const blocked = getSessionSafeBlockedToolNames();
    for (const name of allowed) expect(blocked.has(name)).toBe(false);
  });

  it('rejects incomplete fail node verdicts and patch decisions at the tool schema', () => {
    expect(SubmitTaskNodeVerdictSchema.safeParse({ result: 'fail', reason: 'bad' }).success).toBe(false);
    expect(SubmitTaskNodeVerdictSchema.safeParse({
      result: 'fail',
      reason: 'bad',
      evidence: 'proof',
      nodes: ['work'],
    }).success).toBe(true);
    expect(SubmitOrchestrationDecisionSchema.safeParse({
      runId: 'r1',
      checkpointId: 'cp',
      decisionId: 'd1',
      baseRevision: 0,
      action: 'patch',
    }).success).toBe(false);
    expect(SubmitOrchestrationDecisionSchema.safeParse({
      runId: 'r1',
      checkpointId: 'cp',
      decisionId: 'd1',
      baseRevision: 0,
      action: 'patch',
      rationale: 'add a missing branch',
    }).success).toBe(true);
  });

  it('exposes candidate disposition fields and rejects malformed branches before host mutation', () => {
    const decision = { runId: 'r', checkpointId: 'cp', decisionId: 'd', baseRevision: 0, action: 'patch', rationale: 'Preserve the authorized scope' };
    const parse = (value: unknown) => SubmitOrchestrationDecisionSchema.safeParse({ ...decision, researchExpansion: { branchDispositions: [value] } }).success;
    expect(parse({ candidateId: 'candidate', disposition: 'not-adopt', rationale: 'Unsupported' })).toBe(false);
    expect(parse({ candidateId: 'candidate', action: 'not-adopt', reason: 'Unsupported', lineId: 'original' })).toBe(false);
    expect(parse({ candidateId: 'candidate', action: 'not-adopt', reason: 'Unsupported' })).toBe(true);
    expect(parse({ candidateId: 'candidate', action: 'open', reason: 'Investigate' })).toBe(false);
    expect(parse({ candidateId: 'candidate', action: 'open', reason: 'Investigate', lineId: 'alternative', taskRef: 'research-alternative' })).toBe(true);
    const tool = getToolDefsAsJsonSchema().find(def => def.name === 'submit_orchestration_decision');
    expect(JSON.stringify(tool)).toContain('branchDispositions');
    expect(JSON.stringify(tool)).toContain('not-adopt');
  });
});

it('does not expose answer delivery through JSON Schema when disabled', () => {
  expect(getToolDefsAsJsonSchema({ includeAnswerDelivery: false }).map(def => def.name)).not.toContain('submit_answer');
  expect(getToolDefsAsJsonSchema({ includeAnswerDelivery: true }).map(def => def.name)).toContain('submit_answer');
});
