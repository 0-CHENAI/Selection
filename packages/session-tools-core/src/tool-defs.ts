/**
 * Session Tool Definitions — Single Source of Truth
 *
 * Canonical Zod schemas, descriptions, and handler registry for all
 * session-scoped tools. Consumers derive what they need:
 *
 * - Claude SDK  → `.shape` extracts the plain `{ key: z.string() }` literal
 * - MCP / Pi    → `getToolDefsAsJsonSchema()` auto-converts to JSON Schema
 *
 * Adding a new tool: define the schema, description, handler import, and
 * one entry in SESSION_TOOL_DEFS.
 */

import { z } from 'zod';
import { UpdateTaskListSchema, handleUpdateTaskList } from './handlers/update-task-list.ts';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { SessionToolContext } from './context.ts';
import type { ToolResult } from './types.ts';

// Handlers
import { handleCreateTask } from './handlers/create-task.ts';
import { SubmitAnswerSchema, handleSubmitAnswer } from './handlers/submit-answer.ts';
import { handleArtifactVersions } from './handlers/artifact-versions.ts';
import {
  OFFICE_ACTIVATION_GROUP,
  LoadWorkspaceDependenciesSchema,
  DocumentRenderSchema,
  DocumentConvertSchema,
  DocumentRecalculateSchema,
} from './office-tool-contracts.ts';
import {
  LOAD_WORKSPACE_DEPENDENCIES_DESCRIPTION,
  handleLoadWorkspaceDependencies,
} from './handlers/load-workspace-dependencies.ts';
import {
  DOCUMENT_RENDER_DESCRIPTION,
  handleDocumentRender,
} from './handlers/document-render.ts';
import {
  DOCUMENT_CONVERT_DESCRIPTION,
  handleDocumentConvert,
} from './handlers/document-convert.ts';
import {
  DOCUMENT_RECALCULATE_DESCRIPTION,
  handleDocumentRecalculate,
} from './handlers/document-recalculate.ts';
import { GitHubRepositorySchema } from './github-repository-protocol.ts';
import { handleGitHubRepository } from './handlers/github-repository.ts';
import { GitHubIssueSchema, handleGitHubIssue } from './handlers/github-issue.ts';
import { handleSubmitPlan } from './handlers/submit-plan.ts';
import { handleConfigValidate } from './handlers/config-validate.ts';
import { handleSkillInstall, handleSkillInspect } from './handlers/skill-install.ts';
import { handleSkillValidate } from './handlers/skill-validate.ts';
import { handleMermaidValidate } from './handlers/mermaid-validate.ts';
import { handleSourceTest } from './handlers/source-test.ts';
import {
  handleSourceOAuthTrigger,
  handleGoogleOAuthTrigger,
  handleSlackOAuthTrigger,
  handleMicrosoftOAuthTrigger,
} from './handlers/source-oauth.ts';
import { handleCredentialPrompt } from './handlers/credential-prompt.ts';
import { handleUpdatePreferences } from './handlers/update-preferences.ts';
import { handleTransformData } from './handlers/transform-data.ts';
import { handleScriptSandbox } from './handlers/script-sandbox.ts';
import { handleRenderTemplate } from './handlers/render-template.ts';
import { handleSendDeveloperFeedback } from './handlers/send-developer-feedback.ts';
import { handleSetSessionLabels } from './handlers/set-session-labels.ts';
import { handleSetSessionStatus } from './handlers/set-session-status.ts';
import { handleGetSessionInfo } from './handlers/get-session-info.ts';
import { handleProjectHistory } from './handlers/project-history.ts';
import { handleListSessions } from './handlers/list-sessions.ts';
import { handleListBackgroundTasks } from './handlers/list-background-tasks.ts';
import { handleRunTask } from './handlers/run-task.ts';
import { handleGetTaskResults } from './handlers/get-task-results.ts';
import { handleSubmitTaskOutput } from './handlers/submit-task-output.ts';
import { handleSubmitTaskVerdict } from './handlers/submit-task-verdict.ts';
import { handleSubmitOrchestrationPatch } from './handlers/submit-orchestration-patch.ts';
import { handleSubmitOrchestrationDecision } from './handlers/submit-orchestration-decision.ts';
import { handleSubmitTaskNodeVerdict } from './handlers/submit-task-node-verdict.ts';
import { TaskHelpSchema, handleTaskHelp } from './handlers/task-help.ts';
import { ClarifySchema, handleClarify } from './handlers/clarify.ts';
import { handleControlTaskRun } from './handlers/control-task-run.ts';
import { handleSubmitTaskDefinition } from './handlers/submit-task-definition.ts';
import { handleArchiveSession } from './handlers/archive-session.ts';
import { handleSendAgentMessage } from './handlers/send-agent-message.ts';
import { handleListMessagingChannels, handleUnbindMessagingChannel } from './handlers/messaging.ts';

// ============================================================
// Canonical Zod Schemas
// ============================================================

export const SubmitPlanSchema = z.object({
  planPath: z.string().describe('Absolute path to the plan markdown file you wrote'),
});

export const ArtifactVersionsSchema = z.object({
  action: z.enum(['list', 'restore']).describe('List versions or restore one immutable snapshot'),
  path: z.string().optional().describe('Exact file path for list'),
  artifactId: z.string().optional().describe('Managed artifact ID; required for restore'),
  versionId: z.string().optional().describe('Version ID to restore'),
  expectedVersion: z.string().optional().describe('Current version ID from the latest listing; restore fails if it changed'),
});

export const ConfigValidateSchema = z.object({
  target: z.enum(['config', 'sources', 'statuses', 'preferences', 'permissions', 'automations', 'tool-icons', 'all'])
    .describe('Which config file(s) to validate'),
  sourceSlug: z.string().optional().describe('Validate a specific source by slug'),
});

export const SkillInspectSchema = z.object({
  source: z.string().min(1).describe('Public GitHub HTTPS URL or local skill path'),
  ref: z.string().min(1).optional().describe('Git ref; required for ambiguous tree/blob URLs'),
  skillPath: z.string().optional().describe('Relative skill directory; choose from inspection candidates'),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
});
export const SkillInstallSchema = SkillInspectSchema.extend({
  replace: z.boolean().optional().default(false).describe('Only true when the user explicitly requested replacing an existing skill'),
  expectedTargetFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('Required for replacement; fingerprint returned by conflict/inspection'),
});

export const SkillValidateSchema = z.object({
  skillSlug: z.string().describe('The slug of the skill to validate'),
});

export const MermaidValidateSchema = z.object({
  code: z.string().describe('The mermaid diagram code to validate'),
  render: z.boolean().optional().describe('Also attempt to render (catches layout errors)'),
});

export const SourceTestSchema = z.object({
  sourceSlug: z.string().describe('The slug of the source to test'),
  autoEnable: z
    .boolean()
    .optional()
    .describe(
      'Automatically enable and activate the source in the current session on successful validation. Defaults to true. Pass false to keep pure validation behavior.'
    ),
});

export const SourceOAuthTriggerSchema = z.object({
  sourceSlug: z.string().describe('The slug of the source to authenticate'),
});

export const CredentialPromptSchema = z.object({
  sourceSlug: z.string().describe('The slug of the source to authenticate'),
  mode: z.enum(['bearer', 'basic', 'header', 'query', 'multi-header']).describe('Type of credential input'),
  labels: z.object({
    credential: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
  }).optional().describe('Custom field labels'),
  description: z.string().optional().describe('Description shown to user'),
  hint: z.string().optional().describe('Hint about where to find credentials'),
  headerNames: z.array(z.string()).optional().describe('Header names for multi-header auth (e.g., ["DD-API-KEY", "DD-APPLICATION-KEY"])'),
  passwordRequired: z.boolean().optional().describe('For basic auth: whether password is required'),
});

export const CallLlmSchema = z.object({
  prompt: z.string().describe('Instructions for the LLM'),
  attachments: z.array(z.union([
    z.string().describe('Simple file path'),
    z.object({
      path: z.string().describe('File path'),
      startLine: z.number().optional().describe('First line (1-indexed)'),
      endLine: z.number().optional().describe('Last line (1-indexed)'),
    }),
  ])).optional().describe('File paths on disk to attach (max 20). Text is inlined. png/jpg/gif/webp are sent as images only when the model running this call has vision enabled; otherwise the call fails. NOT for inline text — put text in prompt instead. Use {path, startLine, endLine} for large files.'),
  model: z.string().optional().describe('Model ID or short name. Omit to inherit the current session model.'),
  systemPrompt: z.string().optional().describe('Optional system prompt'),
  maxTokens: z.number().optional().describe('Max output tokens (1-64000). Defaults to 4096'),
  temperature: z.number().optional().describe('Sampling temperature 0-1'),
  thinking: z.boolean().optional().describe('Enable extended thinking. Incompatible with outputFormat/outputSchema'),
  thinkingBudget: z.number().optional().describe('Token budget for thinking (1024-100000). Defaults to 10000'),
  outputFormat: z.enum(['summary', 'classification', 'extraction', 'analysis', 'comparison', 'validation']).optional()
    .describe('Predefined output format'),
  outputSchema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string(), z.unknown()),
    required: z.array(z.string()).optional(),
  }).optional().describe('Custom JSON Schema for structured output'),
});

export const UpdatePreferencesSchema = z.object({
  name: z.string().optional().describe("The user's preferred name or how they'd like to be addressed"),
  timezone: z.string().optional().describe("The user's timezone in IANA format (e.g., 'America/New_York', 'Europe/London')"),
  city: z.string().optional().describe("The user's city"),
  region: z.string().optional().describe("The user's state/region/province"),
  country: z.string().optional().describe("The user's country"),
  notes: z.string().optional().describe('Additional notes about the user that would be helpful to remember (preferences, context, etc.). Replaces any existing notes.'),
  includeCoAuthoredBy: z.boolean().optional().describe("Whether to include 'Co-Authored-By: Selection' trailer on git commits. Defaults to true."),
});

export const TransformDataSchema = z.object({
  language: z.enum(['python3', 'node', 'bun']).describe('Script runtime to use'),
  script: z.string().describe('Transform script source code. Receives input file paths as command-line args (sys.argv[1:] or process.argv.slice(2)), last arg is the output file path.'),
  inputFiles: z.array(z.string()).describe('Input file paths relative to session dir (e.g., "long_responses/stripe_txns.txt")'),
  outputFile: z.string().describe('Output file name relative to session data/ dir (e.g., "transactions.json")'),
});

export const ScriptSandboxSchema = z.object({
  language: z.enum(['python3', 'node', 'bun']).describe('Script runtime to use'),
  script: z.string().describe('Inline script source to execute in a sandboxed subprocess.'),
  inputFiles: z.array(z.string()).optional().describe('Optional input file paths relative to the session directory.'),
  stdin: z.string().optional().describe('Optional stdin payload passed to the script process.'),
  timeoutMs: z.number().min(1).max(15000).optional().describe('Optional timeout in milliseconds (default 5000, max 15000).'),
});

export const RenderTemplateSchema = z.object({
  source: z.string().describe('Source slug (e.g., "linear", "gmail")'),
  template: z.string().describe('Template ID (e.g., "issue-detail", "issue-list")'),
  data: z.record(z.string(), z.unknown()).describe('JSON data to render into the template'),
});

export const SendDeveloperFeedbackSchema = z.object({
  message: z.string().describe('The exact markdown feedback shown to the user for approval. Include only details necessary to report the product issue; omit session IDs, credentials, connection details, and unrelated task context.'),
  approvalToken: z.string().optional().describe('Host-issued one-time approval token. Agents must not invent or reuse this value.'),
});

// Browser tool schema (single CLI-like tool for all browser actions)
export const BrowserToolSchema = z.object({
  command: z.union([
    z.string(),
    z.array(z.string()),
  ]).describe('Browser command as a string (e.g., "click @e1") or array (e.g., ["evaluate", "var x = 1; x + 2"]). Array mode preserves semicolons and whitespace in arguments.'),
});

export const SpawnSessionSchema = z.object({
  taskBinding: z.object({ runId: z.string().min(1), nodeId: z.string().min(1) }).optional()
    .describe('Required for 3.0 task delegation, and whenever this root owns an active task run. Start the canonical plan first, then delegate to an already running logical node; results stay bound to its run, revision and attempt.'),
  help: z.boolean().optional().describe('If true, returns available connections, models, and sources instead of creating a session'),
  prompt: z.string().optional().describe('Instructions for the new session (required when not in help mode)'),
  name: z.string().optional().describe('Session name'),
  spawnReason: z.enum(['user-requested', 'automatic']).optional()
    .describe('Use user-requested only when the user explicitly asked to delegate. Autonomous splitting requires automatic.'),
  // Keep the nested qualification contract before the remaining top-level
  // controls. ORDER/Laufry follows JSON-schema property order when composing
  // tool arguments; putting this object last caused trailing role/lifecycle
  // keys to be emitted inside qualification under load. `.passthrough()` keeps
  // Pi's pi-schema validator from rejecting those leftover keys.
  qualification: z.object({
    tracks: z.array(z.object({
      name: z.string().min(1),
      input: z.string().min(1),
      expectedOutput: z.string().min(1),
      evidence: z.string().min(1),
      toolKinds: z.array(z.string().min(1)).min(1),
    })).min(2),
    parallelBenefit: z.string().min(1),
    finalAggregation: z.string().min(1),
  }).passthrough().optional().describe('Required for automatic Swarm V3 spawning: one shared fan-out contract with two independent tool tracks plus a final aggregation contract.'),
  lifecycle: z.enum(['managed', 'detached']).optional()
    .describe('managed (default) participates in parent completion and explicit Swarm stop; detached continues independently.'),
  role: z.enum(['coordinator', 'worker', 'reviewer']).optional()
    .describe('Observation/result ownership role only; it does not grant permissions.'),
  llmConnection: z.string().optional().describe('Connection slug (e.g., "anthropic-api", "codex")'),
  model: z.string().optional().describe('Model ID override. Omit to inherit the current session model.'),
  enabledSourceSlugs: z.array(z.string()).optional().describe('Source slugs to enable in the new session'),
  permissionMode: z.enum(['safe', 'ask', 'allow-all']).optional().describe('Permission mode for the new session'),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional()
    .describe('Reasoning level for the new session. Silently ignored on non-reasoning models (e.g. gpt-4o, gemini-2.5-flash). Omit to inherit the workspace default.'),
  labels: z.array(z.string()).optional().describe('Labels for the new session'),
  workingDirectory: z.string().optional().describe('Working directory for the new session'),
  artifactDelivery: z.object({
    inputs: z.array(z.string()).describe('Project-relative input files; required for non-Git projects.'),
    outputs: z.record(z.string(), z.string()).describe('Named output files with project-relative paths.'),
  }).optional().describe('Declare file work before spawning. The runtime isolates the worker and validates and integrates these outputs before reporting completion. Requires existing write authorization; shell tools require an available native confinement environment.'),
  mode: z.enum(['wait', 'background']).optional()
    .describe('wait: block until the child finishes and return finalText. background (default): return sessionId immediately and notify when done.'),
  timeoutMs: z.number().int().positive().optional()
    .describe('Wait-mode timeout in milliseconds (default 900000, max 1800000). The child keeps running after timeout.'),
  attachments: z.array(z.object({
    path: z.string().describe('Absolute file path on disk'),
    name: z.string().optional().describe('Display name (defaults to file basename)'),
  })).optional().describe('Files to include with the prompt'),
});

// Session self-management tools
export const SetSessionLabelsSchema = z.object({
  sessionId: z.string().optional().describe('Session ID to update. Omit to update the current session.'),
  labels: z.array(z.string()).describe('Labels to set (replaces all existing labels)'),
});

export const SetSessionStatusSchema = z.object({
  sessionId: z.string().optional().describe('Session ID to update. Omit to update the current session.'),
  status: z.string().describe('Status to set (e.g., "todo", "in_progress", "done")'),
});

export const GetSessionInfoSchema = z.object({
  sessionId: z.string().optional().describe('Session ID to query. Omit to get info about the current session.'),
});

export const ArchiveSessionSchema = z.object({
  sessionId: z.string().describe('Session ID to archive or unarchive. Required — you cannot archive your own session.'),
  archived: z.boolean().optional().describe('true to archive (default), false to unarchive.'),
});

export const CreateTaskSchema = z.object({
  requestId: z.string().min(1).max(128).describe('Stable creation identity. Reuse for retries, never for a different plan.'),
  title: z.string().optional().describe('Short task title shown on the board (also drives the slug)'),
  description: z.string().optional().describe('What the task should accomplish — becomes the task goal and the initial node prompt'),
  spec: z.record(z.string(), z.unknown()).optional().describe('Full v3 task spec, exclusive with title/description. Required: title, goal, nodes. acceptance_criteria is one string; constraints and locked_fields are arrays. Unknown fields are rejected. Node ids use lowercase letters/numbers/hyphens. Each node: id, kind (session or verify), prompt, depends_on. Use runner: orchestrate for result-driven work. ${nodes.read.output} resolves only submitted text; ${nodes.read.output.full_text} resolves a declared named output. Include all evidence needed by downstream nodes, or explicit original source paths for independent re-reading. For open-web discovery, omit research and researchRole; use session nodes with WebSearch/WebFetch and a fresh independent verify node. Only enable traceable deep research after local originals exist: research: {line: {id, question, premises}, dimensions: [{id, requirement, required}], sources: [{id, path, ref}]} freezes those authorized files; empty research.sources is rejected. Source-backed nodes use researchRole: researcher, reviewer or reporter and outputs: [{name: research, kind: param, type: json, required: true}]. Native deep-research Skill supplies claim/evidence/review contracts; source-backed research requires host-recorded successful original Read ranges, not summary assertions.'),
  acceptanceCriteria: z.string().optional().describe('Freeform rubric the final result is verified against'),
  sources: z.array(z.string()).optional().describe('Source slugs to enable on the task sessions'),
  skills: z.array(z.string()).optional().describe('Skill slugs applied to dispatched task prompts'),
  llmConnection: z.string().optional().describe('LLM connection slug serving the model'),
  model: z.string().optional().describe('Model ID for the task sessions (current session model when omitted)'),
  workingDirectory: z.string().optional().describe('Working directory for the task sessions'),
  projectId: z.string().optional().describe("Project ID to bind the task to (defaults to the invoking session's project)"),
});

export const RunTaskSchema = z.object({
  requestId: z.string().min(1).max(128).optional().describe('Stable start identity. Reuse after a lost response to avoid a second run.'),
  slug: z.string().optional().describe('Task slug to run. Required unless orchestratorSessionId is set.'),
  orchestratorSessionId: z.string().optional().describe('Orchestrator session id of an existing board task. Used to find the slug when omitted.'),
  params: z.record(z.string(), z.unknown()).optional().describe('Optional task params forwarded to TaskRunner'),
  waitForCompletion: z.boolean().optional().describe('If true, wait until the run reaches a terminal state (default false)'),
});

export const GetTaskResultsSchema = z.object({
  slug: z.string().describe('Task slug to inspect'),
  runId: z.string().optional().describe('Specific run id. Omit to read the latest run.'),
});

export const SubmitTaskOutputSchema = z.object({
  text: z.string().optional().describe('Optional Markdown summary of the node result. Use actual line breaks, not literal backslash-n sequences.'),
  values: z.record(z.string(), z.unknown()).optional().describe('Declared output values keyed by name'),
});

export const SubmitTaskDefinitionSchema = z.object({
  spec: z.record(z.string(), z.unknown()).describe('Complete v3 proposal. Does not create or run a task; the user must confirm it in the editor.'),
});

export const ControlTaskRunSchema = z.object({
  slug: z.string(),
  runId: z.string(),
  action: z.enum(['pause', 'resume', 'stop', 'continue']),
});

// Expose the decision shape before the host transaction. Exact identities and
// atomic line/task bindings remain validated by the canonical research schema.
const ResearchExpansionToolSchema = z.object({
  lines: z.array(z.record(z.string(), z.unknown())).optional(),
  questions: z.array(z.record(z.string(), z.unknown())).optional(),
  branchDispositions: z.array(z.discriminatedUnion('action', [
    z.object({ candidateId: z.string().min(1), action: z.literal('not-adopt'), reason: z.string().trim().min(1) }).strict(),
    z.object({ candidateId: z.string().min(1), action: z.literal('open'), reason: z.string().trim().min(1), lineId: z.string().min(1), taskRef: z.string().min(1) }).strict(),
  ])).optional(),
}).strict().describe('Append independently critiqued alternative-premise lines and compatible shared questions. Record each candidate as {candidateId,action:"not-adopt",reason} without lineId/taskRef, or {candidateId,action:"open",reason,lineId,taskRef} with its exact new line and canonical researcher task. Fact corrections stay on the original line.');

export const SubmitOrchestrationPatchSchema = z.object({
  consumedResults: z.array(z.string()).optional().describe('Stable result event ids consumed by this decision'),
  plannerPhase: z.enum(['active', 'draining']).optional().describe('Keep planning active or propose draining; exhausted is derived by the runtime'),
  changeKind: z.enum(['structure', 'repair', 'research']).optional(),
  researchExpansion: ResearchExpansionToolSchema.optional(),
  runId: z.string().describe('Active run id'),
  decisionId: z.string().describe('Idempotency key for this decision'),
  baseRevision: z.number().int().min(0).describe('Revision this patch is based on'),
  rationale: z.string().describe('Why the graph is changing'),
  add: z.array(z.record(z.string(), z.unknown())).optional().describe('Pending nodes to add'),
  update: z.array(z.record(z.string(), z.unknown())).optional().describe('Pending nodes to update'),
  cancel: z.array(z.string()).optional().describe('Pending node ids to cancel'),
  constraints: z.array(z.string().min(1)).optional().describe('Updated constraints; locked constraints cannot change'),
  decisions: z.array(z.string().min(1)).optional().describe('Updated decisions; locked decisions cannot change'),
  action: z.enum(['continue', 'pause']).optional(),
});

const VerificationCheckSchema = z.object({
  criterion: z.string().trim().min(1).max(1_000).describe('One concrete criterion audited for this final verdict'),
  status: z.enum(['pass', 'fail', 'unknown']),
  evidenceRefs: z.array(z.string().trim().min(1).max(512)).max(16).describe('Bounded current-run evidence references from the verification prompt'),
  note: z.string().trim().min(1).max(2_000).optional(),
}).strict().superRefine((check, ctx) => {
  if (check.status === 'pass' && check.evidenceRefs.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['evidenceRefs'], message: 'A pass check requires at least one current-run evidence reference' });
  }
});

export const SubmitTaskVerdictSchema = z.object({
  result: z.enum(['pass', 'fail']).describe('Verification result'),
  reason: z.string().optional().describe('One-line reason for a fail'),
  nodes: z.array(z.string()).optional().describe('Definition node ids to repair on fail'),
  runId: z.string().optional().describe('Run id when the parent has more than one active run'),
  checks: z.array(VerificationCheckSchema).min(1).max(64).optional().describe('Required for new v3 final verification. Every acceptance item must be pass, fail, or unknown; pass requires current-run evidence.'),
}).strict();

export const SubmitOrchestrationDecisionSchema = z.object({
  consumedResults: z.array(z.string()).optional().describe('Result event ids consumed; defaults to exactly the checkpoint events'),
  plannerPhase: z.enum(['active', 'draining']).optional(),
  changeKind: z.enum(['structure', 'repair', 'research']).optional(),
  researchExpansion: ResearchExpansionToolSchema.optional(),
  runId: z.string().describe('Active run id'),
  checkpointId: z.string().describe('Exact opaque coordinatorGate.checkpointId from the current host checkpoint. Copy it verbatim; reason names such as first-schedule or node-failed are NOT checkpoint IDs. Never infer or reuse an old ID.'),
  decisionId: z.string().describe('Idempotency key for this decision'),
  baseRevision: z.number().int().min(0).describe('Revision this decision is based on'),
  action: z.enum(['continue', 'patch', 'pause', 'retry']).describe('continue the graph, patch pending nodes, pause for review, or retry failed/invalid nodes and affected dependents after workers settle; unrelated successful work is preserved'),
  rationale: z.string().optional().describe('Required when action is patch or retry'),
  add: z.array(z.record(z.string(), z.unknown())).optional().describe('Pending nodes to add'),
  update: z.array(z.record(z.string(), z.unknown())).optional().describe('Pending nodes to update'),
  cancel: z.array(z.string()).optional().describe('Pending node ids to cancel'),
  constraints: z.array(z.string().min(1)).optional().describe('Updated constraints; locked constraints cannot change'),
  decisions: z.array(z.string().min(1)).optional().describe('Updated decisions; locked decisions cannot change'),
}).superRefine((value, ctx) => {
  if (['patch', 'retry'].includes(value.action) && !value.rationale?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['rationale'], message: `${value.action} requires a rationale` });
  }
});

export const SubmitTaskNodeVerdictSchema = z.object({
  result: z.enum(['pass', 'fail']).describe('Node verification result'),
  reason: z.string().optional().describe('Required on fail'),
  nodes: z.array(z.string()).optional().describe('Definition node ids to rework on fail'),
  evidence: z.string().optional().describe('Required evidence summary on fail'),
  nodeId: z.string().optional().describe('Definition or instance id when not implied by the session'),
}).superRefine((value, ctx) => {
  if (value.result !== 'fail') return;
  if (!value.reason?.trim()) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'fail verdict requires a reason' });
  if (!value.evidence?.trim()) ctx.addIssue({ code: 'custom', path: ['evidence'], message: 'fail verdict requires evidence' });
  if (!value.nodes?.length) ctx.addIssue({ code: 'custom', path: ['nodes'], message: 'fail verdict requires nodes to rework' });
});

export const ListSessionsSchema = z.object({
  status: z.string().optional().describe('Filter by status'),
  label: z.string().optional().describe('Filter by label'),
  search: z.string().optional().describe('Substring match on session name'),
  sortBy: z.enum(['recent', 'name', 'status']).optional().describe('Sort order (default: recent)'),
  limit: z.number().optional().describe('Max sessions to return (default 20, max 100)'),
  offset: z.number().optional().describe('Skip first N results (for pagination)'),
});

export const ListBackgroundTasksSchema = z.object({
  sessionId: z.string().optional().describe('Session ID to query. Omit to list background tasks for the current session.'),
});

// Inter-session messaging
export const SendAgentMessageSchema = z.object({
  sessionId: z.string().describe('Target session ID to send the message to'),
  message: z.string().describe('The message to send to the target session'),
  attachments: z.array(z.object({
    path: z.string().describe('Absolute file path on disk'),
    name: z.string().optional().describe('Display name (defaults to file basename)'),
  })).optional().describe('Files to include with the message'),
});

export const ListMessagingChannelsSchema = z.object({
  sessionId: z.string().optional().describe('Session ID to list bindings for. Defaults to current session.'),
});

export const UnbindMessagingChannelSchema = z.object({
  platform: z.enum(['lark']).optional().describe('Platform to unbind. If omitted, unbinds all.'),
});

// ============================================================
// Canonical Tool Descriptions (base — no DOC_REFS)
// ============================================================

export const TOOL_DESCRIPTIONS = {
  SubmitPlan: `Submit a written markdown plan file for user review. Execution pauses immediately after this call; include no trailing text or tool calls.`,

  config_validate: `Validate Selection config files (target: config, sources, statuses, preferences, permissions, automations, tool-icons, or all) after editing.`,

  skill_validate: `Validate a workspace skill's slug, SKILL.md frontmatter (name, description), body content, and icon.`,

  mermaid_validate: `Validate Mermaid diagram syntax (and optionally layout render) before outputting complex diagrams.`,

  source_test: `Validate config/icons, test reachability/auth, and (by default, autoEnable=true) enable and activate a workspace source in this session.`,

  source_oauth_trigger: `Start OAuth 2.0 + PKCE authentication for an MCP source (authType: 'oauth'). Execution pauses while OAuth completes.`,

  source_google_oauth_trigger: `Start Google OAuth for a Google API source (Gmail, Calendar, Drive, Docs, Sheets, YouTube, Search Console). Execution pauses while OAuth completes.`,

  source_slack_oauth_trigger: `Start Slack OAuth for a Slack API source. Execution pauses while OAuth completes.`,

  source_microsoft_oauth_trigger: `Start Microsoft OAuth for a Microsoft API source (Outlook, Calendar, OneDrive, Teams, SharePoint). Execution pauses while OAuth completes.`,

  source_credential_prompt: `Prompt the user for non-OAuth source credentials (mode: bearer, basic, header, query, or multi-header). Execution pauses for user input.`,

  update_user_preferences: `Update confirmed user preferences (name, timezone, location, notes, includeCoAuthoredBy). Only save confirmed details.`,

  transform_data: `Run an isolated Python/Node/Bun script (30s timeout, no API keys) on session inputFiles to write structured JSON/HTML/PDF/PNG under session data/ for datatable, spreadsheet, or preview blocks. Input paths are argv[1:-1], output path is argv[-1].`,

  script_sandbox: `Run a short isolated Python/Node/Bun diagnostic snippet (no network/credentials, writes restricted to session dir, max 15s) when Explore-mode Bash blocks inline scripts.`,

  render_template: `Render a source's Mustache HTML template (listed in its guide.md) with JSON data to session data/ for html-preview.`,

  browser_tool: `Run in-app browser actions via CLI command string (semicolon-batchable) or raw argument array (recommended for semicolons/newlines). Read browser-tools.md before first call; use --help for subcommands (open, navigate, snapshot, click, fill, screenshot, close/release/hide).`,

  call_llm: `Invoke a secondary LLM for focused, tool-free subtasks (batch summarization, classification, extraction, structured JSON). Omit model to inherit the current session model. Put text in prompt; use attachments only for disk file paths (images require a vision-capable model; use {path, startLine, endLine} for large files).`,

  spawn_session: `Create an independent child session. Default: do the work in this session. When Swarm is OFF, spawn only on explicit user request (spawnReason="user-requested"). When Swarm is ON, autonomous splitting follows the Swarm V3 contract: pass spawnReason="automatic" and a qualification object (tracks>=2 with name/input/expectedOutput/evidence/toolKinds, parallelBenefit, finalAggregation) — not a phrase in name or prompt — and pass the same object on every worker call (no single-track qualification). Max 3 live children/parent, depth 2, 12 live nodes. mode: "background" (default, notifies on finish) or "wait". Call help=true only to pick another connection/model; omitted model/connection inherit. Attachments accept disk paths only.`,

  send_developer_feedback: `Send user-approved product feedback to the Selection team. Only call on explicit user request; omit session IDs, credentials, and unrelated context.`,

  set_session_labels: `Replace all labels on the current session (or explicit sessionId). Pass [] to clear.`,

  set_session_status: `Set status on the current session (or explicit sessionId), e.g. "in_progress" or "needs-review". Never set closed statuses ("done"/"cancelled") — those are user-only and rejected.`,

  archive_session: `Archive or unarchive another workspace session by explicit sessionId (cannot target own session; does not delete).`,

  create_task: `Create the canonical V3 Conductor task plan on this PRO root with a stable requestId (full spec, or title/description for single-node). Creation never runs it; explain the plan then call run_task.`,

  run_task: `Start the saved canonical plan on this PRO root with a stable requestId. For source-backed research, call document_index on native PDF/DOCX/XLSX/PPTX originals first. Returns immediately; acknowledge and end the turn without polling.`,

  control_task_run: `Pause, resume, stop, or continue an active Conductor run when explicitly requested by the user.`,

  submit_task_definition: `Submit a structured v3 task proposal in editor sessions (validates an unsaved draft; never runs a task).`,

  get_task_results: `Read a Conductor run's verdict, typed outputs, artifacts, revisions, and per-node state from disk by slug (optional runId; defaults to latest).`,

  submit_task_output: `Submit declared structured outputs for the current Conductor node (required when outputs are declared; optional Markdown text with real newlines).`,

  submit_task_verdict: `Submit the final Conductor verification verdict (pass/fail) with bounded checks and host-formatted evidenceRefs. Parent chat text is not a verdict.`,

  submit_orchestration_patch: `Patch pending nodes of an active orchestrate run (requires runId, decisionId, baseRevision, rationale). Cannot modify running/finished nodes or permissions.`,

  submit_orchestration_decision: `Release a v3 coordinator checkpoint (requires runId, checkpointId, decisionId, baseRevision; action: continue, patch, pause, or retry).`,

  submit_task_node_verdict: `Submit a pass/fail verdict for a verify/judge Conductor node (fail requires reason, evidence, and completed producing nodes to rework). Does not replace submit_task_output.`,

  get_session_info: `Get metadata (labels, status, permission mode, projectId, workingDirectory) for the current session or an explicit sessionId.`,

  list_sessions: `List workspace sessions with filters (status, label, search; default limit 20). Use get_session_info for details.`,

  list_background_tasks: `List tracked background child sessions and tasks (running, completed, failed, stopped, orphaned) from the main-process registry. Authoritative for status checks.`,

  send_agent_message: `Send a message to another session by sessionId (delivers with your sessionId so the target can reply).`,

  list_messaging_channels: `List external chat channels (e.g. Lark/Feishu) bound to this session.`,

  unbind_messaging_channel: `Disconnect an external messaging channel from this session.`,
} as const;

// ============================================================
// Tool Definition Type
// ============================================================

/** Handler function signature for session tools. */
export type SessionToolHandler = (ctx: SessionToolContext, args: any) => Promise<ToolResult>;

/** Where a session tool is executed. */
export type SessionToolExecutionMode = 'registry' | 'backend';

/** Safe/Explore mode behavior for a session tool. */
export type SessionToolSafeMode = 'allow' | 'block';

/** Optional on-demand skill activation group for a session tool. */
export type SessionToolActivationGroup = typeof OFFICE_ACTIVATION_GROUP;

interface SessionToolDefBase {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  /** Whether this tool is allowed in Explore/Safe mode. */
  safeMode: SessionToolSafeMode;
  /** Whether this tool only reads data (no side effects). Enables parallel execution in backends that support it. */
  readOnly?: boolean;
  /** When set, this tool is hidden (0 tokens) until the matching skill group is activated. */
  activationGroup?: SessionToolActivationGroup;
}

/** Tool executed from the canonical registry (requires a concrete handler). */
export interface RegistrySessionToolDef extends SessionToolDefBase {
  executionMode: 'registry';
  handler: SessionToolHandler;
}

/** Tool executed by backend-specific adapters (Pi/Claude/session-mcp-server). */
export interface BackendSessionToolDef extends SessionToolDefBase {
  executionMode: 'backend';
  handler: null;
}

/** A single session tool definition combining name, description, schema, mode, and handler. */
export type SessionToolDef = RegistrySessionToolDef | BackendSessionToolDef;

// ============================================================
// Canonical Tool Registry
// ============================================================

export const SESSION_TOOL_DEFS: SessionToolDef[] = [
  { name: 'update_task_list', description: 'Replace the flat conversation Task List for multi-goal requests (preserve IDs, at most one in_progress, confirm outcome before completed; skip simple requests). Records progress only; never creates workflows.', inputSchema: UpdateTaskListSchema, executionMode: 'registry', safeMode: 'allow', readOnly: false, handler: handleUpdateTaskList },
  { name: 'artifact_versions', description: 'List saved versions of a managed file, or restore a selected version (requires artifactId, versionId, expectedVersion). Never copy snapshot files via shell.', inputSchema: ArtifactVersionsSchema, executionMode: 'registry', safeMode: 'allow', readOnly: false, handler: handleArtifactVersions },
  { name: 'load_workspace_dependencies', description: LOAD_WORKSPACE_DEPENDENCIES_DESCRIPTION, inputSchema: LoadWorkspaceDependenciesSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, activationGroup: OFFICE_ACTIVATION_GROUP, handler: handleLoadWorkspaceDependencies },
  { name: 'document_render', description: DOCUMENT_RENDER_DESCRIPTION, inputSchema: DocumentRenderSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, activationGroup: OFFICE_ACTIVATION_GROUP, handler: handleDocumentRender },
  { name: 'document_convert', description: DOCUMENT_CONVERT_DESCRIPTION, inputSchema: DocumentConvertSchema, executionMode: 'registry', safeMode: 'block', readOnly: false, activationGroup: OFFICE_ACTIVATION_GROUP, handler: handleDocumentConvert },
  { name: 'document_recalculate', description: DOCUMENT_RECALCULATE_DESCRIPTION, inputSchema: DocumentRecalculateSchema, executionMode: 'registry', safeMode: 'block', readOnly: false, activationGroup: OFFICE_ACTIVATION_GROUP, handler: handleDocumentRecalculate },
  { name: 'submit_answer', description: 'Deliver the complete final Markdown answer to the user. Include all explanation and verification results; correct superseded claims. File cards are generated automatically from changed files in supported formats. When a delivered file changes, include artifactVersionTitle: a specific change description of at most 30 characters. Call alone, after all work, and stop after success. For a large HTML/SVG file already written to disk, submit a short Markdown link and checks instead of inlining the whole file. Never just refer to an earlier explanation.', inputSchema: SubmitAnswerSchema, executionMode: 'registry', safeMode: 'allow', readOnly: false, handler: handleSubmitAnswer },
  { name: 'submit_task_definition', description: TOOL_DESCRIPTIONS.submit_task_definition, inputSchema: SubmitTaskDefinitionSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitTaskDefinition },
  { name: 'SubmitPlan', description: TOOL_DESCRIPTIONS.SubmitPlan, inputSchema: SubmitPlanSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitPlan },
  { name: 'clarify', description: 'Pause for a clarification card only on critical ambiguity (questions[] or single question; max 3 normal + 1 critical=true). On skip, state assumptions in next reply. Not for final answer or SubmitPlan.', inputSchema: ClarifySchema, executionMode: 'registry', safeMode: 'allow', handler: handleClarify },
  { name: 'config_validate', description: TOOL_DESCRIPTIONS.config_validate, inputSchema: ConfigValidateSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleConfigValidate },
  { name: 'skill_inspect', description: 'Inspect a public GitHub or local skill without installing. Returns candidates, static validation and conflicts. Use for compatibility questions. Runtime scripts are not executed.', inputSchema: SkillInspectSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleSkillInspect },
  { name: 'skill_install', description: 'Install a public GitHub or local skill into this workspace. One call snapshots, validates, publishes and confirms loading. Use for explicit installation requests instead of WebFetch/Bash. Never replace without user intent and expectedTargetFingerprint. Do not run skill_validate afterward; installation already validates the exact content. Runtime dependencies are not tested.', inputSchema: SkillInstallSchema, executionMode: 'registry', safeMode: 'block', readOnly: false, handler: handleSkillInstall },
  { name: 'skill_validate', description: TOOL_DESCRIPTIONS.skill_validate, inputSchema: SkillValidateSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleSkillValidate },
  { name: 'github_repository', description: 'Use the connected GitHub App to commit staged changes locally, publish the current branch without force, or open a same-repository pull request. Commit does not push. Push and create_pr require explicit user intent.', inputSchema: GitHubRepositorySchema, executionMode: 'registry', safeMode: 'block', readOnly: false, handler: handleGitHubRepository },
  { name: 'github_issue', description: 'Create, comment on, or close a GitHub issue as the connected GitHub App. Always use this tool for these actions. If unavailable, direct the user to Settings → External connections.', inputSchema: GitHubIssueSchema, executionMode: 'registry', safeMode: 'block', readOnly: false, handler: handleGitHubIssue },
  { name: 'mermaid_validate', description: TOOL_DESCRIPTIONS.mermaid_validate, inputSchema: MermaidValidateSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleMermaidValidate },
  { name: 'source_test', description: TOOL_DESCRIPTIONS.source_test, inputSchema: SourceTestSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSourceTest },
  { name: 'source_oauth_trigger', description: TOOL_DESCRIPTIONS.source_oauth_trigger, inputSchema: SourceOAuthTriggerSchema, executionMode: 'registry', safeMode: 'block', handler: handleSourceOAuthTrigger },
  { name: 'source_google_oauth_trigger', description: TOOL_DESCRIPTIONS.source_google_oauth_trigger, inputSchema: SourceOAuthTriggerSchema, executionMode: 'registry', safeMode: 'block', handler: handleGoogleOAuthTrigger },
  { name: 'source_slack_oauth_trigger', description: TOOL_DESCRIPTIONS.source_slack_oauth_trigger, inputSchema: SourceOAuthTriggerSchema, executionMode: 'registry', safeMode: 'block', handler: handleSlackOAuthTrigger },
  { name: 'source_microsoft_oauth_trigger', description: TOOL_DESCRIPTIONS.source_microsoft_oauth_trigger, inputSchema: SourceOAuthTriggerSchema, executionMode: 'registry', safeMode: 'block', handler: handleMicrosoftOAuthTrigger },
  { name: 'source_credential_prompt', description: TOOL_DESCRIPTIONS.source_credential_prompt, inputSchema: CredentialPromptSchema, executionMode: 'registry', safeMode: 'block', handler: handleCredentialPrompt },
  { name: 'update_user_preferences', description: TOOL_DESCRIPTIONS.update_user_preferences, inputSchema: UpdatePreferencesSchema, executionMode: 'registry', safeMode: 'block', handler: handleUpdatePreferences },
  { name: 'transform_data', description: TOOL_DESCRIPTIONS.transform_data, inputSchema: TransformDataSchema, executionMode: 'registry', safeMode: 'allow', handler: handleTransformData },
  { name: 'script_sandbox', description: TOOL_DESCRIPTIONS.script_sandbox, inputSchema: ScriptSandboxSchema, executionMode: 'registry', safeMode: 'allow', handler: handleScriptSandbox },
  { name: 'render_template', description: TOOL_DESCRIPTIONS.render_template, inputSchema: RenderTemplateSchema, executionMode: 'registry', safeMode: 'allow', handler: handleRenderTemplate },
  { name: 'send_developer_feedback', description: TOOL_DESCRIPTIONS.send_developer_feedback, inputSchema: SendDeveloperFeedbackSchema, executionMode: 'registry', safeMode: 'block', handler: handleSendDeveloperFeedback },
  { name: 'call_llm', description: TOOL_DESCRIPTIONS.call_llm, inputSchema: CallLlmSchema, executionMode: 'backend', safeMode: 'allow', readOnly: true, handler: null },
  { name: 'spawn_session', description: TOOL_DESCRIPTIONS.spawn_session, inputSchema: SpawnSessionSchema, executionMode: 'backend', safeMode: 'block', handler: null },
  // Browser tool (backend-specific — requires BrowserPaneManager in Electron)
  // Single CLI-like tool that handles all browser actions via command string.
  { name: 'browser_tool', description: TOOL_DESCRIPTIONS.browser_tool, inputSchema: BrowserToolSchema, executionMode: 'backend', safeMode: 'allow', handler: null },
  // Session self-management tools (registry — use context callbacks to reach SessionManager)
  { name: 'set_session_labels', description: TOOL_DESCRIPTIONS.set_session_labels, inputSchema: SetSessionLabelsSchema, executionMode: 'registry', safeMode: 'block', handler: handleSetSessionLabels },
  { name: 'set_session_status', description: TOOL_DESCRIPTIONS.set_session_status, inputSchema: SetSessionStatusSchema, executionMode: 'registry', safeMode: 'block', handler: handleSetSessionStatus },
  { name: 'archive_session', description: TOOL_DESCRIPTIONS.archive_session, inputSchema: ArchiveSessionSchema, executionMode: 'registry', safeMode: 'block', handler: handleArchiveSession },
  { name: 'create_task', description: TOOL_DESCRIPTIONS.create_task, inputSchema: CreateTaskSchema, executionMode: 'registry', safeMode: 'allow', handler: handleCreateTask },
  { name: 'run_task', description: TOOL_DESCRIPTIONS.run_task, inputSchema: RunTaskSchema, executionMode: 'registry', safeMode: 'allow', handler: handleRunTask },
  { name: 'get_task_results', description: TOOL_DESCRIPTIONS.get_task_results, inputSchema: GetTaskResultsSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleGetTaskResults },
  { name: 'submit_task_output', description: TOOL_DESCRIPTIONS.submit_task_output, inputSchema: SubmitTaskOutputSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitTaskOutput },
  { name: 'submit_task_verdict', description: TOOL_DESCRIPTIONS.submit_task_verdict, inputSchema: SubmitTaskVerdictSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitTaskVerdict },
  { name: 'submit_orchestration_patch', description: TOOL_DESCRIPTIONS.submit_orchestration_patch, inputSchema: SubmitOrchestrationPatchSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitOrchestrationPatch },
  { name: 'submit_orchestration_decision', description: TOOL_DESCRIPTIONS.submit_orchestration_decision, inputSchema: SubmitOrchestrationDecisionSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitOrchestrationDecision },
  { name: 'submit_task_node_verdict', description: TOOL_DESCRIPTIONS.submit_task_node_verdict, inputSchema: SubmitTaskNodeVerdictSchema, executionMode: 'registry', safeMode: 'allow', handler: handleSubmitTaskNodeVerdict },
  { name: 'task_help', description: 'Coordinator-first help between a bound Conductor worker and its PRO root. Call alone while waiting; on needs-user the root calls clarify rather than free text.', inputSchema: TaskHelpSchema, executionMode: 'registry', safeMode: 'allow', handler: handleTaskHelp },
  { name: 'control_task_run', description: TOOL_DESCRIPTIONS.control_task_run, inputSchema: ControlTaskRunSchema, executionMode: 'registry', safeMode: 'block', handler: handleControlTaskRun },
  { name: 'get_session_info', description: TOOL_DESCRIPTIONS.get_session_info, inputSchema: GetSessionInfoSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleGetSessionInfo },
  { name: 'project_history', description: 'On-demand literal search and exact-version expansion over earlier sessions in this user-authorized project. Never use as routine preflight in a fresh chat.', inputSchema: z.object({ query: z.string().trim().min(1).optional(), sessionId: z.string().optional(), messageId: z.string().optional(), expectedVersion: z.string().optional(), offset: z.number().int().nonnegative().optional() }).strict(), executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleProjectHistory },
  { name: 'list_sessions', description: TOOL_DESCRIPTIONS.list_sessions, inputSchema: ListSessionsSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleListSessions },
  { name: 'list_background_tasks', description: TOOL_DESCRIPTIONS.list_background_tasks, inputSchema: ListBackgroundTasksSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleListBackgroundTasks },
  // Inter-session messaging
  { name: 'send_agent_message', description: TOOL_DESCRIPTIONS.send_agent_message, inputSchema: SendAgentMessageSchema, executionMode: 'registry', safeMode: 'block', handler: handleSendAgentMessage },
  // Messaging gateway tools
  { name: 'list_messaging_channels', description: TOOL_DESCRIPTIONS.list_messaging_channels, inputSchema: ListMessagingChannelsSchema, executionMode: 'registry', safeMode: 'allow', readOnly: true, handler: handleListMessagingChannels },
  { name: 'unbind_messaging_channel', description: TOOL_DESCRIPTIONS.unbind_messaging_channel, inputSchema: UnbindMessagingChannelSchema, executionMode: 'registry', safeMode: 'block', handler: handleUnbindMessagingChannel },
];

export interface SessionToolFilterOptions {
  /** Include the experimental send_developer_feedback tool. */
  includeDeveloperFeedback?: boolean;
  includeAnswerDelivery?: boolean;
  /** Active on-demand skill groups (e.g. `new Set(['office'])`). Tools with `activationGroup` are hidden until active. */
  activeSkillGroups?: ReadonlySet<string> | readonly string[];
  /** Include all on-demand activation groups regardless of `activeSkillGroups` (for registries controlling visibility separately). */
  includeInactiveActivationGroups?: boolean;
}

/**
 * Return session tools with optional feature filtering.
 *
 * Callers should use this helper instead of filtering ad hoc so tool visibility
 * stays consistent across Pi and session-mcp-server backends.
 */
export function getSessionToolDefs(options?: SessionToolFilterOptions): SessionToolDef[] {
  const includeDeveloperFeedback = options?.includeDeveloperFeedback ?? true;
  const includeInactive = options?.includeInactiveActivationGroups === true;
  const activeGroups = options?.activeSkillGroups
    ? (options.activeSkillGroups instanceof Set ? options.activeSkillGroups : new Set(options.activeSkillGroups))
    : undefined;

  return SESSION_TOOL_DEFS.filter(def => {
    if (def.name === 'submit_answer' && options?.includeAnswerDelivery === false) return false;
    if (!includeDeveloperFeedback && def.name === 'send_developer_feedback') {
      return false;
    }
    if (def.activationGroup && !includeInactive && !activeGroups?.has(def.activationGroup)) {
      return false;
    }
    return true;
  });
}

/**
 * Build a name->definition registry with optional feature filtering.
 */
export function getSessionToolRegistry(options?: SessionToolFilterOptions): Map<string, SessionToolDef> {
  return new Map(getSessionToolDefs(options).map(def => [def.name, def]));
}

/**
 * Return session tool names with optional feature filtering.
 */
export function getSessionToolNames(options?: SessionToolFilterOptions): Set<string> {
  return new Set(getSessionToolDefs(options).map(def => def.name));
}

/**
 * Return backend-executed tool names with optional feature filtering.
 */
export function getSessionBackendToolNames(options?: SessionToolFilterOptions): Set<string> {
  return new Set(getSessionToolDefs(options).filter(d => d.executionMode === 'backend').map(d => d.name));
}

/**
 * Return registry-executed tool names with optional feature filtering.
 */
export function getSessionRegistryToolNames(options?: SessionToolFilterOptions): Set<string> {
  return new Set(getSessionToolDefs(options).filter(d => d.executionMode === 'registry').map(d => d.name));
}

export interface SessionToolNameOptions extends SessionToolFilterOptions {
  /** Optional name prefix for consumers (e.g. 'mcp__session__'). */
  prefix?: string;
}

/**
 * Return session tool names that are allowed in Explore/Safe mode.
 */
export function getSessionSafeAllowedToolNames(options?: SessionToolNameOptions): Set<string> {
  const prefix = options?.prefix ?? '';
  return new Set(
    getSessionToolDefs(options)
      .filter(def => def.safeMode === 'allow')
      .map(def => `${prefix}${def.name}`)
  );
}

/**
 * Return session tool names that are blocked in Explore/Safe mode.
 */
export function getSessionSafeBlockedToolNames(options?: SessionToolNameOptions): Set<string> {
  const prefix = options?.prefix ?? '';
  return new Set(
    getSessionToolDefs(options)
      .filter(def => def.safeMode === 'block')
      .map(def => `${prefix}${def.name}`)
  );
}

// ============================================================
// Derived Lookups
// ============================================================

/** Set of session tool names for quick membership checks. */
export const SESSION_TOOL_NAMES = new Set(SESSION_TOOL_DEFS.map(d => d.name));

/** Session tool names that must be handled by backend-specific adapters (Pi/Claude/session-mcp-server). */
export const SESSION_BACKEND_TOOL_NAMES = new Set(
  SESSION_TOOL_DEFS.filter(d => d.executionMode === 'backend').map(d => d.name)
);

/** Session tool names that are always executable from the canonical registry. */
export const SESSION_REGISTRY_TOOL_NAMES = new Set(
  SESSION_TOOL_DEFS.filter(d => d.executionMode === 'registry').map(d => d.name)
);

/** Session tool names allowed in Explore/Safe mode (unfiltered canonical set). */
export const SESSION_SAFE_ALLOWED_TOOL_NAMES = new Set(
  SESSION_TOOL_DEFS.filter(d => d.safeMode === 'allow').map(d => d.name)
);

/** Session tool names blocked in Explore/Safe mode (unfiltered canonical set). */
export const SESSION_SAFE_BLOCKED_TOOL_NAMES = new Set(
  SESSION_TOOL_DEFS.filter(d => d.safeMode === 'block').map(d => d.name)
);

/** Map from tool name → definition for O(1) lookup. */
export const SESSION_TOOL_REGISTRY = new Map(SESSION_TOOL_DEFS.map(d => [d.name, d]));

// ============================================================
// JSON Schema Converter (for MCP / Pi consumers)
// ============================================================

export interface JsonSchemaToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint: true };
  activationGroup?: SessionToolActivationGroup;
}

/**
 * Convert session tool definitions to JSON Schema format.
 *
 * @param opts.prefix - Optional prefix for tool names (e.g., 'mcp__session__' for Pi)
 * @param opts.includeDeveloperFeedback - Include experimental feedback tool in output
 * @returns Array of tool definitions with JSON Schema inputSchema
 */
export function getToolDefsAsJsonSchema(opts?: {
  prefix?: string;
  includeDeveloperFeedback?: boolean;
  includeAnswerDelivery?: boolean;
  activeSkillGroups?: ReadonlySet<string> | readonly string[];
  includeInactiveActivationGroups?: boolean;
}): JsonSchemaToolDef[] {
  const prefix = opts?.prefix || '';
  const defs = getSessionToolDefs({
    includeDeveloperFeedback: opts?.includeDeveloperFeedback,
    includeAnswerDelivery: opts?.includeAnswerDelivery,
    activeSkillGroups: opts?.activeSkillGroups,
    includeInactiveActivationGroups: opts?.includeInactiveActivationGroups,
  });

  return defs.map(def => {
    // Explicit `as any` avoids TS2589 ("type instantiation is excessively deep")
    // caused by zodToJsonSchema inferring deep generic chains from union schemas.
    const jsonSchema = zodToJsonSchema(def.inputSchema as any, { $refStrategy: 'none' }) as Record<string, unknown>;
    if (!jsonSchema.type && Array.isArray(jsonSchema.anyOf) && jsonSchema.anyOf.length > 0
      && jsonSchema.anyOf.every(branch => branch?.type === 'object')) {
      jsonSchema.type = 'object';
    }
    // Strip metadata not needed by MCP/Pi consumers
    delete jsonSchema.$schema;
    delete jsonSchema.additionalProperties;
    return {
      name: prefix + def.name,
      description: def.description,
      inputSchema: jsonSchema,
      ...(def.readOnly ? { annotations: { readOnlyHint: true as const } } : {}),
      ...(def.activationGroup ? { activationGroup: def.activationGroup } : {}),
    };
  });
}
