/**
 * Session Tools Core
 *
 * Shared utilities for session-scoped tools used by both
 * Claude (in-process) and Codex (subprocess) implementations.
 *
 * @packageDocumentation
 */

// Types
export { UpdateTaskListSchema, TaskListItemSchema, taskListAllowed } from './handlers/update-task-list.ts';
export type { ClarificationAsk, ClarificationGate, ClarificationOption, ClarificationQuestion } from './clarification.ts';
export { normalizeClarificationAsk } from './clarification.ts';
export type { TaskListItem } from './handlers/update-task-list.ts';
export {
  OFFICE_ACTIVATION_GROUP,
  OFFICE_TOOL_NAMES,
  OFFICE_ACTIVATION_TOOL_NAMES,
  DOCUMENT_RENDER_MIN_DPI,
  DOCUMENT_RENDER_MAX_DPI,
  DOCUMENT_RENDER_DEFAULT_DPI,
  DOCUMENT_RENDER_MIN_IMAGES,
  DOCUMENT_RENDER_MAX_IMAGES,
  DOCUMENT_RENDER_DEFAULT_MAX_IMAGES,
  LoadWorkspaceDependenciesSchema,
  DocumentRenderSchema,
  DocumentConvertSchema,
  DocumentRecalculateSchema,
} from './office-tool-contracts.ts';
export type {
  OfficeActivationToolName,
  OfficeStructuralIssueSeverity,
  OfficeStructuralIssue,
  LoadWorkspaceDependenciesInput,
  LoadWorkspaceDependenciesArgs,
  LoadWorkspaceDependenciesResult,
  DocumentRenderInput,
  DocumentRenderArgs,
  DocumentRenderImageItem,
  DocumentRenderResult,
  DocumentConvertInput,
  DocumentConvertArgs,
  DocumentConvertResult,
  DocumentRecalculateInput,
  DocumentRecalculateArgs,
  DocumentRecalculateFormulaError,
  DocumentRecalculateResult,
  OfficeToolHandlers,
} from './office-tool-contracts.ts';
export {
  handleLoadWorkspaceDependencies,
  LOAD_WORKSPACE_DEPENDENCIES_DESCRIPTION,
  DEFAULT_LOAD_WORKSPACE_DEPENDENCIES_NOTE,
  BUNDLED_PYTHON_UNAVAILABLE_CODE,
  REQUIRED_OFFICE_PYTHON_PACKAGES,
  buildLoadWorkspaceDependenciesResult,
  handleDocumentRender,
  DOCUMENT_RENDER_DESCRIPTION,
  formatDocumentRenderResult,
  formatDocumentRenderImageCaption,
  handleDocumentConvert,
  DOCUMENT_CONVERT_DESCRIPTION,
  formatDocumentConvertResult,
  handleDocumentRecalculate,
  DOCUMENT_RECALCULATE_DESCRIPTION,
  formatDocumentRecalculateResult,
} from './handlers/index.ts';
export { isGitHubShellWrite, githubRepositoryFromUrl } from './runtime/github-shell.ts';
export { GitHubRepositorySchema, pullInput, branchName, type GitHubRepositoryInput } from './github-repository-protocol.ts';
export { parseGitHubIssue, type GitHubIssueInput } from './handlers/github-issue.ts';

export type {
  // Credential types
  CredentialInputMode,

  // Service types
  GoogleService,
  SlackService,
  MicrosoftService,

  // Auth request types
  AuthRequestType,
  BaseAuthRequest,
  CredentialAuthRequest,
  McpOAuthAuthRequest,
  GoogleOAuthAuthRequest,
  SlackOAuthAuthRequest,
  MicrosoftOAuthAuthRequest,
  AuthRequest,
  AuthResult,

  // IPC types
  CallbackMessage,

  // Tool result types
  TextContent,
  ImageContent,
  ToolContent,
  ToolResult,

  // Developer feedback
  DeveloperFeedback,

  // Validation types
  ValidationIssue,
  ValidationResult,

  // Source config types
  SourceType,
  McpTransport,
  McpAuthType,
  ApiAuthType,
  McpSourceConfig,
  ApiSourceConfig,
  LocalSourceConfig,
  SourceConfig,
  ConnectionStatus,
} from './types.ts';

// Response helpers
export {
  successResponse,
  errorResponse,
  textContent,
  multiBlockResponse,
} from './response.ts';

// Source helpers
export {
  getSourcePath,
  getSourceConfigPath,
  getSourceGuidePath,
  sourceExists,
  sourceConfigExists,
  loadSourceConfig,
  listSourceSlugs,
  getSkillPath,
  getSkillMdPath,
  skillExists,
  skillMdExists,
  listSkillSlugs,
  generateRequestId,
  // Multi-header credential helpers
  detectCredentialMode,
  getEffectiveHeaderNames,
} from './source-helpers.ts';

// Validation
export {
  // Result helpers
  validResult,
  invalidResult,
  mergeResults,

  // Formatting
  formatValidationResult,

  // JSON utilities
  readJsonFile,
  validateJsonFileHasFields,
  zodErrorToIssues,

  // Slug validation
  SLUG_REGEX,
  validateSlug,

  // Skill validation
  SkillMetadataSchema,
  validateSkillContent,

  // Source validation
  SOURCE_CONFIG_REQUIRED_FIELDS,
  SOURCE_TYPES,
  validateSourceConfigBasic,
} from './validation.ts';

// Context interface
export type {
  SessionToolContext,
  ProjectHistoryInput,
  TaskHelpInput,
  SessionToolCallbacks,
  FileSystemInterface,
  CredentialManagerInterface,
  ValidatorInterface,
  LoadedSource,
  // MCP validation types
  StdioMcpConfig,
  HttpMcpConfig,
  StdioValidationResult,
  McpValidationResult,
  ApiTestResult,
  // Session self-management types
  SessionInfo,
  SessionListItem,
  ListSessionsOptions,
  ListSessionsResult,
  BackgroundTaskInfo,
  SendAgentMessageResult,
  ResolvedLabelsResult,
  ResolvedStatusResult,
  CreateTaskInput,
  CreateTaskResult,
  RunTaskInput,
  RunTaskResult,
  RunTaskNodeState,
  GetTaskResultsInput,
  TaskResultsPayload,
  SubmitTaskOutputInput,
  SubmitTaskVerdictInput,
  OrchestrationPatchInput,
  OrchestrationDecisionInput,
  SubmitTaskNodeVerdictInput,
  SubmitTaskDefinitionInput,
  ControlTaskRunInput,
} from './context.ts';

export { createNodeFileSystem } from './context.ts';

// Handlers
export {
  // SubmitPlan
  handleSubmitPlan,
  // Config Validate
  handleConfigValidate,
  // Skill Validate
  handleSkillValidate,
  // Mermaid Validate
  handleMermaidValidate,
  // Source Test
  handleSourceTest,
  // OAuth Triggers
  handleSourceOAuthTrigger,
  handleGoogleOAuthTrigger,
  handleSlackOAuthTrigger,
  handleMicrosoftOAuthTrigger,
  // Credential Prompt
  handleCredentialPrompt,
  // Update Preferences
  handleUpdatePreferences,
  // Transform Data
  handleTransformData,
  // Script Sandbox
  handleScriptSandbox,
  // Render Template
  handleRenderTemplate,
  // Send Developer Feedback
  handleSendDeveloperFeedback,
} from './handlers/index.ts';

export type {
  SubmitPlanArgs,
  ConfigValidateArgs,
  SkillValidateArgs,
  MermaidValidateArgs,
  SourceTestArgs,
  SourceOAuthTriggerArgs,
  GoogleOAuthTriggerArgs,
  SlackOAuthTriggerArgs,
  MicrosoftOAuthTriggerArgs,
  CredentialPromptArgs,
  UpdatePreferencesArgs,
  TransformDataArgs,
  ScriptSandboxArgs,
  RenderTemplateArgs,
  SendDeveloperFeedbackArgs,
} from './handlers/index.ts';

// Tool definitions — single source of truth
export {
  // Individual Zod schemas
  SubmitPlanSchema,
  ConfigValidateSchema,
  SkillValidateSchema,
  MermaidValidateSchema,
  SourceTestSchema,
  SourceOAuthTriggerSchema,
  CredentialPromptSchema,
  CallLlmSchema,
  UpdatePreferencesSchema,
  TransformDataSchema,
  ScriptSandboxSchema,
  RenderTemplateSchema,
  // Browser tool schema
  BrowserToolSchema,
  // Developer feedback schema
  SendDeveloperFeedbackSchema,
  // Descriptions
  TOOL_DESCRIPTIONS,
  // Registry
  SESSION_TOOL_DEFS,
  SESSION_TOOL_NAMES,
  SESSION_BACKEND_TOOL_NAMES,
  SESSION_REGISTRY_TOOL_NAMES,
  SESSION_SAFE_ALLOWED_TOOL_NAMES,
  SESSION_SAFE_BLOCKED_TOOL_NAMES,
  SESSION_TOOL_REGISTRY,
  // Filtered helper views
  getSessionToolDefs,
  getSessionToolNames,
  getSessionBackendToolNames,
  getSessionRegistryToolNames,
  getSessionToolRegistry,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
  // JSON Schema converter
  getToolDefsAsJsonSchema,
} from './tool-defs.ts';

export type {
  SessionToolExecutionMode,
  SessionToolSafeMode,
  SessionToolActivationGroup,
  SessionToolDef,
  RegistrySessionToolDef,
  BackendSessionToolDef,
  SessionToolHandler,
  JsonSchemaToolDef,
  SessionToolFilterOptions,
  SessionToolNameOptions,
} from './tool-defs.ts';
