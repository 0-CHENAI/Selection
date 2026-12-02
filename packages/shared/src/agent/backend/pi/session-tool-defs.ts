/**
 * Pi Session Tool Proxy Definitions
 *
 * Thin wrapper around the canonical tool definitions in @craft-agent/session-tools-core.
 * Session tools keep the `mcp__session__` namespace for MCP-style dispatch, plus
 * legacy short-name aliases for exact-name execution of existing calls.
 * Model requests advertise only the canonical name when both are registered.
 */

import {
  getToolDefsAsJsonSchema,
  SESSION_TOOL_NAMES,
  type JsonSchemaToolDef,
} from '@craft-agent/session-tools-core';
import { FEATURE_FLAGS } from '../../../feature-flags.ts';
import { PI_SESSION_TOOL_SHORT_NAME_ALIASES } from './model-visible-tools.ts';
import { complexToolCapability, complexCapabilityError, executionWorkMode, type WorkModeSession } from '../../../sessions/work-mode.ts';
import { taskListAllowed } from '@craft-agent/session-tools-core';

const SOURCE_MANAGEMENT_TOOLS = new Set([
  'source_test',
  'source_oauth_trigger',
  'source_google_oauth_trigger',
  'source_slack_oauth_trigger',
  'source_microsoft_oauth_trigger',
  'source_credential_prompt',
  'render_template',
]);

const MESSAGING_GATEWAY_TOOLS = new Set([
  'list_messaging_channels',
  'unbind_messaging_channel',
]);

const GITHUB_APP_TOOLS = new Set([
  'github_repository',
  'github_issue',
]);

/** Conductor tools only meaningful once a task draft, slug, run, or orchestration exists on the session. */
const ACTIVE_TASK_RUN_TOOLS = new Set([
  'submit_orchestration_decision',
  'submit_orchestration_patch',
  'submit_task_verdict',
  'control_task_run',
  'get_task_results',
  'submit_task_definition',
]);

/** Tools only meaningful in PRO work mode (hidden in NORM conversations). */
const PRO_ONLY_AUXILIARY_TOOLS = new Set([
  'get_task_results',
  'submit_task_verdict',
  'list_background_tasks',
]);

export interface SessionToolProxyFilterOptions {
  executionSession?: WorkModeSession;
  activeSkillGroups?: ReadonlySet<string> | readonly string[];
  includeInactiveActivationGroups?: boolean;
  /** False omits source OAuth/credential/template tools when the workspace has no sources configured. Defaults to true. */
  hasSources?: boolean;
  /** False omits project_history when the session is not bound to a project. Defaults to true. */
  hasProjectContext?: boolean;
  /** False omits Lark/Feishu messaging gateway tools when messaging is inactive. Defaults to true. */
  hasMessagingChannels?: boolean;
  /** False omits GitHub App tools when no Git repo / GitHub context is present. Defaults to true. */
  hasGitHubContext?: boolean;
  /** False omits script_sandbox when not in Explore/Safe permission mode. Defaults to true. */
  hasExploreMode?: boolean;
}

export function sessionHasActiveTaskContext(session?: WorkModeSession): boolean {
  if (!session) return false;
  return Boolean(
    session.taskSlug
    || session.taskRunId
    || session.orchestrationId
    || session.taskDraft,
  );
}

export type SessionToolProxyDef = JsonSchemaToolDef;

export { SESSION_TOOL_NAMES };

export const PI_SESSION_TOOL_PREFIX = 'mcp__session__';

export { PI_SESSION_TOOL_SHORT_NAME_ALIASES } from './model-visible-tools.ts';

export function resolveSessionToolProxyName(toolName: string): string {
  if (toolName.startsWith(PI_SESSION_TOOL_PREFIX)) return toolName;

  const stripped = toolName.startsWith('session__')
    ? toolName.slice('session__'.length)
    : toolName;

  return SESSION_TOOL_NAMES.has(stripped) ? `${PI_SESSION_TOOL_PREFIX}${stripped}` : toolName;
}

export function getSessionToolProxyDefs(options?: SessionToolProxyFilterOptions): SessionToolProxyDef[] {
  const prefixed = getToolDefsAsJsonSchema({
    prefix: PI_SESSION_TOOL_PREFIX,
    includeDeveloperFeedback: FEATURE_FLAGS.developerFeedback,
    activeSkillGroups: options?.activeSkillGroups,
    includeInactiveActivationGroups: options?.includeInactiveActivationGroups,
  });
  const byName = new Map(prefixed.map(def => [def.name, def]));
  const aliases: SessionToolProxyDef[] = [];

  for (const shortName of PI_SESSION_TOOL_SHORT_NAME_ALIASES) {
    if (byName.has(shortName)) continue;
    const source = byName.get(`${PI_SESSION_TOOL_PREFIX}${shortName}`);
    if (source) aliases.push({ ...source, name: shortName });
  }

  const defs = aliases.length > 0 ? [...prefixed, ...aliases] : prefixed;
  if (!options) return defs;
  const isProSession = options.executionSession
    ? executionWorkMode(options.executionSession) === 'PRO'
    : true;
  const hasActiveTask = sessionHasActiveTaskContext(options.executionSession);
  return defs.filter(def => {
    const name = def.name.replace(/^mcp__session__/, '');
    if (options.hasSources === false && SOURCE_MANAGEMENT_TOOLS.has(name)) return false;
    if (options.hasProjectContext === false && name === 'project_history') return false;
    if (options.hasMessagingChannels === false && MESSAGING_GATEWAY_TOOLS.has(name)) return false;
    if (options.hasGitHubContext === false && GITHUB_APP_TOOLS.has(name)) return false;
    if (options.hasExploreMode === false && name === 'script_sandbox') return false;
    if (options.executionSession && !isProSession && PRO_ONLY_AUXILIARY_TOOLS.has(name)) return false;
    if (options.executionSession && isProSession && !hasActiveTask && ACTIVE_TASK_RUN_TOOLS.has(name)) return false;
    if (['submit_task_output', 'submit_task_node_verdict'].includes(name)
      && !(options.executionSession?.taskRunId && options.executionSession.taskNodeId)) return false;
    if (name === 'task_help' && !(options.executionSession?.taskRunId && options.executionSession.taskNodeId)
      && complexCapabilityError(options.executionSession, 'run-workflow')) return false;
    const capability = complexToolCapability(def.name);
    if (capability && (!FEATURE_FLAGS.tasksOrchestrate || complexCapabilityError(options.executionSession, capability))) return false;
    return !def.name.endsWith('update_task_list') || (!!options.executionSession && taskListAllowed(options.executionSession));
  });
}
