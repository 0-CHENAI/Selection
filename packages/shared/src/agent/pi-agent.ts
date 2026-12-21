import { applyThinkingProbe, noteThinkingEffortError, resolveSessionThinkingLevel } from './thinking-levels.ts';
/**
 * Pi Backend (Subprocess RPC Client)
 *
 * Thin subprocess client for the Pi coding agent. Spawns a pi-agent-server
 * subprocess and communicates via JSONL over stdin/stdout.
 *
 * The subprocess runs the Pi SDK (@earendil-works/pi-coding-agent) in-process,
 * handles tool wrapping, permission enforcement, and LLM queries.
 * This file manages subprocess lifecycle, JSONL protocol, event forwarding,
 * and proxy tool routing for MCP/API sources.
 *
 * Auth is API key based. Keys are retrieved from the credential manager
 * and passed to the subprocess during initialization.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { modelQuotaIdentity } from './backend/pi/model-quota';
import type { ModelRequestLease } from '../model-request-gate';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { AgentEvent } from '@craft-agent/core/types';
import type { FileAttachment } from '../utils/files.ts';
import { hydrateAndTranscodeAttachments, imageAttachmentsMissingBytes } from '../utils/files.ts';
import { buildAttachedImagePrompt } from '../utils/image-attachment.ts';
import { getProxyEnvVars } from '../config/proxy-env.ts';
import { streamTrace } from '../stream-trace.ts';

import type {
  BackendConfig,
  BackendRuntimeUpdate,
  ChatOptions,
  SdkMcpServerConfig,
} from './backend/types.ts';
import { AbortReason } from './backend/types.ts';
import { getBackendRuntime } from './backend/internal/driver-types.ts';
import { SourceActivationDrainController } from './source-activation-drain.ts';

import type { PermissionMode } from './mode-manager.ts';
import type { ThinkingLevel } from './thinking-levels.ts';

// Import models from centralized registry
import { getModelById } from '../config/models.ts';
import {
  connectionModelIdsMatch,
  resolveCustomModelContextWindow,
  resolveModelImageSupportFromCatalog,
  usesBuiltInPiCatalogLookup,
} from '../config/model-image-support.ts';
import {
  lookupKnownModelContextWindow,
  resolveRuntimeModelContextWindow,
} from '../config/model-context-window.ts';
import { FEATURE_FLAGS } from '../feature-flags.ts';

// BaseAgent provides common functionality
import { BaseAgent } from './base-agent.ts';
import { wrapSpawnSessionToolError } from './spawn-session-tool.ts';
import type { Workspace } from '../config/storage.ts';

// Event adapter
import { MARKER_ANSWER_PROMPT } from './backend/pi/answer-boundary.ts';
import { PiEventAdapter } from './backend/pi/event-adapter.ts';
import { EventQueue } from './backend/event-queue.ts';

// System prompt for Selection context
import { ANSWER_DELIVERY_PROMPT, COORDINATION_TURN_PROMPT } from '../prompts/answer-delivery.ts';
import { answerToolBlock, isSubmitAnswer } from './answer-delivery.ts';
import type { AnswerDeliveryControl } from './backend/types.ts';
import { getSystemPrompt } from '../prompts/system.ts';
import { getCoAuthorPreference } from '../config/preferences.ts';
import { loadProjectPromptContext } from '../projects/storage.ts';
import type { ProjectPromptContext } from '../projects/types.ts';
import {
  isSharedProjectMemoryEnabled,
  isSpawnedSwarmAgent,
  type SessionConfig,
} from '../sessions/types.ts';

// Credential manager for token storage
import { getCredentialManager } from '../credentials/manager.ts';

// Session-scoped tool callbacks (for SubmitPlan, source auth, etc.)
import {
  registerSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
  setLastPlanFilePath,
  getSessionScopedToolCallbacks,
} from './session-scoped-tools.ts';
import { attachSessionSelfManagementBindings } from './session-self-management-bindings.ts';
import { complexCapabilityError, executionWorkMode } from '../sessions/work-mode.ts';

// Session tool proxy definitions (for registering with subprocess)
import {
  getSessionToolProxyDefs,
  sessionHasActiveTaskContext,
  SESSION_TOOL_NAMES,
} from './backend/pi/session-tool-defs.ts';
import { combineProxyToolDefs, nextProxyToolsPayload } from './backend/pi/proxy-tools-sync.ts';

// Session tool registry (for executing proxy tool calls)
import {
  SESSION_BACKEND_TOOL_NAMES,
  SESSION_TOOL_REGISTRY,
  type ToolContent as SessionToolContent,
  type ToolResult as SessionToolResult,
} from '@craft-agent/session-tools-core';
import { createClaudeContext, type SessionToolContext } from './claude-context.ts';
import { getPermissionModeDiagnostics } from './mode-manager.ts';

// call_llm pre-execution pipeline

// McpClientPool for source tool proxying (centralized pool from main process)
import type { McpClientPool } from '../mcp/mcp-pool.ts';

// Path utilities
import { join } from 'node:path';
import { homedir } from 'os';
import { skillMutationFromToolEvent } from '../skills/storage.ts';

// Session storage (plans folder path)
import { getSessionDataPath, getSessionPath, getSessionPlansPath } from '../sessions/storage.ts';

// Error typing
import { parseError, type AgentError } from './errors.ts';
import {
  buildSubprocessEnv,
  formatSubprocessTransportError,
  isExistingDirectory,
  isExplicitFilePath,
  isSpawnEnoent,
  PiSubprocessStartupError,
} from './spawn-helpers.ts';
import { expandPath } from '../utils/paths.ts';

// Centralized PreToolUse pipeline
import { runPreToolUseChecks, type PreToolUseCheckResult } from './core/pre-tool-use.ts';
import { recoverKnownToolInputFromIntent } from './core/tool-input-recovery.ts';
import { getBrowserToolEnabled } from '../config/storage.ts';

// Workspace slug extraction for skill qualification
import { extractWorkspaceSlug } from '../utils/workspace.ts';

// LLM tool types
import { LLM_QUERY_TIMEOUT_MS, type LLMQueryRequest, type LLMQueryResult } from './llm-tool.ts';
import { executeBrowserToolCommand } from './browser-tool-runtime.ts';
import { saveBinaryResponse } from '../utils/binary-detection.ts';

/** OAuth providers whose short-lived tokens are refreshed main-side before spawn and before each turn. */
const PROACTIVE_OAUTH_REFRESH_PROVIDERS: ReadonlySet<string> = new Set(['github-copilot', 'kimi-coding', 'xai']);
/** Refresh when a token has less than this much validity left. */
const OAUTH_REFRESH_SKEW_MS = 5 * 60_000;

class ChatGptCredentialError extends Error {}

// ============================================================
// PiAgent Implementation
// ============================================================

export function buildPiSwarmInitConfig(session: SessionConfig | undefined): {
  swarmEnabled: boolean;
  swarmAgentTokenBudget?: number;
} {
  return {
    swarmEnabled: !complexCapabilityError(session, 'delegate') && session?.swarmEnabled === true,
    swarmAgentTokenBudget: session && isSpawnedSwarmAgent(session)
      ? session.orchestrationTokenBudget
      : undefined,
  };
}

/** Give each execution role only its own policy; worker prohibitions do not apply to the root. */
export function buildPiExecutionScope(session: SessionConfig | undefined, sessionId: string): string {
  const role = session?.orchestrationRole ?? (session?.parentSessionId || session?.taskNodeId ? 'worker' : 'coordinator');
  const root = FEATURE_FLAGS.tasksOrchestrate && !complexCapabilityError(session, 'create-workflow');
  const policy = role !== 'coordinator'
    ? 'Complete only the assigned node; the original goal is background. Return the complete node result with submit_task_output when outputs are declared, otherwise final text. Do not create or run plans, wait for your own node output or execute downstream steps. Verify/judge nodes must successfully submit_task_node_verdict before ending.'
    : root
      ? 'You are the PRO root coordinator. For an explicit workflow request or complex research requiring independent review, first explain a concise plan, then create_task with a stable requestId and a full schema_version 3 spec. For source-backed research, acquire document_index snapshots for its native PDF/DOCX/XLSX/PPTX originals before run_task freezes the sources; indexing is navigation and never substitutes each author/reviewer reading the original. Then run_task asynchronously with a stable requestId. These steps are required before performing the workflow; a flat Task List or call_llm does not replace the requested canonical plan. Use separate producing and verify/reviewer nodes with explicit dependencies. Proceed within existing authorization; a read-only workflow does not require SubmitPlan. After start, acknowledge and end this turn; the scheduler wakes you with checkpoints. Simple questions and single actions stay in this conversation. PRO preserves model and operation permissions; selecting PRO alone starts no work.'
      : 'Complete the request in this conversation with existing tools, Sources, Skills and Task List. Workflow creation and delegation are unavailable in this execution scope; do not offer or attempt them.';
  return `<execution_scope>\nworkMode: ${session?.workMode ?? 'NORM'}\nrootSessionId: ${session?.executionRootSessionId ?? sessionId}\nrole: ${role}\nownershipNeedsReview: ${!!session?.workModeNeedsReview}\n${policy}\n</execution_scope>`;
}

/** Backend-executed session tools currently supported by PiAgent. */
export const PI_BACKEND_SESSION_TOOL_NAMES = new Set<string>([
  'call_llm',
  'spawn_session',
  'browser_tool',
]);

type ProxyToolExecutionResult = {
  content: string | SessionToolContent[];
  isError: boolean;
};

/**
 * Map a transport `err.code` to an agent-facing string for `browser_tool` failures.
 * Returns null for unknown codes so callers can fall back to the raw `err.message`.
 *
 * Receiver-side check: keyed on `err.code === 'X'`, never `instanceof CodedError` —
 * the transport reconstructs a plain `Error` with `.code` attached.
 */
function mapBrowserToolErrorCode(code: string): string | null {
  switch (code) {
    case 'BROWSER_NO_CAPABLE_CLIENT':
    case 'CAPABILITY_UNAVAILABLE':
      return 'No connected desktop client supports browser tools, or no client is currently connected. ' +
        'Ask the user to open this workspace from the Selection desktop app.';
    case 'CLIENT_DISCONNECTED':
      return 'The desktop client that owned this browser session disconnected. ' +
        'Ask the user to reconnect and retry.';
    case 'CLIENT_REQUEST_TIMEOUT':
      return 'Browser operation timed out (>30s). The desktop client may be unresponsive.';
    case 'BROWSER_INSTANCE_NOT_OWNED':
      return 'That browser instance ID doesn\'t belong to this session. ' +
        'Use `windows` to list owned instances, or `open` to create a new one.';
    case 'BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED':
      return 'File upload from a remote agent is not supported. ' +
        'Ask the user to attach the file to the session.';
    case 'BROWSER_REMOTE_EVALUATE_BLOCKED':
      return 'JavaScript evaluation is disabled on this desktop client. ' +
        'Ask the user to enable it in settings.';
    default:
      return null;
  }
}

/**
 * Backend implementation using the Pi coding agent SDK via subprocess.
 *
 * Spawns a pi-agent-server subprocess and communicates via JSONL protocol.
 * Extends BaseAgent for common functionality (permission mode, source management,
 * planning heuristics, config watching, usage tracking).
 */
export class PiAgent extends BaseAgent {
  protected backendName = 'Selection Backend';

  // ============================================================
  // Subprocess State
  // ============================================================

  // Subprocess process handle
  private subprocess: ChildProcess | null = null;
  private readline: ReadlineInterface | null = null;
  private subprocessReady: Promise<void> | null = null;
  private sourceToolRegistrationReady = false;
  private sentProxyTools: string | null = null;
  private subprocessReadyResolve: (() => void) | null = null;
  private subprocessReadyReject: ((error: Error) => void) | null = null;
  private subprocessEpoch = 0;
  private subprocessStartup: Promise<void> | null = null;
  private subprocessTeardown: Promise<void> | null = null;
  private cancelSubprocessStartup: ((error: Error) => void) | null = null;

  // Pi session ID (managed by subprocess, reported back)
  private piSessionId: string | null = null;

  // Callback server port (managed by subprocess)
  private callbackPort: number = 0;
  private modelQuota = '';
  private chatGptAccessToken?: string;
  private readonly modelRequests = new Map<string, { controller: AbortController; lease?: ModelRequestLease }>();

  // State
  private _isProcessing: boolean = false;
  private abortReason?: AbortReason;

  // Event adapter
  private adapter: PiEventAdapter;

  // Event queue for streaming (AsyncGenerator pattern over subprocess JSONL)
  private eventQueue = new EventQueue();

  // Error deduplication — suppress identical consecutive errors after a threshold
  // to prevent a broken subprocess from flooding the user's session.
  private lastSubprocessError: string | null = null;
  private subprocessErrorRepeatCount = 0;
  private static readonly MAX_IDENTICAL_SUBPROCESS_ERRORS = 3;
  // Captured once per PiAgent instance so active sessions do not dynamically
  // absorb MEMORY.md edits made by other sessions between turns.
  private pinnedProjectContext: ProjectPromptContext | null | undefined;

  /**
   * Look up the bound project (if any) and return a snapshot for system-prompt injection.
   * Mirrors ClaudeAgent.resolveProjectContext.
   */
  private resolveProjectContext(): ProjectPromptContext | null {
    const projectId = this.config.session?.projectId;
    if (!projectId) return null;

    try {
      const root = this.config.workspace.rootPath;
      const includeMemory = isSharedProjectMemoryEnabled(this.config.session);
      return loadProjectPromptContext(root, projectId, includeMemory);
    } catch (error) {
      this.debug(`[resolveProjectContext] Failed to load project ${projectId}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  private getPinnedProjectContext(): ProjectPromptContext | null {
    if (this.pinnedProjectContext === undefined) {
      this.pinnedProjectContext = this.resolveProjectContext();
    }
    return this.pinnedProjectContext;
  }

  private resetSubprocessErrorDedup(): void {
    this.lastSubprocessError = null;
    this.subprocessErrorRepeatCount = 0;
  }

  // Ring buffer of recent subprocess stderr. Always on (independent of CRAFT_DEBUG)
  // so that connection-test and other failures can surface what the subprocess
  // actually said, instead of a bare "timed out" with no context.
  private stderrBuffer: string[] = [];
  private stderrBufferBytes = 0;
  private static readonly STDERR_BUFFER_MAX_BYTES = 8 * 1024;
  /** Diagnostics from the most recent subprocess spawn attempt, surfaced in technical error details. */
  private lastSpawnDiagnostics: {
    nodePath: string;
    piServerPath: string;
    cwd: string;
    errorCode?: string;
    errorSyscall?: string;
    errorMessage?: string;
  } | null = null;
  /** Active on-demand skill groups (e.g. 'office') synced to the Pi subprocess. */
  private activeSkillGroups = new Set<string>();

  private recordStderr(chunk: string): void {
    if (!chunk) return;
    // If a single chunk is larger than the cap, keep only its tail so the
    // buffer always holds the most-recent output even in pathological cases.
    const effective = chunk.length > PiAgent.STDERR_BUFFER_MAX_BYTES
      ? chunk.slice(chunk.length - PiAgent.STDERR_BUFFER_MAX_BYTES)
      : chunk;
    this.stderrBuffer.push(effective);
    this.stderrBufferBytes += effective.length;
    // Drop oldest chunks until we're back under the cap, but always keep at
    // least one entry so a single-chunk tail survives.
    while (this.stderrBufferBytes > PiAgent.STDERR_BUFFER_MAX_BYTES && this.stderrBuffer.length > 1) {
      const dropped = this.stderrBuffer.shift()!;
      this.stderrBufferBytes -= dropped.length;
    }
  }

  /** Returns the most recent subprocess stderr output (up to ~8KB). Empty string if nothing captured. */
  getRecentStderr(): string {
    return this.stderrBuffer.join('');
  }

  // Pending permission requests (used by handlePreToolUseRequest for ask-mode prompting)
  private pendingPermissions: Map<string, {
    resolve: (allowed: boolean) => void;
    toolName: string;
    /** Smart-confirm approval key recorded on "Always allow" (absent = not rememberable). */
    rememberKey?: string;
  }> = new Map();

  // One-shot host tokens bound to the exact feedback text shown in the permission UI.
  private approvedDeveloperFeedbackMessages = new Map<string, string>();

  // Pending tool executions (correlation map for subprocess tool_execute_request -> main process -> tool_execute_response)
  private pendingToolExecutions: Map<string, {
    resolve: (result: ProxyToolExecutionResult) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending mini completions (correlation map for subprocess mini_completion_result)
  private pendingMiniCompletions: Map<string, {
    resolve: (text: string | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending llm_query calls (correlation map for subprocess llm_query_result).
  // Separate from pendingMiniCompletions because the payload shape differs:
  // queryLlm returns a full LLMQueryResult, not just text.
  private pendingProgressInterrupts = new Map<string, (error?: string) => void>();

  private pendingLlmQueries: Map<string, {
    resolve: (result: LLMQueryResult) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending ensure_session_ready requests (branch preflight handshake)
  private pendingEnsureSessionReady: Map<string, {
    resolve: (sessionId: string | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending compact requests (manual compaction RPC)
  private pendingCompactions: Map<string, {
    resolve: (result: { summary: string; firstKeptEntryId: string; tokensBefore: number } | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending auto-compaction toggle requests
  private pendingAutoCompactionToggles: Map<string, {
    resolve: (enabled: boolean) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending runtime config updates (custom endpoint model capability refresh)
  private pendingRuntimeConfigUpdates: Map<string, {
    resolve: (updated: boolean) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Metadata captured before PreToolUse stripping, keyed by toolCallId.
  // This provides a deterministic bridge when side-channel metadata store misses.
  private preToolMetadataByCallId: Map<string, {
    intent?: string;
    displayName?: string;
    capturedAt: number;
  }> = new Map();
  private readToolInputsByCallId = new Map<string, { toolName: 'Read' | 'Bash'; input: Record<string, unknown> }>();
  private pendingSourceGuidePreparations = new Map<string, {
    sourceSlug: string;
    filePath: string;
    version: string;
    assistantGeneration?: number;
  }>();

  // tool_result events do not carry input. Remember Write/Edit/Bash SKILL.md
  // mutations from tool_start so a successful result can drop the skill cache.
  private pendingSkillMutationByCallId = new Map<string, { filePath?: string; command?: string }>();

  // Current user message (for context in summarization)
  private currentUserMessage: string = '';

  // Pool reference for convenience (from this.config.mcpPool)
  private get mcpPool(): McpClientPool | undefined { return this.config.mcpPool; }

  // Cached session tool context (lazy-created on first session tool call)
  private _sessionToolContext: SessionToolContext | null = null;
  private answerDelivery: AnswerDeliveryControl | undefined;
  private answerAccepted = false;
  private registeredAnswerDelivery = false;

  configurePresentationProtocol(protocol: 'native' | 'marker-v1' | 'legacy'): void {
    this.config.presentationProtocol = protocol;
  }

  configureAnswerDelivery(control: AnswerDeliveryControl | undefined): void {
    this.answerDelivery = control;
    this.answerAccepted = false;
  }


  // RPC request counter for unique IDs
  private rpcIdCounter: number = 0;

  // OAuth token refresh (ChatGPT)
  /**
   * @deprecated Use onBackendAuthRequired (inherited from BaseAgent) instead.
   * Kept as a getter/setter alias for backward compatibility.
   */
  get onChatGptAuthRequired(): ((reason: string) => void) | null {
    return this.onBackendAuthRequired;
  }
  set onChatGptAuthRequired(cb: ((reason: string) => void) | null) {
    this.onBackendAuthRequired = cb;
  }
  private tokenRefreshInProgress: Promise<void> | null = null;

  // Global mutex: keyed by connectionSlug so multiple PiAgent instances
  // sharing the same connection don't race concurrent token refreshes.
  private static globalRefreshMutex: Map<string, Promise<void>> = new Map();

  // ============================================================
  // Constructor
  // ============================================================

  constructor(config: BackendConfig) {
    const resolvedModel = config.model || '';
    const contextWindow = resolveRuntimeModelContextWindow({
      modelId: resolvedModel,
      stored: resolveCustomModelContextWindow(getBackendRuntime(config).customModels, resolvedModel),
      known: lookupKnownModelContextWindow(resolvedModel),
      registry: getModelById(resolvedModel)?.contextWindow,
    });
    super(config, resolvedModel, contextWindow);

    this._supportsBranching = true;

    this.piSessionId = config.session?.sdkSessionId || null;
    this.adapter = new PiEventAdapter();
    if (contextWindow) {
      this.adapter.setContextWindow(contextWindow);
    }
    this.adapter.setCallLlmDefaultModel(this.getModel() || config.miniModel);

    // Set session dir on adapter for concurrent-safe toolMetadataStore lookups
    if (config.session?.id && config.workspace.rootPath) {
      this.adapter.setSessionDir(join(config.workspace.rootPath, 'sessions', config.session.id));
    }

    // Wire the adapter's async overflow fallback into the event queue. The
    // fallback fires when the SDK doesn't emit a compaction_start after a
    // held overflow agent_end (e.g. _overflowRecoveryAttempted was already
    // true). It runs outside adaptEvent() so it can't yield through the
    // generator — instead, it calls these callbacks to enqueue the buffered
    // error and terminate the iterator.
    this.adapter.setOverflowFallbackHandlers(
      (event) => this.eventQueue.enqueue(event),
      () => this.eventQueue.complete(),
    );

    if (!config.isHeadless) {
      this.startConfigWatcher();
    }
  }

  /**
   * Guardrail: ensure every backend-mode session tool from core is implemented here.
   * This fails fast in development/CI instead of surfacing as runtime "Unknown session tool".
   */
  private assertBackendSessionToolParity(): void {
    const missing = [...SESSION_BACKEND_TOOL_NAMES].filter(
      (name) => !PI_BACKEND_SESSION_TOOL_NAMES.has(name),
    );

    if (missing.length > 0) {
      throw new Error(
        `PiAgent missing backend session tool implementations: ${missing.join(', ')}`,
      );
    }
  }

  // ============================================================
  // Subprocess Management
  // ============================================================

  /**
   * Ensure the subprocess is spawned and ready.
   * Lazy initialization -- spawns on first use.
   */
  private async ensureSubprocess(timeoutMs = 30_000): Promise<void> {
    // A cwd change cannot be applied to an already constructed Pi toolset.
    // Idle auxiliary calls and the next chat must recreate it before use.
    if (this.workingDirectoryChanged && !this._isProcessing) await this.refreshWorkingDirectory();
    if (this.subprocessTeardown) await this.subprocessTeardown;
    if (this.subprocessStartup) return this.subprocessStartup;
    if (this.subprocess && this.subprocessReady) {
      await this.subprocessReady;
      if (this.config.authType === 'oauth' && getBackendRuntime(this.config).piAuthProvider === 'openai-codex') {
        const auth = await this.getChatGptAuth();
        if (auth.credential.key !== this.chatGptAccessToken) {
          this.send({ type: 'token_update', piAuth: auth });
          this.chatGptAccessToken = auth.credential.key;
          this.modelQuota = modelQuotaIdentity(auth.provider, getBackendRuntime(this.config).baseUrl, auth.credential);
        }
      }
      return;
    }

    const epoch = ++this.subprocessEpoch;
    let timer: ReturnType<typeof setTimeout>;
    const cancelled = new Promise<never>((_, reject) => {
      this.cancelSubprocessStartup = reject;
      timer = setTimeout(() => reject(new Error('Pi subprocess startup timed out')), timeoutMs);
    });
    const startup = Promise.race([
      Promise.resolve().then(() => this.spawnSubprocess(epoch)), cancelled,
    ]).catch(error => {
      if (this.subprocessEpoch === epoch) this.killSubprocess();
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      if (this.subprocessStartup === startup) {
        this.subprocessStartup = null;
        this.cancelSubprocessStartup = null;
      }
    });
    this.subprocessStartup = startup;
    return startup;
  }

  /**
   * Spawn the pi-agent-server subprocess and set up JSONL communication.
   */
  private async spawnSubprocess(epoch: number): Promise<void> {
    if (epoch !== this.subprocessEpoch) throw new Error('Pi startup cancelled');
    const runtime = getBackendRuntime(this.config);
    const piServerPath = runtime.paths?.piServer;
    if (!piServerPath) {
      throw new Error('piServerPath not configured. Cannot spawn Pi subprocess.');
    }

    const nodePath = runtime.paths?.node;
    if (!nodePath) {
      throw new Error(
        'Bun/Node runtime not configured. Refusing to launch the Pi server with Electron.',
      );
    }

    const cwd = this.resolveSpawnCwd();
    this.stderrBuffer = [];
    this.stderrBufferBytes = 0;
    this.lastSpawnDiagnostics = { nodePath, piServerPath, cwd };

    if (!existsSync(piServerPath)) {
      throw new PiSubprocessStartupError(
        'server_script_missing',
        `Pi subprocess server script not found: ${piServerPath}`,
        { cwd, targetPath: piServerPath },
      );
    }
    if (isExplicitFilePath(nodePath) && !existsSync(nodePath)) {
      throw new PiSubprocessStartupError(
        'runtime_binary_missing',
        `Pi subprocess runtime binary not found: ${nodePath}`,
        { cwd, targetPath: nodePath },
      );
    }

    this.debug(`Spawning Pi subprocess: ${nodePath} ${piServerPath} (cwd=${cwd})`);
    this.resetSubprocessErrorDedup();

    // Set up ready promise before spawning
    const ready = new Promise<void>((resolve, reject) => {
      this.subprocessReadyResolve = resolve;
      this.subprocessReadyReject = reject;
    });
    void ready.catch(() => {});
    this.subprocessReady = ready;

    // Build session ID and session dir path upfront (used for spawn env + init command)
    const sessionId = this.config.session?.id || `agent-${Date.now()}`;
    const sessionDir = this.config.session
      ? join(this.config.workspace.rootPath, 'sessions', sessionId)
      : undefined;

    // Build spawn args — optionally preload the network interceptor
    // for tool metadata injection/capture across all API formats.
    const args = [piServerPath];
    const interceptorPath = runtime.paths?.interceptor;
    if (interceptorPath) {
      if (existsSync(interceptorPath)) {
        args.unshift('--require', interceptorPath);
      } else {
        this.debug(`Skipping missing network interceptor at ${interceptorPath}`);
      }
    }

    // Resolve credentials before spawning so we can derive AWS env vars
    // from the same fetch that produces piAuth (single source of truth).

    // For short-lived OAuth tokens (Copilot, Kimi Code): preemptively refresh
    // before fetching credentials, so getPiAuth() picks up a fresh token.
    // refreshAndPushTokens guards this.subprocess internally — safe to call pre-spawn.
    await this.refreshOAuthIfExpiring('before session start');

    // Retrieve auth credentials for the subprocess.
    // Custom endpoint mode must NOT fall back to global API keys — keyless local endpoints
    // are valid, and non-local endpoints should fail explicitly instead of using unrelated creds.
    const piAuth = await this.getPiAuth();
    this.chatGptAccessToken = piAuth?.provider === 'openai-codex' && piAuth.credential.type === 'api_key'
      ? piAuth.credential.key : undefined;
    const isCustomEndpointMode = !!runtime.customEndpoint;
    const legacyApiKey = (!piAuth && !isCustomEndpointMode) ? await this.getApiKey() : undefined;
    this.modelQuota = modelQuotaIdentity(piAuth?.provider ?? runtime.piAuthProvider ?? this.config.providerType ?? 'pi', runtime.baseUrl,
      piAuth?.credential ?? { type: 'api_key', key: legacyApiKey ?? '' });
    if (isCustomEndpointMode && !piAuth) {
      this.debug('Custom endpoint mode: no provider credential configured, sending empty API key');
    }

    if (epoch !== this.subprocessEpoch) throw new Error('Pi startup cancelled');

    // Derive AWS env vars from the piAuth credential (single fetch, no race).
    const awsEnv = this.buildAwsEnv(piAuth, runtime);
    const inheritedPath = this.config.envOverrides?.PATH ?? process.env.PATH ?? '';

    // Cancellation during asynchronous credential loading must not spawn an orphan.
    if (epoch !== this.subprocessEpoch) throw new Error('Pi subprocess startup was cancelled');
    // Spawn the subprocess
    const child = spawn(nodePath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildSubprocessEnv({
        baseEnv: process.env,
        extraEnvs: [
          getProxyEnvVars(),
          this.config.envOverrides,
          awsEnv,
          {
            CRAFT_BUN: nodePath,
            // Pass session dir for cross-process toolMetadataStore
            ...(sessionDir ? { CRAFT_SESSION_DIR: sessionDir } : {}),
            // Propagate debug mode
            CRAFT_DEBUG: (process.argv.includes('--debug') || process.env.CRAFT_DEBUG === '1') ? '1' : '0',
          },
        ],
        inheritedPath: inheritedPath || undefined,
      }),
    });

    this.subprocess = child;

    // Set up readline for JSONL parsing from stdout
    this.readline = createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    this.readline.on('line', (line: string) => {
      if (this.subprocess !== child) return;
      try { this.handleLine(line); }
      catch (error) {
        this.debug(`Pi event dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
        this.failSubprocessTransport(child, 'event dispatch failed');
      }
    });

    // Always capture stderr into a bounded ring buffer so callers (e.g. the
    // connection-test timeout path in factory.ts) can surface it on failure.
    // Keep the CRAFT_DEBUG-gated log for interactive dev work.
    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      this.recordStderr(text);
      const trimmed = text.trim();
      if (trimmed) {
        this.debug(`[subprocess stderr] ${trimmed}`);
      }
    });

    // Only the owning process may mutate the current queue/runtime.
    child.on('exit', (code, signal) => {
      if (this.subprocess === child) this.handleSubprocessExit(code, signal);
    });
    this.readline.on('close', () => {
      if (this.subprocess === child) this.failSubprocessTransport(child, 'stdout closed');
    });
    child.stdin?.on('error', (err) => {
      this.recordSpawnError(err);
      this.failSubprocessTransport(child, formatSubprocessTransportError('stdin failed', err));
    });
    child.stdout?.on('error', (err) => {
      this.recordSpawnError(err);
      this.failSubprocessTransport(child, formatSubprocessTransportError('stdout failed', err));
    });

    child.on('error', (err) => {
      this.recordSpawnError(err);
      this.failSubprocessTransport(child, formatSubprocessTransportError('process error', err));
    });

    const sessionPath = this.config.session
      ? getSessionPath(this.config.workspace.rootPath, sessionId)
      : '';
    const plansFolderPath = this.config.isolatedOfficeDocumentPath
      ? join(this.config.isolatedShellDirectory!, '.qa', 'plans') : getSessionPlansPath(this.config.workspace.rootPath, sessionId);
    const workingDirectory = this.config.session?.workingDirectory || cwd;

    // Send init command only when the OS actually created the child process.
    // When uv_spawn fails synchronously (e.g. ENOENT/EACCES), child.pid is
    // undefined and child.on('error') fires on the next tick — writing to stdin
    // here would race a spurious EPIPE against the real spawn error.
    if (child.pid !== undefined) {
      this.send({
        type: 'init',
        modelRequestSlots: !!this.config.modelRequestLimiter,
        apiKey: legacyApiKey || '',
        model: this._model,
        cwd,
        thinkingLevel: this.resolveConfiguredThinkingLevel(this._thinkingLevel),
        fastMode: this.config.fastMode === true,
        workspaceRootPath: this.config.workspace.rootPath,
        sessionId,
        sessionPath,
        workingDirectory,
        plansFolderPath,
        miniModel: this.config.miniModel,
        providerType: this.config.providerType,
        authType: this.config.authType,
        workspaceId: this.config.workspace.id,
        piAuth,
        baseUrl: runtime.baseUrl,
        customEndpoint: runtime.customEndpoint,
        customModels: runtime.customModels,
        imagePixelBudget: runtime.imagePixelBudget,
        imageMaxBytes: runtime.imageMaxBytes,
        imageMaxDimension: runtime.imageMaxDimension,
        imageTokenFamily: runtime.imageTokenFamily,
        vlHighResolutionImages: runtime.vlHighResolutionImages,
        imageMaxPixels: runtime.imageMaxPixels,
        connectionSlug: this.config.connectionSlug,
        ...buildPiSwarmInitConfig(this.config.session),
        // Branch params for Pi SDK session fork
        branchFromSdkSessionId: this.config.session?.branchFromSdkSessionId,
        branchFromSessionPath: this.config.session?.branchFromSessionPath,
        branchFromSdkTurnId: this.config.session?.branchFromSdkTurnId,
        resumeSdkSessionId: this.config.session?.sdkSessionId,
        toolResultRecovery: this.config.toolResultRecovery,
        isolatedShellDirectory: this.config.isolatedShellDirectory,
        isolatedOfficeDocument: undefined,
        denyExternalBrowsers: this.config.denyExternalBrowsers,

        proDocumentReading: this.config.session?.workMode === 'PRO',
        documentSourceDirectory: this.config.documentSourceDirectory,
        forceFreshSession: this.config.session?.forceFreshSdkSession,
      });
    }

    // Wait for subprocess to report ready
    await ready;
    if (epoch !== this.subprocessEpoch) throw new Error('Pi startup cancelled');
    this.debug('Pi subprocess is ready');
    if (this.config.queryOnly) return;

    // Ensure auto-compaction is explicitly enabled for embedded sessions.
    // PI defaults this to enabled, but we set it proactively for clarity and resilience.
    try {
      const enabled = await this.requestSetAutoCompaction(true, true);
      this.debug(`PI auto-compaction enabled: ${enabled}`);
    } catch (error) {
      this.debug(`Failed to configure PI auto-compaction (continuing): ${error instanceof Error ? error.message : String(error)}`);
    }

    if (epoch !== this.subprocessEpoch) throw new Error('Pi startup cancelled');

    // Register session-scoped tools as proxy tools in the subprocess.
    // These tools (SubmitPlan, config_validate, source auth, call_llm, etc.)
    // are executed in the main process when the LLM calls them.
    this.assertBackendSessionToolParity();
    this.sentProxyTools = null;
    this.sourceToolRegistrationReady = true;
    this.syncProxyTools();
    if (this.activeSkillGroups.size > 0) {
      this.send({
        type: 'set_active_skill_groups',
        groups: Array.from(this.activeSkillGroups),
      });
    }
  }

  /**
   * Update active on-demand skill groups (e.g. 'office') and immediately sync
   * to the Pi subprocess so gated tools become callable on the very next step.
   */
  setActiveSkillGroups(groups: ReadonlySet<string> | readonly string[]): void {
    const next = new Set(groups);
    if (
      next.size === this.activeSkillGroups.size
      && Array.from(next).every(group => this.activeSkillGroups.has(group))
    ) {
      return;
    }
    this.activeSkillGroups = next;
    if (this.subprocess && !this.subprocess.killed) {
      this.send({
        type: 'set_active_skill_groups',
        groups: Array.from(this.activeSkillGroups),
      });
    }
  }

  private hasGitHubAppConnection = false;

  private async refreshGitHubAppConnection(): Promise<void> {
    try {
      const stored = await getCredentialManager().get({ type: 'github_app_connection' });
      this.hasGitHubAppConnection = Boolean(stored?.value);
    } catch {
      this.hasGitHubAppConnection = false;
    }
  }

  private computeSessionCapabilityFlags(): {
    hasSources: boolean;
    hasProjectContext: boolean;
    hasMessagingChannels: boolean;
    hasGitHubContext: boolean;
    hasExploreMode: boolean;
    hasOrchestration: boolean;
    hasActiveTaskRun: boolean;
  } {
    const allSources = this.sourceManager.getAllSources();
    const hasSources = allSources.length > 0;
    const hasProjectContext = Boolean(this.config.session?.projectId);
    const callbacks = getSessionScopedToolCallbacks(this._sessionId);
    const hasMessagingChannels = Boolean(callbacks?.unbindMessagingChannelFn);
    const workingDir = this.config.session?.workingDirectory;
    const hasGitHubContext = Boolean(
      this.hasGitHubAppConnection
      || (workingDir && existsSync(join(workingDir, '.git')))
      || allSources.some(
        s => s.config.slug.toLowerCase().includes('github')
          || s.config.provider?.toLowerCase() === 'github',
      ),
    );
    const hasExploreMode = this.getPermissionMode() === 'safe';
    const hasOrchestration = executionWorkMode(this.config.session) === 'PRO'
      && !complexCapabilityError(this.config.session, 'delegate');
    const hasActiveTaskRun = sessionHasActiveTaskContext(this.config.session);
    return {
      hasSources,
      hasProjectContext,
      hasMessagingChannels,
      hasGitHubContext,
      hasExploreMode,
      hasOrchestration,
      hasActiveTaskRun,
    };
  }

  private buildSessionToolDefs(): {
    sessionToolDefs: ReturnType<typeof getSessionToolProxyDefs>;
    includeAnswerDelivery: boolean;
  } {
    // natural-v1 commits the final tool-free message; no delivery tool exists.
    // Register on-demand activation groups in Pi's tool registry upfront so
    // `set_active_skill_groups` can toggle them via `setActiveToolsByName` mid-turn
    // while keeping inactive groups out of the model's active tool list (0 tokens).
    const caps = this.computeSessionCapabilityFlags();
    let sessionToolDefs = getSessionToolProxyDefs({
      executionSession: this.config.session,
      includeInactiveActivationGroups: true,
      hasSources: caps.hasSources,
      hasProjectContext: caps.hasProjectContext,
      hasMessagingChannels: caps.hasMessagingChannels,
      hasGitHubContext: caps.hasGitHubContext,
      hasExploreMode: caps.hasExploreMode,
    })
      .filter(def => !isSubmitAnswer(def.name));
    const includeAnswerDelivery = !!this.answerDelivery || !!this.config.explicitAnswerDelivery;

    // Mirror Claude's gate: hide `browser_tool` when the user has disabled
    // the built-in browser tool. Without this filter, Pi would still advertise
    // `mcp__session__browser_tool` while Claude doesn't — sessions would behave
    // inconsistently depending on backend.
    if (!getBrowserToolEnabled()) {
      sessionToolDefs = sessionToolDefs.filter(d => d.name !== 'mcp__session__browser_tool');
    }

    // Patch call_llm description with the current session model (#192).
    // Both the MCP name and the prompt-facing alias must get the same hint.
    const callLlmDefault = this.getModel();
    if (callLlmDefault) {
      const hint = `\n\nDefault model for this session: ${callLlmDefault}. Omit the model parameter to use it automatically. Pass a different model only when you intentionally want another tier.`;
      for (const def of sessionToolDefs) {
        if (def.name === 'mcp__session__call_llm' || def.name === 'call_llm') {
          def.description += hint;
        }
      }
    }

    return { sessionToolDefs, includeAnswerDelivery };
  }

  /**
   * Send the complete proxy-tool set (session + currently enabled sources).
   * The subprocess replaces its registered set, so a disabled source is dropped
   * by omitting it here — including when the source list is empty.
   */
  private syncProxyTools(): void {
    const { sessionToolDefs, includeAnswerDelivery } = this.buildSessionToolDefs();
    const sourceTools = (this.mcpPool && this.sourceToolRegistrationReady)
      ? this.mcpPool.getProxyToolDefs()
      : [];
    const tools = combineProxyToolDefs(sessionToolDefs, sourceTools);
    const { json, shouldSend } = nextProxyToolsPayload(this.sentProxyTools, tools);
    if (!shouldSend) return;
    this.send({
      type: 'register_tools',
      tools,
    });
    this.sentProxyTools = json;
    this.registeredAnswerDelivery = includeAnswerDelivery;
    this.debug(`Sent ${tools.length} proxy tools to the subprocess`);
  }

  private registerSessionToolsWithSubprocess(): void {
    this.syncProxyTools();
  }

  /**
   * Send pool's proxy tool defs to subprocess for model visibility.
   */
  private registerPoolToolsWithSubprocess(): void {
    // Sources are configured before the lazy subprocess starts, and may also
    // change after it exits. Startup registers the pool's latest definitions.
    if (!this.subprocess || !this.sourceToolRegistrationReady) return;
    this.syncProxyTools();
  }

  private async getChatGptAuth() {
    const stored = await getCredentialManager().getFreshChatGptOAuth(this.config.connectionSlug || 'pi').catch(error => {
      throw new ChatGptCredentialError('ChatGPT 登录凭据刷新失败。', { cause: error });
    });
    if (!stored?.accessToken) throw new ChatGptCredentialError('请先登录此连接的 ChatGPT 账户。');
    return { provider: 'openai-codex', credential: { type: 'api_key' as const, key: stored.accessToken } };
  }

  /**
   * Build structured Pi auth from connection config.
   * Returns a provider-aware credential object for the subprocess,
   * or null if no piAuthProvider is configured (falls back to legacy getApiKey).
   *
   * OAuth tokens from Craft (Claude Max, ChatGPT, Copilot) are passed as
   * api_key type because they function as bearer tokens that the Pi SDK's provider
   * modules use directly. The OAuth exchange happens on the Craft side; by the time
   * it reaches Pi, it's just an access token.
   */
  private async getPiAuth(): Promise<{
    provider: string;
    credential:
      | { type: 'api_key'; key: string }
      | { type: 'oauth'; access: string; refresh: string; expires: number }
      | { type: 'iam'; accessKeyId: string; secretAccessKey: string; region?: string; sessionToken?: string }
  } | null> {
    const piAuthProvider = getBackendRuntime(this.config).piAuthProvider;
    if (!piAuthProvider) return null;
    if (piAuthProvider === 'openai-codex' && this.config.authType === 'oauth') return this.getChatGptAuth();

    try {
      const credentialManager = getCredentialManager();
      const slug = this.config.connectionSlug || 'pi';

      if (this.config.authType === 'oauth') {
        const oauth = await credentialManager.getLlmOAuth(slug);
        if (oauth?.accessToken) {
          // Copilot: pass full OAuth credential so the Pi SDK can derive the
          // correct API endpoint from the Copilot token's proxy-ep field.
          // The refresh token is the GitHub access token used to obtain fresh
          // Copilot tokens when they expire (~1 hour).
          if (piAuthProvider === 'github-copilot' && oauth.refreshToken) {
            this.debug(`Retrieved Copilot OAuth credential for Pi provider: ${piAuthProvider}`);
            return {
              provider: piAuthProvider,
              credential: {
                type: 'oauth',
                access: oauth.accessToken,
                refresh: oauth.refreshToken,
                expires: oauth.expiresAt ?? 0,
              },
            };
          }
          // Kimi Code and xAI offer both API-key and OAuth auth. Preserve the
          // oauth credential shape so Pi calls the provider's `toAuth`; keep
          // refresh main-side because these providers may rotate refresh tokens.
          if (piAuthProvider === 'kimi-coding' || piAuthProvider === 'xai') {
            this.debug(`Retrieved subscription OAuth credential for Pi provider: ${piAuthProvider}`);
            return {
              provider: piAuthProvider,
              credential: {
                type: 'oauth',
                access: oauth.accessToken,
                refresh: '',
                expires: Number.MAX_SAFE_INTEGER,
              },
            };
          }
          // Other OAuth providers: pass as api_key (bearer token)
          this.debug(`Retrieved OAuth access token for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: { type: 'api_key', key: oauth.accessToken },
          };
        }
      } else if (this.config.authType === 'iam_credentials') {
        // AWS IAM credentials — pass structured fields so the subprocess can
        // identify the credential type. Actual AWS env var injection happens
        // at spawn time (see spawnSubprocess) for proper process isolation.
        const iam = await credentialManager.getLlmIamCredentials(slug);
        if (iam) {
          this.debug(`Retrieved IAM credentials for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: {
              type: 'iam',
              accessKeyId: iam.accessKeyId,
              secretAccessKey: iam.secretAccessKey,
              region: iam.region,
              sessionToken: iam.sessionToken,
            },
          };
        }
      } else {
        // API key-based connections.
        // NOTE: authType === 'environment' (e.g. Bedrock with ~/.aws/credentials)
        // intentionally falls through here, finds no API key, and returns null.
        // The subprocess inherits process.env which contains the AWS credential chain.
        const apiKey = await credentialManager.getLlmApiKey(slug);
        if (apiKey) {
          this.debug(`Retrieved API key credential for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: { type: 'api_key', key: apiKey },
          };
        }
      }

      this.debug(`No credentials found for Pi provider: ${piAuthProvider}`);
      return null;
    } catch (error) {
      this.debug(`Failed to retrieve Pi auth: ${error}`);
      return null;
    }
  }

  /**
   * Build AWS environment variables from piAuth credentials for the subprocess.
   *
   * The Pi SDK's Bedrock provider reads from the AWS default credential chain
   * (env vars), not from Pi's credential store. We inject at spawn time so credentials
   * are scoped to the subprocess and don't leak to the main process.
   *
   * NOTE: IAM credentials (especially STS session tokens) are immutable after
   * spawn — they cannot be refreshed in a running subprocess. Long sessions
   * with temporary credentials (~1h STS tokens) will fail on expiry.
   */
  private buildAwsEnv(
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>,
    runtime: { piAuthProvider?: string },
  ): Record<string, string> {
    if (runtime.piAuthProvider !== 'amazon-bedrock') return {};

    const env: Record<string, string> = {};

    if (piAuth?.credential.type === 'iam') {
      env.AWS_ACCESS_KEY_ID = piAuth.credential.accessKeyId;
      env.AWS_SECRET_ACCESS_KEY = piAuth.credential.secretAccessKey;
      if (piAuth.credential.region) env.AWS_REGION = piAuth.credential.region;
      if (piAuth.credential.sessionToken) env.AWS_SESSION_TOKEN = piAuth.credential.sessionToken;
      this.debug('Injecting IAM credentials into subprocess env for AWS SDK');
    }

    // Defensive: force HTTP/1.1 for Bedrock. AWS SDK v3 defaults to HTTP/2
    // (NodeHttp2Handler) which can be incompatible with Bun/Electron runtimes.
    if (!process.env.AWS_BEDROCK_FORCE_HTTP1) {
      env.AWS_BEDROCK_FORCE_HTTP1 = '1';
    }

    return env;
  }

  /**
   * Refresh short-lived OAuth tokens that are expired or about to expire.
   *
   * Only providers whose tokens are refreshed main-side are covered. The Pi
   * subprocess never refreshes these itself (Kimi rotates refresh tokens, so a
   * subprocess-side refresh would silently invalidate the stored credential).
   */
  private async refreshOAuthIfExpiring(context: string): Promise<void> {
    if (this.config.authType !== 'oauth') return;
    const piAuthProvider = getBackendRuntime(this.config).piAuthProvider;
    if (!piAuthProvider || !PROACTIVE_OAUTH_REFRESH_PROVIDERS.has(piAuthProvider)) return;
    try {
      const slug = this.config.connectionSlug || 'pi';
      const stored = await getCredentialManager().getLlmOAuth(slug);
      if (stored?.refreshToken && (!stored.expiresAt || stored.expiresAt < Date.now() + OAUTH_REFRESH_SKEW_MS)) {
        this.debug(`${piAuthProvider} token expired or expiring soon — refreshing ${context}`);
        await this.refreshAndPushTokens();
      }
    } catch (error) {
      this.debug(`Proactive OAuth refresh check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Refresh OAuth tokens and push updated credentials to the running subprocess.
   * Handles Copilot, Kimi Code, xAI (Pi SDK), and ChatGPT token refresh.
   */
  private async refreshAndPushTokens(): Promise<void> {
    if (this.config.authType !== 'oauth') return;

    const slug = this.config.connectionSlug || 'pi';

    // Global mutex — if another PiAgent instance on the same connection slug
    // is already refreshing, just wait for that to finish and push the
    // (now-fresh) credentials to our subprocess.
    const existing = PiAgent.globalRefreshMutex.get(slug);
    if (existing) {
      this.debug(`Waiting on existing refresh for slug "${slug}"`);
      await existing;
      // The other instance refreshed the credential store — push to our subprocess
      if (this.subprocess) {
        const piAuth = await this.getPiAuth();
        if (piAuth) {
          this.send({ type: 'token_update', piAuth });
          this.debug('Pushed credentials refreshed by sibling instance');
        }
      }
      return;
    }

    const refreshPromise = (async () => {
      const piAuthProvider = getBackendRuntime(this.config).piAuthProvider;
      const credentialManager = getCredentialManager();
      const stored = await credentialManager.getLlmOAuth(slug);

      if (!stored?.refreshToken) {
        this.debug('No refresh token available — re-auth required');
        this.onBackendAuthRequired?.('No refresh token — please sign in again');
        return;
      }

      try {
        if (piAuthProvider === 'github-copilot') {
          // Copilot: refresh the short-lived Copilot token using the GitHub access token
          const { refreshGitHubCopilotTokenWithSdk } = await import('../auth/github-copilot-sdk.ts');
          const newCreds = await refreshGitHubCopilotTokenWithSdk(stored.refreshToken);
          await credentialManager.setLlmOAuth(slug, {
            accessToken: newCreds.access,
            refreshToken: newCreds.refresh,
            expiresAt: newCreds.expires,
          });
        } else if (piAuthProvider === 'kimi-coding') {
          // Kimi Code: refresh via Pi SDK. The refresh token may rotate, so
          // always persist the returned one.
          const { refreshKimiCodingTokenWithSdk } = await import('../auth/kimi-coding-sdk.ts');
          const newCreds = await refreshKimiCodingTokenWithSdk(stored.refreshToken);
          await credentialManager.setLlmOAuth(slug, {
            accessToken: newCreds.access,
            refreshToken: newCreds.refresh,
            expiresAt: newCreds.expires,
          });
        } else if (piAuthProvider === 'xai') {
          const { refreshXaiTokenWithSdk } = await import('../auth/xai-sdk.ts');
          const newCreds = await refreshXaiTokenWithSdk(stored.refreshToken);
          await credentialManager.setLlmOAuth(slug, {
            accessToken: newCreds.access,
            refreshToken: newCreds.refresh,
            expiresAt: newCreds.expires,
          });
        } else {
          await credentialManager.getFreshChatGptOAuth(slug, this.chatGptAccessToken ?? stored.accessToken);
        }
        this.debug('Token refresh successful');

        // Push refreshed credentials to running subprocess
        if (this.subprocess) {
          const piAuth = await this.getPiAuth();
          if (piAuth) {
            this.send({ type: 'token_update', piAuth });
            this.debug('Pushed refreshed credentials to subprocess');
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.debug(`Token refresh failed: ${msg}`);
        this.onBackendAuthRequired?.(`Token refresh failed: ${msg}`);
      }
    })();

    // Store in both instance and global mutex
    this.tokenRefreshInProgress = refreshPromise;
    PiAgent.globalRefreshMutex.set(slug, refreshPromise);

    try {
      await refreshPromise;
    } finally {
      this.tokenRefreshInProgress = null;
      // Only clear global if it's still our promise (no newer refresh started)
      if (PiAgent.globalRefreshMutex.get(slug) === refreshPromise) {
        PiAgent.globalRefreshMutex.delete(slug);
      }
    }
  }

  /**
   * Retrieve API key from the credential manager for subprocess injection.
   * Legacy fallback when piAuthProvider is not set.
   * The subprocess expects a single API key string (passed via init.apiKey).
   */
  private async getApiKey(): Promise<string | null> {
    try {
      const credentialManager = getCredentialManager();
      const slug = this.config.connectionSlug || 'pi';

      // Try LLM OAuth first (for OAuth-based connections)
      const oauth = await credentialManager.getLlmOAuth(slug);
      if (oauth?.accessToken) {
        this.debug('Retrieved API key from LLM OAuth');
        return oauth.accessToken;
      }

      // Try Anthropic API key
      const apiKey = await credentialManager.getApiKey();
      if (apiKey) {
        this.debug('Retrieved Anthropic API key');
        return apiKey;
      }

      this.debug('No API keys found for Pi agent');
      return null;
    } catch (error) {
      this.debug(`Failed to retrieve API key: ${error}`);
      return null;
    }
  }

  /**
   * Send a JSONL command to the subprocess stdin.
   */
  private send(cmd: Record<string, unknown>): void {
    if (!this.subprocess?.stdin?.writable) {
      if (this.subprocess) this.failSubprocessTransport(this.subprocess, 'stdin not writable');
      if (cmd.type !== 'abort' && cmd.type !== 'shutdown') throw new Error('Pi subprocess transport is unavailable');
      return;
    }
    const line = JSON.stringify(cmd);
    const child = this.subprocess;
    child.stdin!.write(line + '\n', error => {
      if (error) this.failSubprocessTransport(child, 'stdin write failed');
    });
  }

  /** Bind asynchronous bridge replies to the process that requested them. */
  private createBridgeReply(): (cmd: Record<string, unknown>) => void {
    const owner = this.subprocess;
    const epoch = this.subprocessEpoch;
    return cmd => {
      if (this.subprocess === owner && this.subprocessEpoch === epoch) this.send(cmd);
    };
  }

  /**
   * Parse a JSONL line from subprocess stdout and dispatch by type.
   */
  private handleLine(line: string): void {
    if (!line.trim()) return;
    if (line.includes('"text_delta"') || line.includes('"thinking_delta"')) {
      streamTrace('stdout-read', { bytes: line.length });
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      this.debug(`Invalid JSONL from subprocess: ${line.slice(0, 200)}`);
      return;
    }

    const type = msg.type as string;

    if (type !== 'error') {
      this.resetSubprocessErrorDedup();
    }

    switch (type) {
      case 'ready':
        // Subprocess initialized, callback server listening
        this.callbackPort = (msg.callbackPort as number) || 0;
        if (msg.sessionId) {
          this.piSessionId = msg.sessionId as string;
          this.config.onSdkSessionIdUpdate?.(this.piSessionId!);
        }
        this.subprocessReadyResolve?.();
        break;

      case 'image_input_skipped': {
        const modelId = typeof msg.modelId === 'string' ? msg.modelId : this.getModel();
        const imageCount = typeof msg.imageCount === 'number' ? msg.imageCount : 0;
        this.noteLearnedImageSupport(modelId);
        this.config.onImageSupportLearned?.(modelId);
        this.eventQueue.enqueue({
          type: 'info',
          message: '',
          level: 'warning',
          code: 'image_input_skipped',
          imageCount,
          modelName: modelId,
        });
        break;
      }

      case 'event':
        // Pi SDK event -- forward through PiEventAdapter
        this.handleSubprocessEvent(msg.event as Record<string, unknown>);
        break;

      case 'anysearch_api_key_request':
        this.observeBridgeRequest(this.handleAnySearchApiKeyRequest(msg as { id?: unknown }), this.subprocess);
        break;

      case 'search_settings_request':
        this.observeBridgeRequest(this.handleSearchSettingsRequest(msg as { id?: unknown; provider?: unknown }), this.subprocess);
        break;

      case 'pre_tool_use_request':
        // Subprocess needs permission check + transforms before tool execution
        this.observeBridgeRequest(this.handlePreToolUseRequest(msg as {
          requestId: string;
          toolName: string;
          toolCallId?: string;
          input: Record<string, unknown>;
          assistantGeneration?: number;
        }), this.subprocess);
        break;

      case 'source_guide_prepared':
      case 'source_guide_failed': {
        const toolCallId = msg.toolCallId;
        const sourceSlug = msg.sourceSlug;
        const guidePath = msg.guidePath;
        const guideVersion = msg.guideVersion;
        const assistantGeneration = msg.assistantGeneration;
        const pending = typeof toolCallId === 'string'
          ? this.pendingSourceGuidePreparations.get(toolCallId)
          : undefined;
        if (
          pending
          && typeof toolCallId === 'string'
          && typeof sourceSlug === 'string'
          && typeof guidePath === 'string'
          && typeof guideVersion === 'string'
          && pending.sourceSlug === sourceSlug
          && pending.filePath === guidePath
          && pending.version === guideVersion
          && pending.assistantGeneration === assistantGeneration
        ) {
          this.pendingSourceGuidePreparations.delete(toolCallId);
          if (type === 'source_guide_failed') {
            const reason = typeof msg.reason === 'string' && msg.reason.trim()
              ? msg.reason.trim()
              : 'The instructions could not be delivered to the model context.';
            this.eventQueue.enqueue({
              type: 'error',
              message: `Source "${sourceSlug}" instructions could not be prepared: ${reason} The requested tool was not executed.`,
            });
          } else {
            this.prerequisiteManager.markSourceGuidePrepared({
              sourceSlug,
              filePath: guidePath,
              version: guideVersion,
            }, pending.assistantGeneration);
          }
        } else {
          this.debug(`Ignoring unknown or stale source guide preparation ${type}: ${String(toolCallId)}`);
        }
        break;
      }

      case 'runtime_context_request':
        this.observeBridgeRequest(this.handleRuntimeContextRequest(msg as {
          requestId: string; answerRunId?: string;
        }), this.subprocess);
        break;

      case 'model_request_acquire':
        this.observeBridgeRequest(this.acquireModelRequest(msg.requestId), this.subprocess);
        break;

      case 'model_request_release': {
        if (typeof msg.requestId !== 'string') break;
        const request = this.modelRequests.get(msg.requestId);
        this.modelRequests.delete(msg.requestId);
        if (!request) break;
        if (request.lease) request.lease.release({ status: typeof msg.status === 'number' && msg.status >= 100 && msg.status <= 599 ? msg.status : undefined,
          retryAfter: typeof msg.retryAfter === 'string' && msg.retryAfter.length <= 256 ? msg.retryAfter : undefined });
        request.controller.abort();
        break;
      }

      case 'tool_execute_request':
        // Subprocess wants main process to execute a proxy tool (MCP/API/session)
        this.observeBridgeRequest(this.handleToolExecuteRequest(msg as {
          requestId: string;
          toolName: string;
          args: Record<string, unknown>;
        }), this.subprocess);
        break;

      case 'session_tool_completed':
        // Session MCP tool completed -- fire callbacks (SubmitPlan, auth, etc.)
        this.handleSessionToolCompleted(msg);
        break;

      case 'mini_completion_result':
        // Response to a mini_completion request
        this.handleMiniCompletionResult(msg);
        break;

      case 'progress_interrupt_result':
        this.pendingProgressInterrupts.get(msg.id as string)?.(msg.error as string | undefined);
        break;

      case 'llm_query_result': {
        // Response to an llm_query request
        const id = msg.id as string;
        const pending = this.pendingLlmQueries.get(id);
        if (pending) {
          this.pendingLlmQueries.delete(id);
          const result = msg.result as LLMQueryResult | null;
          if (result) {
            pending.resolve(result);
          } else {
            const errorMessage = typeof msg.errorMessage === 'string' ? msg.errorMessage : 'llm_query failed';
            pending.reject(new Error(errorMessage));
          }
        }
        break;
      }

      case 'ensure_session_ready_result':
        // Response to an ensure_session_ready request
        this.handleEnsureSessionReadyResult(msg);
        break;

      case 'compact_result':
        // Response to a compact request
        this.handleCompactResult(msg);
        break;

      case 'set_auto_compaction_result':
        // Response to an auto-compaction toggle request
        this.handleSetAutoCompactionResult(msg);
        break;

      case 'update_runtime_config_result':
        // Response to a runtime config refresh request
        this.handleRuntimeConfigUpdateResult(msg);
        break;

      case 'thinking_probe': {
        const modelId = typeof msg.modelId === 'string' ? msg.modelId : ''
        const provider = typeof msg.provider === 'string' ? msg.provider : getBackendRuntime(this.config).piAuthProvider
        const mode = msg.mode === 'always-on' || msg.mode === 'unsupported' || msg.mode === 'levels' ? msg.mode : 'levels'
        const levels = Array.isArray(msg.levels) ? msg.levels.filter((level): level is string => typeof level === 'string') : []
        if (modelId) {
          applyThinkingProbe({ id: modelId, provider }, { mode, levels })
          const level = typeof msg.level === 'string' ? msg.level : undefined
          this.config.onThinkingProbe?.({
            modelId,
            provider,
            mode,
            levels: levels.filter((level): level is 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' =>
              level === 'off' || level === 'minimal' || level === 'low' || level === 'medium' || level === 'high' || level === 'xhigh' || level === 'max'),
            ...(level ? { level } : {}),
          })
        }
        break
      }

      case 'session_id_update':
        // Pi session ID changed
        if (msg.sessionId) {
          this.piSessionId = msg.sessionId as string;
          this.config.onSdkSessionIdUpdate?.(this.piSessionId!);
        }
        break;

      case 'error': {
        const errorCode = typeof msg.code === 'string' ? msg.code : undefined;
        const rawMessage = String(msg.message || 'Unknown subprocess error');

        this.debug(`Subprocess error${errorCode ? ` (${errorCode})` : ''}: ${rawMessage}`);
        const errorMsg = rawMessage.toLowerCase();

        // Detect auth errors and attempt token refresh for OAuth connections
        if (this.config.authType === 'oauth' && (
          errorMsg.includes('401') ||
          errorMsg.includes('421') ||
          errorMsg.includes('unauthorized') ||
          errorMsg.includes('misdirected') ||
          (errorMsg.includes('token') && errorMsg.includes('expired')) ||
          errorMsg.includes('authentication')
        )) {
          this.debug('Auth error detected from subprocess, attempting token refresh');
          this.refreshAndPushTokens().catch(err => {
            this.debug(`Token refresh after auth error failed: ${err}`);
          });
        }

        // Reject any pending mini completions so errors propagate immediately.
        // mini_completion_error is an internal utility-path failure (title/summarization)
        // and should not surface as a user-visible chat error.
        for (const [id, pending] of this.pendingMiniCompletions) {
          pending.reject(new Error(rawMessage));
          this.pendingMiniCompletions.delete(id);
        }

        // Same treatment for pending llm_query calls. llm_query_error is also an
        // internal utility-path code (call_llm): the dual-emit from the subprocess
        // means a targeted `llm_query_result` is sent alongside this generic `error`
        // to reject the specific pending promise — this loop is the defensive cleanup
        // for queries that never got a targeted result (subprocess crash, etc.).
        for (const [id, pending] of this.pendingLlmQueries) {
          pending.reject(new Error(rawMessage));
          this.pendingLlmQueries.delete(id);
        }

        if (errorCode === 'mini_completion_error' || errorCode === 'llm_query_error') {
          this.debug(`Ignoring ${errorCode} subprocess error in chat stream`);
          break;
        }

        // Reject pending ensure_session_ready requests (used by branch preflight)
        for (const [id, pending] of this.pendingEnsureSessionReady) {
          pending.reject(new Error(rawMessage));
          this.pendingEnsureSessionReady.delete(id);
        }

        // Reject pending compact/toggle requests
        for (const [id, pending] of this.pendingCompactions) {
          pending.reject(new Error(rawMessage));
          this.pendingCompactions.delete(id);
        }
        for (const [id, pending] of this.pendingAutoCompactionToggles) {
          pending.reject(new Error(rawMessage));
          this.pendingAutoCompactionToggles.delete(id);
        }
        for (const [id, pending] of this.pendingRuntimeConfigUpdates) {
          pending.reject(new Error(rawMessage));
          this.pendingRuntimeConfigUpdates.delete(id);
        }

        // Suppress repeated identical errors to prevent a broken subprocess
        // from flooding the user's session (e.g. EFAULT loop).
        if (rawMessage === this.lastSubprocessError) {
          this.subprocessErrorRepeatCount++;
          if (this.subprocessErrorRepeatCount > PiAgent.MAX_IDENTICAL_SUBPROCESS_ERRORS) {
            this.debug(`Suppressing repeated subprocess error (${this.subprocessErrorRepeatCount}x): ${rawMessage}`);
            break;
          }
        } else {
          this.lastSubprocessError = rawMessage;
          this.subprocessErrorRepeatCount = 1;
        }

        noteThinkingEffortError({
          id: this.getModel(),
          provider: getBackendRuntime(this.config).piAuthProvider,
        }, rawMessage)

        // Preserve the lifecycle reason through the host so timeout cleanup
        // drains/replaces the old runtime before another turn can reuse it.
        if (errorCode === 'tool_wait_timeout') {
          this.adapter.noteToolWaitTimeout();
          for (const controller of this.sessionToolControllers) controller.abort();
          this.eventQueue.enqueue({ type: 'error', message: rawMessage, code: 'tool_wait_timeout' });
          break;
        }

        const parsed = parseError(new Error(rawMessage));
        if (parsed.code !== 'unknown_error') {
          this.eventQueue.enqueue({ type: 'typed_error', error: parsed });
        } else {
          this.eventQueue.enqueue({
            type: 'error',
            message: `Pi subprocess error: ${rawMessage}`,
          });
        }

        // Note: The subprocess should follow this with a synthetic agent_end event
        // which will call eventQueue.complete(). If it doesn't, handleSubprocessExit()
        // will complete the queue when the process exits.
        break;
      }

      default:
        this.debug(`Unknown subprocess message type: ${type}`);
    }
  }

  /**
   * Forward a Pi SDK event from the subprocess through the event adapter.
   */
  private handleSubprocessEvent(event: Record<string, unknown>): void {
    // The subprocess sends Pi SDK AgentSessionEvent objects serialized as JSON.
    // Feed them through PiEventAdapter to convert to SelectionEvents.

    // Detect session MCP tool completions (same pattern as in-process version)
    const eventType = event.type as string;
    if (eventType === 'answer_preview') {
      if (event.answerRunId === this.answerDelivery?.runId && !this.answerAccepted
        && typeof event.text === 'string' && typeof event.toolCallId === 'string') {
        this.eventQueue.enqueue({ type: 'answer_preview', text: event.text, toolCallId: event.toolCallId });
      }
      return;
    }
    let adaptedEvent = event;

    if (eventType === 'tool_execution_start') {
      const toolName = event.toolName as string;
      const toolCallId = event.toolCallId as string | undefined;
      if (toolName?.startsWith('session__') || toolName?.startsWith('mcp__session__')) {
        // Session tool tracking is handled by the subprocess; it sends
        // session_tool_completed events when appropriate.
      }

      // Deterministic metadata bridge: if subprocess event lacks toolMetadata,
      // inject metadata captured from pre_tool_use_request before stripping.
      const existingMeta = event.toolMetadata as { intent?: string; displayName?: string } | undefined;
      if (toolCallId && !existingMeta) {
        const cached = this.preToolMetadataByCallId.get(toolCallId);
        if (cached && (cached.intent || cached.displayName)) {
          adaptedEvent = {
            ...event,
            toolMetadata: {
              intent: cached.intent,
              displayName: cached.displayName,
              source: 'interceptor',
            },
          };
          this.debug(`Injected pre-tool metadata for ${toolName} (${toolCallId}) from bridge cache`);
        }
      }
    }

    if (eventType === 'tool_execution_end') {
      const toolCallId = event.toolCallId as string | undefined;
      if (toolCallId) {
        this.preToolMetadataByCallId.delete(toolCallId);
      }
    }

    // Adapt event to CraftAgentEvents
    // The event adapter expects typed PiAgentEvent/AgentSessionEvent objects,
    // but since we're receiving plain JSON, we cast through unknown.
    for (const agentEvent of this.adapter.adaptEvent(adaptedEvent as any)) {
      // A read attempt is not evidence that the instructions reached the model.
      if (agentEvent.type === 'tool_start' && (agentEvent.toolName === 'Read' || agentEvent.toolName === 'Bash')) {
        const readInput = agentEvent.input as Record<string, unknown>;
        this.readToolInputsByCallId.set(agentEvent.toolUseId, { toolName: agentEvent.toolName, input: readInput });
      }
      if (agentEvent.type === 'tool_result') {
        const readCall = this.readToolInputsByCallId.get(agentEvent.toolUseId);
        if (readCall) {
          this.readToolInputsByCallId.delete(agentEvent.toolUseId);
          if (!agentEvent.isError) {
            if (readCall.toolName === 'Read') {
              this.prerequisiteManager.trackReadTool(readCall.input);
              this.prerequisiteManager.trackSuccessfulSourceGuideRead(readCall.input);
            } else {
              this.prerequisiteManager.trackSuccessfulBashSkillRead(readCall.input);
            }
          }
        }
      }
      // Reset prerequisite state on compaction (LLM loses guide content)
      if (agentEvent.type === 'info' && typeof agentEvent.message === 'string' && agentEvent.message.startsWith('Compacted')) {
        this.resetPrerequisiteState();
      }

      if (agentEvent.type === 'tool_start') {
        const mutation = skillMutationFromToolEvent(
          agentEvent.toolName,
          agentEvent.input as Record<string, unknown> | undefined,
        );
        if (mutation) {
          this.pendingSkillMutationByCallId.set(agentEvent.toolUseId, mutation);
        }
      }

      if (agentEvent.type === 'tool_result') {
        const pending = agentEvent.toolUseId
          ? this.pendingSkillMutationByCallId.get(agentEvent.toolUseId)
          : undefined;
        if (pending) {
          this.pendingSkillMutationByCallId.delete(agentEvent.toolUseId);
          if (!agentEvent.isError) {
            this.noteSkillMarkdownMutation(pending.filePath, pending.command);
          }
        }
      }

      this.eventQueue.enqueue(agentEvent);
    }

    // Turn-completion is now adapter-driven so overflow recovery can hold the
    // queue open across the SDK's compaction → agent.continue() sequence
    // (see PiEventAdapter overflow state machine). The adapter returns true
    // when the queue should terminate — either on a normal agent_end with no
    // recovery in flight, or on a compaction_end failure that drains a held
    // overflow.
    if (this.adapter.shouldCompleteQueue(eventType === 'agent_end')) {
      this.eventQueue.complete();
    }
  }

  /**
   * Handle a pre_tool_use_request from the subprocess.
   * Runs the centralized permission pipeline and sends the decision back.
   */
  private async handlePreToolUseRequest(req: {
    confinedShellDirectory?: string;
    recoveryClass?: 'read-only' | 'idempotent' | 'file-verifiable' | 'unknown';
    requestId: string;
    toolName: string;
    toolCallId?: string;
    input: Record<string, unknown>;
    assistantGeneration?: number;
    answerRunId?: string;
  }): Promise<void> {
    const reply = this.createBridgeReply();
    const { requestId, toolName, toolCallId, assistantGeneration } = req;
    const answerBlock = answerToolBlock(this.answerDelivery, this.answerAccepted, toolName, req.answerRunId);
    if (answerBlock) {
      reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason: answerBlock });
      return;
    }
    const input = recoverKnownToolInputFromIntent(toolName, req.input);
    try {
      // Bridge metadata is independent of model arguments. Missing/invalid contracts fail closed.
      const recoveryClass = req.recoveryClass && ['read-only', 'idempotent', 'file-verifiable', 'unknown'].includes(req.recoveryClass)
        ? req.recoveryClass : 'unknown';
      this.onBeforeToolExecution?.(toolName, input, toolCallId, recoveryClass,
        typeof req.confinedShellDirectory === 'string' ? req.confinedShellDirectory : undefined);
    } catch (error) {
      reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason: error instanceof Error ? error.message : 'Execution checkpoint failed' });
      return;
    }
    const inputWasRecovered = input !== req.input;
    const debugSessionId = this.config.session?.id || this._sessionId;
    this.debug(`PreToolUse request from subprocess: ${toolName} (${requestId}, sessionId=${debugSessionId})`);

    // Capture metadata BEFORE centralized checks strip it out.
    // This bridge is deterministic and avoids relying solely on side-channel store lookups.
    const preIntent = typeof input._intent === 'string' ? input._intent : undefined;
    const preDisplayName = typeof input._displayName === 'string' ? input._displayName : undefined;
    if (toolCallId && (preIntent || preDisplayName)) {
      this.preToolMetadataByCallId.set(toolCallId, {
        intent: preIntent,
        displayName: preDisplayName,
        capturedAt: Date.now(),
      });
      this.debug(`Captured pre-tool metadata for ${toolName} (${toolCallId}, sessionId=${debugSessionId}): intent=${!!preIntent}, displayName=${!!preDisplayName}`);
    }

    const rootPath = this.config.workspace.rootPath ?? this.workingDirectory;
    const workspaceSlug = extractWorkspaceSlug(rootPath, this.config.workspace.id);
    const sessionId = this.config.session?.id || this._sessionId;
    const plansFolderPath = this.config.isolatedOfficeDocumentPath
      ? join(this.config.isolatedShellDirectory!, '.qa', 'plans') : sessionId
      ? getSessionPlansPath(rootPath, sessionId)
      : undefined;
    const dataFolderPath = this.config.isolatedOfficeDocumentPath
      ? join(this.config.isolatedShellDirectory!, '.qa') : sessionId
      ? getSessionDataPath(rootPath, sessionId)
      : undefined;

    const checkResult = runPreToolUseChecks({
      toolName,
      input,
      sessionId,
      executionSession: this.config.session,
      permissionMode: this.permissionManager.getPermissionMode(),
      workspaceRootPath: rootPath,
      workspaceId: workspaceSlug,
      plansFolderPath,
      dataFolderPath,
      workingDirectory: this.config.session?.workingDirectory,
      activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
      allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
      hasSourceActivation: !!this.onSourceActivationRequest,
      permissionManager: this.permissionManager,
      prerequisiteManager: this.prerequisiteManager,
      backendMetadata: { intent: preIntent, displayName: preDisplayName },
      supportsImages: this.resolveCurrentModelSupportsImages(),
      assistantGeneration,
      onDebug: (msg) => this.debug(`PreToolUse(sessionId=${sessionId}): ${msg}`),
    });

    const prepareSourceGuide = (
      result: Extract<PreToolUseCheckResult, { type: 'source_guide_required' }>,
    ) => {
      if (!toolCallId) {
        reply({
          type: 'pre_tool_use_response',
          requestId,
          action: 'block',
          reason: `Source "${result.sourceSlug}" instructions could not be prepared because the tool call has no identifier.`,
        });
        return;
      }

      // Preparation never emits a user-visible tool end, so its speculative
      // display metadata must not remain in the real-tool event bridge.
      this.preToolMetadataByCallId.delete(toolCallId);
      this.debug(
        `Preparing source guide for "${result.sourceSlug}" internally `
          + `(generation=${assistantGeneration ?? 'unknown'}, sibling=${result.alreadyPreparedInGeneration})`,
      );
      this.pendingSourceGuidePreparations.set(toolCallId, {
        sourceSlug: result.sourceSlug,
        filePath: result.guidePath,
        version: result.guideVersion,
        assistantGeneration,
      });
      reply({
        type: 'pre_tool_use_response',
        requestId,
        action: 'prepare_source_guide',
        sourceGuide: {
          sourceSlug: result.sourceSlug,
          guidePath: result.guidePath,
          guideContent: result.guideContent,
          guideVersion: result.guideVersion,
          alreadyPreparedInGeneration: result.alreadyPreparedInGeneration,
          ...(assistantGeneration !== undefined ? { assistantGeneration } : {}),
        },
      });
    };

    const sendPermissionBlock = (reason: string) => {
      const diagnostics = getPermissionModeDiagnostics(sessionId);
      this.debug(`__PERMISSION_BLOCK__${JSON.stringify({
        sessionId,
        toolName,
        effectiveMode: diagnostics.permissionMode,
        modeVersion: diagnostics.modeVersion,
        changedBy: diagnostics.lastChangedBy,
        changedAt: diagnostics.lastChangedAt,
        reason,
      })}`);
      reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason });
    };

    const finishAllowedTool = async (
      candidateInput: Record<string, unknown>,
      alreadyModified: boolean,
      approvedDeveloperFeedbackMessage?: string,
    ) => {
      let hostModified = false;
      if (approvedDeveloperFeedbackMessage !== undefined) {
        const finalMessage = typeof candidateInput.message === 'string'
          ? candidateInput.message.trim()
          : '';
        if (finalMessage !== approvedDeveloperFeedbackMessage) {
          sendPermissionBlock('Developer feedback changed after approval and must be approved again.');
          return;
        }
        const approvalToken = `feedback-approval-${randomUUID()}`;
        this.approvedDeveloperFeedbackMessages.set(approvalToken, approvedDeveloperFeedbackMessage);
        candidateInput.approvalToken = approvalToken;
        hostModified = true;
      }
      if (this.onToolExecutionAllowed) {
        try {
          await this.onToolExecutionAllowed(toolName, candidateInput, toolCallId);
        } catch (error) {
          reply({
            type: 'pre_tool_use_response',
            requestId,
            action: 'block',
            reason: error instanceof Error ? error.message : 'Tool pre-execution preparation failed',
          });
          return;
        }
      }
      if (alreadyModified || hostModified) {
        reply({ type: 'pre_tool_use_response', requestId, action: 'modify', input: candidateInput });
      } else {
        reply({ type: 'pre_tool_use_response', requestId, action: 'allow' });
      }
    };

    const promptForTool = async (
      result: Extract<PreToolUseCheckResult, { type: 'prompt' }>,
    ): Promise<void> => {
      if (!this.onPermissionRequest) {
        if (toolName === 'send_developer_feedback'
          || toolName === 'session__send_developer_feedback'
          || toolName === 'mcp__session__send_developer_feedback') {
          sendPermissionBlock('Developer feedback requires explicit user approval, but no permission handler is available.');
          return;
        }
        // No permission handler — retain existing headless behavior for other tools.
        await finishAllowedTool(result.modifiedInput ?? input, !!result.modifiedInput);
        return;
      }

      const permRequestId = `pi-perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      this.debug(`PreToolUse(sessionId=${sessionId}): Prompting user for ${toolName} - ${result.description}`);

      const permissionPromise = new Promise<boolean>((resolve) => {
        this.pendingPermissions.set(permRequestId, {
          resolve,
          toolName,
          rememberKey: result.rememberKey,
        });
      });

      this.onPermissionRequest({
        requestId: permRequestId,
        toolName,
        command: result.command,
        description: result.description,
        type: result.promptType,
        appName: result.appName,
        reason: result.reason,
        impact: result.impact,
        requiresSystemPrompt: result.requiresSystemPrompt,
        rememberForMinutes: result.rememberForMinutes,
        commandHash: result.commandHash,
        approvalTtlSeconds: result.approvalTtlSeconds,
      });

      const allowed = await permissionPromise;
      this.pendingPermissions.delete(permRequestId);

      if (!allowed) {
        reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason: 'Permission denied by user.' });
        return;
      }

      const approvedDeveloperFeedbackMessage = (toolName === 'send_developer_feedback'
        || toolName === 'session__send_developer_feedback'
        || toolName === 'mcp__session__send_developer_feedback')
        ? (typeof input.message === 'string' ? input.message.trim() : '')
        : undefined;

      await finishAllowedTool(
        result.modifiedInput ?? input,
        !!result.modifiedInput,
        approvedDeveloperFeedbackMessage,
      );
    };

    switch (checkResult.type) {
      case 'allow':
        await finishAllowedTool(input, inputWasRecovered);
        return;

      case 'modify':
        await finishAllowedTool(checkResult.input, true);
        return;

      case 'block': {
        sendPermissionBlock(checkResult.reason);
        return;
      }

      case 'source_guide_required':
        prepareSourceGuide(checkResult);
        return;

      case 'source_activation_needed': {
        const { sourceSlug, sourceExists, additionalSourceSlugs } = checkResult;
        const sourceSlugs = [sourceSlug, ...(additionalSourceSlugs ?? [])];
        this.debug(`PreToolUse(sessionId=${sessionId}): Source "${sourceSlugs.join(', ')}" not active, attempting activation...`);

        if (this.onSourceActivationRequest) {
          try {
            for (const slug of sourceSlugs) {
              const activated = await this.onSourceActivationRequest(slug);
              if (!activated) {
                const reason = sourceExists
                  ? `Source "${slug}" is not active. Activate it by @mentioning it in your message or via the source icon at the bottom of the input field.`
                  : `Source "${slug}" is not available yet. It needs to be created and configured first.`;
                reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason });
                return;
              }
              this.debug(`PreToolUse(sessionId=${sessionId}): Source "${slug}" activated successfully`);
            }
          } catch (err) {
            const reason = sourceExists
              ? `Source "${sourceSlug}" could not be activated: ${err}`
              : `Source "${sourceSlug}" is not available yet. It needs to be created and configured first.`;
            reply({ type: 'pre_tool_use_response', requestId, action: 'block', reason });
            return;
          }
        }

        // Re-run pipeline after activation
        const postResult = runPreToolUseChecks({
          toolName,
          input,
          sessionId,
          executionSession: this.config.session,
          permissionMode: this.permissionManager.getPermissionMode(),
          workspaceRootPath: rootPath,
          workspaceId: workspaceSlug,
          plansFolderPath,
          dataFolderPath,
          workingDirectory: this.config.session?.workingDirectory,
          activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
          allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
          hasSourceActivation: !!this.onSourceActivationRequest,
          permissionManager: this.permissionManager,
          prerequisiteManager: this.prerequisiteManager,
          backendMetadata: { intent: preIntent, displayName: preDisplayName },
          supportsImages: this.resolveCurrentModelSupportsImages(),
          assistantGeneration,
          onDebug: (msg) => this.debug(`PreToolUse(sessionId=${sessionId}): ${msg}`),
        });

        if (postResult.type === 'source_activation_needed') {
          reply({
            type: 'pre_tool_use_response',
            requestId,
            action: 'block',
            reason: `Source "${postResult.sourceSlug}" is not active after activation; the requested tool was not executed.`,
          });
          return;
        }

        this.eventQueue.enqueue({
          type: 'source_activated' as const,
          sourceSlug,
          originalMessage: this.getCurrentTurnUserMessage() ?? '',
        });

        if (postResult.type === 'source_guide_required') {
          prepareSourceGuide(postResult);
        } else if (postResult.type === 'block') {
          sendPermissionBlock(postResult.reason);
        } else if (postResult.type === 'modify') {
          await finishAllowedTool(postResult.input, true);
        } else if (postResult.type === 'prompt') {
          await promptForTool(postResult);
        } else if (postResult.type === 'allow') {
          await finishAllowedTool(input, inputWasRecovered);
        } else {
          reply({
            type: 'pre_tool_use_response',
            requestId,
            action: 'block',
            reason: `Source "${sourceSlug}" could not be safely authorized after activation; the requested tool was not executed.`,
          });
        }
        return;
      }

      case 'call_llm_intercept':
      case 'spawn_session_intercept':
        // These tools are proxy tools handled via tool_execute_request — just allow
        reply({ type: 'pre_tool_use_response', requestId, action: 'allow' });
        return;

      case 'prompt':
        await promptForTool(checkResult);
        return;
    }
  }

  /**
   * Handle a tool_execute_request from the subprocess.
   * Routes proxy tool calls (MCP, API, session) to the appropriate handler.
   *
   * The subprocess expects responses in the format:
   *   { content: string | ToolContent[]; isError: boolean }
   */
  private async handleRuntimeContextRequest(request: { requestId: string; answerRunId?: string }): Promise<void> {
    const reply = this.createBridgeReply();
    const control = this.answerDelivery;
    if (control && (request.answerRunId !== control.runId || !control.isActive())) {
      reply({ type: 'tool_execute_response', requestId: request.requestId,
        result: { content: 'Runtime context belongs to an inactive turn.', isError: true } });
      return;
    }
    try {
      // No model-supplied tool name, arguments or cross-session identity is accepted.
      const result = await this.routeToolCall('mcp__session__get_session_info', {});
      if (control && (this.answerDelivery !== control || !control.isActive())) return;
      reply({ type: 'tool_execute_response', requestId: request.requestId, result });
    } catch (error) {
      reply({ type: 'tool_execute_response', requestId: request.requestId,
        result: { content: error instanceof Error ? error.message : String(error), isError: true } });
    }
  }

  private async acquireModelRequest(requestId: unknown): Promise<void> {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) || this.modelRequests.has(requestId)) throw new Error('Invalid model request identity');
    const reply = this.createBridgeReply(), owner = this.subprocess;
    const limiter = this.config.modelRequestLimiter;
    if (!limiter || !this.modelQuota || !owner) { reply({ type: 'model_request_granted', requestId, error: 'Host model quota unavailable' }); return; }
    const request: { controller: AbortController; lease?: ModelRequestLease } = { controller: new AbortController() };
    this.modelRequests.set(requestId, request);
    try {
      const session = this.config.session;
      const runOwner = `${this.config.workspace.id}/${session?.executionRootSessionId ?? session?.parentSessionId ?? session?.id ?? this._sessionId}`;
      const lease = await limiter(this.modelQuota, runOwner, request.controller.signal);
      if (request.controller.signal.aborted || this.subprocess !== owner || this.modelRequests.get(requestId) !== request) { lease.release(); return; }
      request.lease = lease;
      reply({ type: 'model_request_granted', requestId });
    } catch {
      this.modelRequests.delete(requestId);
      reply({ type: 'model_request_granted', requestId, error: 'Model request cancelled before dispatch' });
    }
  }

  private cancelModelRequests(): void {
    for (const request of this.modelRequests.values()) { request.controller.abort(); request.lease?.release(); }
    this.modelRequests.clear();
  }

  private async handleToolExecuteRequest(request: {
    requestId: string;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId?: string;
    sdkMessageId?: string;
    sdkTurnAnchor?: string;
    answerRunId?: string;
  }): Promise<void> {
    const reply = this.createBridgeReply();
    const control = this.answerDelivery;
    const answerBlock = answerToolBlock(control, this.answerAccepted, request.toolName, request.answerRunId);
    if (answerBlock) {
      reply({ type: 'tool_execute_response', requestId: request.requestId, result: { content: answerBlock, isError: true } });
      return;
    }
    if (isSubmitAnswer(request.toolName)) {
      const ctx = { ...this.getSessionToolContext(), submitAnswer: async (markdown: string, artifactVersionTitle?: string) => {
        if (!control || !request.toolCallId || !request.sdkMessageId || !request.sdkTurnAnchor) {
          throw new Error('Answer delivery requires an active SDK message and branch anchor.');
        }
        await control.submit({ markdown, artifactVersionTitle, toolCallId: request.toolCallId, sdkMessageId: request.sdkMessageId, sdkTurnAnchor: request.sdkTurnAnchor });
        this.answerAccepted = true;
        this.abortReason = AbortReason.AnswerSubmitted;
      } };
      const def = SESSION_TOOL_REGISTRY.get('submit_answer');
      const result = await def!.handler!(ctx, request.args);
      reply({ type: 'tool_execute_response', requestId: request.requestId, result: { content: result.content, isError: !!result.isError } });
      return;
    }
    // Defense in depth: source execution is never allowed to bypass preparation.
    const prereqResult = this.prerequisiteManager.checkPrerequisites(request.toolName);
    if (!prereqResult.allowed) {
      const reason = prereqResult.blockReason
        ?? `Source "${prereqResult.sourceGuide?.sourceSlug ?? request.toolName}" usage instructions were not prepared; the requested tool was not executed.`;
      reply({
        type: 'tool_execute_response',
        requestId: request.requestId,
        result: { content: reason, isError: true },
      });
      return;
    }

    try {
      const result = await this.routeToolCall(request.toolName, request.args);
      reply({
        type: 'tool_execute_response',
        requestId: request.requestId,
        result,
      });
    } catch (error) {
      reply({
        type: 'tool_execute_response',
        requestId: request.requestId,
        result: {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
        },
      });
    }
  }

  /**
   * Route a proxy tool call to the appropriate handler based on tool name.
   *
   * - Session tools (SubmitPlan, config_validate, etc.) -> session-tools-core handlers
   * - call_llm -> preExecuteCallLlm (BaseAgent)
   * - mcp__* tools -> MCP server proxy (TODO)
   * - api_* tools -> API source proxy (TODO)
   *
   * Returns a text-only or multimodal result matching the subprocess protocol.
   */
  private async routeToolCall(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ProxyToolExecutionResult> {
    // Session-scoped tools may be MCP-prefixed or canonical.
    // Normalize the prefix before dispatching to the canonical registry.
    const strippedName = toolName.startsWith('mcp__session__')
      ? toolName.slice('mcp__session__'.length)
      : toolName;

    if (SESSION_TOOL_NAMES.has(strippedName)) {
      return this.executeSessionTool(strippedName, args);
    }

    // MCP source tools — route through centralized pool
    if (this.mcpPool?.isProxyTool(toolName)) {
      return this.mcpPool.callTool(toolName, args);
    }

    // Unknown tool
    return {
      content: `Unknown proxy tool: ${toolName}`,
      isError: true,
    };
  }

  /**
   * Get or create a SessionToolContext for executing session-scoped tools.
   * Cached per agent instance since the workspace/session don't change.
   */
  private noteLearnedImageSupport(modelId: string): void {
    const runtime = getBackendRuntime(this.config);
    const models = [...(runtime.customModels ?? [])];
    const index = models.findIndex(model =>
      connectionModelIdsMatch(typeof model === 'string' ? model : model.id, modelId),
    );
    const learned = { id: modelId, imageSupport: 'auto' as const, learnedSupportsImages: false as const };
    if (index === -1) models.push(learned);
    else {
      const current = models[index]!;
      models[index] = typeof current === 'string'
        ? { id: current, imageSupport: 'auto', learnedSupportsImages: false }
        : { ...current, imageSupport: 'auto', learnedSupportsImages: false };
    }
    this.config = {
      ...this.config,
      runtime: { ...runtime, customModels: models },
    };
    if (this._sessionToolContext) {
      this._sessionToolContext.supportsImages = false;
    }
  }

  currentModelSupportsImages(): boolean {
    return this.resolveCurrentModelSupportsImages();
  }

  private resolveCurrentModelSupportsImages(): boolean {
    const modelId = this.config.model || '';
    const runtime = getBackendRuntime(this.config);
    const registeredModel = getModelById(modelId);
    return resolveModelImageSupportFromCatalog({
      modelId,
      modelName: registeredModel?.name,
      models: runtime.customModels,
      endpointSupportsImages: runtime.customEndpoint?.supportsImages,
      allowCatalogLookup: usesBuiltInPiCatalogLookup({
        customEndpoint: runtime.customEndpoint,
      }),
    }).supportsImages;
  }

  private getSessionToolContext(): SessionToolContext {
    if (this._sessionToolContext) {
      // The project directory can change while the agent stays alive.
      this._sessionToolContext.workingDirectory = this.config.session?.workingDirectory;
      this._sessionToolContext.supportsImages = this.resolveCurrentModelSupportsImages();
      this._sessionToolContext.permissionMode = this.permissionManager.getPermissionMode();
      this._sessionToolContext.consumeDeveloperFeedbackApproval = (approvalToken: string, message: string) => {
        if (this.approvedDeveloperFeedbackMessages.get(approvalToken) !== message) return false;
        this.approvedDeveloperFeedbackMessages.delete(approvalToken);
        return true;
      };
      return this._sessionToolContext;
    }

    const sessionId = this.config.session?.id || '';
    const workspacePath = this.config.workspace.rootPath;
    const workspaceId = this.config.workspace.id;
    const supportsImages = this.resolveCurrentModelSupportsImages();
    this._sessionToolContext = createClaudeContext({
      sessionId,
      workspacePath,
      workspaceId,
      workingDirectory: this.config.session?.workingDirectory,
      supportsImages,
      permissionMode: this.permissionManager.getPermissionMode(),
      onPlanSubmitted: (planPath: string) => {
        setLastPlanFilePath(sessionId, planPath);
        this.onPlanSubmitted?.(planPath);
      },
      onAuthRequest: (request: unknown) => {
        this.onAuthRequest?.(request as any);
      },
      onClarifyRequest: (ask) => this.onClarifyRequest?.(ask) ?? {
        accepted: false,
        reason: 'Clarification is not available in this context. Continue with your best current understanding.',
      },
    });
    this._sessionToolContext.consumeDeveloperFeedbackApproval = (approvalToken: string, message: string) => {
      if (this.approvedDeveloperFeedbackMessages.get(approvalToken) !== message) return false;
      this.approvedDeveloperFeedbackMessages.delete(approvalToken);
      return true;
    };

    // Attach session self-management bindings (lazy getters from callback registry)
    attachSessionSelfManagementBindings(this._sessionToolContext, sessionId);

    return this._sessionToolContext;
  }

  /**
   * Execute a session-scoped tool by name.
   * Uses the canonical registry from @craft-agent/session-tools-core.
   */
  private readonly sessionToolControllers = new Set<AbortController>();

  private async executeSessionTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ProxyToolExecutionResult> {
    try {
      // call_llm uses the shared pre-execution pipeline from BaseAgent
      if (toolName === 'call_llm') {
        try {
          const result = await this.preExecuteCallLlm(args);
          return { content: result.text || '(Model returned empty response)', isError: false };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: `call_llm failed: ${msg}`, isError: true };
        }
      }

      // spawn_session uses the shared pre-execution pipeline from BaseAgent
      if (toolName === 'spawn_session') {
        try {
          const result = await this.preExecuteSpawnSession(args);
          return { content: JSON.stringify(result, null, 2), isError: false };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: wrapSpawnSessionToolError(msg), isError: true };
        }
      }

      // browser_tool — single CLI-like tool for all browser actions
      if (toolName === 'browser_tool') {
        const callbacks = getSessionScopedToolCallbacks(this._sessionId);
        const browserFns = callbacks?.browserPaneFns;
        if (!browserFns) {
          return { content: 'Browser window controls are not available. This tool requires the desktop app.', isError: true };
        }

        try {
          const result = await executeBrowserToolCommand({
            command: (args.command as string | string[]) ?? '',
            fns: browserFns,
            sessionId: this._sessionId,
          });

          let content = result.output;
          if (result.image) {
            const sessionPath = getSessionPath(this.config.workspace.rootPath, this._sessionId);
            const imageBuffer = Buffer.from(result.image.data, 'base64');
            const ext = result.image.mimeType === 'image/jpeg' ? 'jpg' : 'png';
            const saved = saveBinaryResponse(sessionPath, `browser-screenshot.${ext}`, imageBuffer, result.image.mimeType);

            if (saved.type === 'file_download') {
              content += [
                '',
                `Saved screenshot: ${saved.path}`,
                '',
                '```image-preview',
                JSON.stringify({
                  src: saved.path,
                  title: 'Browser Screenshot',
                }, null, 2),
                '```',
              ].join('\n');
            } else {
              content += `\n\n[Screenshot captured (${Math.round(result.image.sizeBytes / 1024)}KB ${result.image.mimeType}) but failed to save: ${saved.error}]`;
            }
          }

          return { content, isError: false };
        } catch (error) {
          // Branch on `err.code` (string), not `instanceof CodedError` — the
          // transport reconstructs a plain Error on the receiving side, so
          // class identity is lost across the wire.
          const rawCode = (error as { code?: unknown } | null)?.code;
          const code = typeof rawCode === 'string' ? rawCode : '';
          const msg = error instanceof Error ? error.message : String(error);
          const friendly = mapBrowserToolErrorCode(code) ?? msg;
          return { content: friendly, isError: true };
        }
      }

      const def = SESSION_TOOL_REGISTRY.get(toolName);
      if (!def) {
        return { content: `Unknown session tool: ${toolName}`, isError: true };
      }
      if (!def.handler) {
        return {
          content: `Session tool '${toolName}' is backend-executed (${def.executionMode}) but has no PiAgent adapter implementation.`,
          isError: true,
        };
      }

      const ctx = this.getSessionToolContext();
      const controller = new AbortController();
      this.sessionToolControllers.add(controller);
      let result: SessionToolResult;
      try {
        result = await def.handler({ ...ctx, signal: controller.signal,
          refreshSkills: () => this.noteSkillMarkdownMutation(join(ctx.workspacePath, 'skills', String(args.slug ?? 'installed'), 'SKILL.md')),
        }, toolName === 'skill_install' || toolName === 'skill_inspect' ? def.inputSchema.parse(args) : args);
      } finally { this.sessionToolControllers.delete(controller); }
      // Preserve MCP-compatible text/image blocks all the way into Pi's model
      // context. The first block is always text, so older string-only event/UI
      // consumers still receive the structured envelope and artifact paths.
      return {
        content: result.content,
        isError: !!result.isError,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.debug(`Session tool ${toolName} failed: ${msg}`);
      return { content: `Session tool error: ${msg}`, isError: true };
    }
  }



  /**
   * Handle session_tool_completed from subprocess.
   *
   * NOTE: For proxy-executed session tools, callbacks (onPlanSubmitted, etc.)
   * are already fired by executeSessionTool() via the SessionToolContext.
   * The subprocess sends this event because handleSessionEvent() detects the
   * mcp__session__ prefix, but we intentionally skip handleSessionMcpToolCompletion()
   * here to avoid double-firing callbacks.
   */
  private handleSessionToolCompleted(msg: Record<string, unknown>): void {
    const toolName = msg.toolName as string;
    const isError = msg.isError as boolean;
    this.debug(`Session tool completed: ${toolName} (isError=${isError})`);
    // Callbacks already handled by executeSessionTool() — no-op.
  }

  /**
   * Handle mini_completion_result from subprocess.
   */
  private handleMiniCompletionResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const text = msg.text as string | null;
    const pending = this.pendingMiniCompletions.get(id);
    if (pending) {
      this.pendingMiniCompletions.delete(id);
      pending.resolve(text);
    }
  }

  /**
   * Handle ensure_session_ready_result from subprocess.
   */
  private handleEnsureSessionReadyResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const sessionId = (msg.sessionId as string | null) ?? null;
    const pending = this.pendingEnsureSessionReady.get(id);
    if (!pending) return;

    this.pendingEnsureSessionReady.delete(id);
    if (sessionId && this.piSessionId !== sessionId) {
      this.piSessionId = sessionId;
      this.config.onSdkSessionIdUpdate?.(sessionId);
    }
    pending.resolve(sessionId);
  }

  /**
   * Handle compact_result from subprocess.
   */
  private handleCompactResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const success = Boolean(msg.success);
    const pending = this.pendingCompactions.get(id);
    if (!pending) return;

    this.pendingCompactions.delete(id);
    if (!success) {
      pending.reject(new Error(String(msg.errorMessage || 'Compaction failed')));
      return;
    }

    // Manual compaction can complete without a forwarded compaction_end event.
    // Its summary is a new model context, so all source guides must be replayed.
    this.resetPrerequisiteState();

    const raw = msg.result as Record<string, unknown> | undefined;
    if (!raw) {
      pending.resolve(null);
      return;
    }

    pending.resolve({
      summary: String(raw.summary || ''),
      firstKeptEntryId: String(raw.firstKeptEntryId || ''),
      tokensBefore: Number(raw.tokensBefore || 0),
    });
  }

  /**
   * Handle set_auto_compaction_result from subprocess.
   */
  private handleSetAutoCompactionResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const success = Boolean(msg.success);
    const pending = this.pendingAutoCompactionToggles.get(id);
    if (!pending) return;

    this.pendingAutoCompactionToggles.delete(id);
    if (!success) {
      pending.reject(new Error(String(msg.errorMessage || 'Failed to set auto-compaction')));
      return;
    }

    pending.resolve(Boolean(msg.enabled));
  }

  /**
   * Handle update_runtime_config_result from subprocess.
   */
  private handleRuntimeConfigUpdateResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const success = Boolean(msg.success);
    const pending = this.pendingRuntimeConfigUpdates.get(id);
    if (!pending) return;

    this.pendingRuntimeConfigUpdates.delete(id);
    if (!success) {
      pending.reject(new Error(String(msg.errorMessage || 'Runtime config update failed')));
      return;
    }

    pending.resolve(Boolean(msg.updated ?? true));
  }

  /**
   * Handle subprocess exit.
   */
  private observeBridgeRequest(operation: Promise<void>, owner: ChildProcess | null): void {
    void operation.catch(error => {
      this.debug(`Pi bridge request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (owner) this.failSubprocessTransport(owner, 'bridge request failed');
    });
  }

  private failSubprocessTransport(child: ChildProcess, reason: string): void {
    if (this.subprocess !== child) return;
    this.debug(`Pi transport failed: ${reason}`);
    this.handleSubprocessExit(null, reason);
    try {
      child.kill('SIGKILL');
    } catch {
      // Child already exited or failed to spawn (pid === undefined)
    }
  }

  private handleSubprocessExit(code: number | null, signal: string | null): void {
    this.cancelModelRequests();
    this.sourceToolRegistrationReady = false;
    this.sentProxyTools = null;
    ++this.subprocessEpoch;
    this.debug(`Pi subprocess exited: code=${code}, signal=${signal}`);

    this.subprocess = null;
    this.readline?.close();
    this.readline = null;
    this.subprocessReadyReject?.(new Error(`Pi subprocess exited unexpectedly (${signal ?? code})`));
    this.subprocessReadyReject = null;
    this.resetSubprocessErrorDedup();
    this.subprocessReady = null;
    this.subprocessReadyResolve = null;

    // If we were processing, emit error + complete
    if (this._isProcessing) {
      const exitReason = signal ? `signal ${signal}` : `code ${code}`;
      this.eventQueue.enqueue({
        type: 'typed_error',
        error: this.parsePiError(new Error(`Pi subprocess exited unexpectedly (${exitReason})`)),
      });
      this.eventQueue.complete();
    }

    // Reject pending mini completions with error (not null) so callers
    // get a meaningful error instead of silently returning "no response"
    const exitReason = signal ? `signal ${signal}` : `code ${code}`;
    this.rejectPendingSubprocessRequests(`Pi subprocess exited unexpectedly (${exitReason})`, 'Pi subprocess exited');

    // Drop any cached pre-tool metadata for the dead subprocess.
    this.preToolMetadataByCallId.clear();
    this.pendingSkillMutationByCallId.clear();
    // The replacement process has a fresh context and cannot acknowledge
    // preparations or Read calls owned by its predecessor.
    this.resetPrerequisiteState();
  }

  private rejectPendingSubprocessRequests(reason: string, toolReason = reason): void {
    for (const [, pending] of this.pendingMiniCompletions) {
      pending.reject(new Error(reason));
    }
    this.pendingMiniCompletions.clear();

    // Reject pending llm_query calls (call_llm in-flight during subprocess exit/teardown)
    for (const [, pending] of this.pendingLlmQueries) {
      pending.reject(new Error(reason));
    }
    this.pendingLlmQueries.clear();
    for (const reject of this.pendingProgressInterrupts.values()) reject(reason);
    this.pendingProgressInterrupts.clear();

    // Reject pending ensure_session_ready requests
    for (const [, pending] of this.pendingEnsureSessionReady) {
      pending.reject(new Error(reason));
    }
    this.pendingEnsureSessionReady.clear();

    // Reject pending compact/toggle requests
    for (const [, pending] of this.pendingCompactions) {
      pending.reject(new Error(reason));
    }
    this.pendingCompactions.clear();

    for (const [, pending] of this.pendingAutoCompactionToggles) {
      pending.reject(new Error(reason));
    }
    this.pendingAutoCompactionToggles.clear();

    for (const [, pending] of this.pendingRuntimeConfigUpdates) {
      pending.reject(new Error(reason));
    }
    this.pendingRuntimeConfigUpdates.clear();

    // Reject all pending tool executions
    for (const [, pending] of this.pendingToolExecutions) {
      pending.reject(new Error(toolReason));
    }
    this.pendingToolExecutions.clear();
  }

  /**
   * Ask subprocess to create/verify the primary session (without sending a prompt)
   * and return the active Pi session ID.
   */
  private async requestEnsureSessionReady(): Promise<string | null> {
    await this.ensureSubprocess();

    const id = `ensure-ready-${++this.rpcIdCounter}`;
    const timeoutMs = 15_000;

    return new Promise<string | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingEnsureSessionReady.delete(id);
        reject(new Error(`ensure_session_ready timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingEnsureSessionReady.set(id, {
        resolve: (sessionId) => {
          clearTimeout(timer);
          resolve(sessionId);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({ type: 'ensure_session_ready', id });
    });
  }

  /**
   * Ask subprocess to compact the active session context.
   */
  private async requestCompact(customInstructions?: string): Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number } | null> {
    await this.ensureSubprocess();

    const id = `compact-${++this.rpcIdCounter}`;
    // GPT-backed Pi compactions on large conversations can legitimately take 60-120s
    // (single blocking OpenAI summary call, no progress stream). 5 min covers realistic
    // cases; truly hung subprocesses are caught by the stdio death watchdog.
    const timeoutMs = 300_000;

    return new Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number } | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCompactions.delete(id);
        reject(new Error(`compact timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingCompactions.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({ type: 'compact', id, customInstructions });
    });
  }

  /**
   * Ask subprocess to enable/disable auto-compaction.
   */
  private async requestSetAutoCompaction(enabled: boolean, alreadyReady = false): Promise<boolean> {
    if (!alreadyReady) await this.ensureSubprocess();

    const id = `set-auto-compaction-${++this.rpcIdCounter}`;
    const timeoutMs = 15_000;

    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAutoCompactionToggles.delete(id);
        reject(new Error(`set_auto_compaction timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingAutoCompactionToggles.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({ type: 'set_auto_compaction', id, enabled });
    });
  }

  /**
   * Ask subprocess to refresh runtime-affecting custom endpoint config in-place.
   */
  private async handleAnySearchApiKeyRequest(msg: { id?: unknown }): Promise<void> {
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (!id) return;
    let apiKey = '';
    try {
      apiKey = (await getCredentialManager().getAnySearchApiKey()) ?? '';
    } catch (error) {
      this.debug(`Failed to read AnySearch API key: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.send({ type: 'anysearch_api_key_result', id, apiKey });
  }

  private async handleSearchSettingsRequest(msg: { id?: unknown; provider?: unknown }): Promise<void> {
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (!id) return;
    try {
      if (msg.provider === undefined) {
        const { getSearchSettings } = await import('../config/storage.ts');
        this.send({ type: 'search_settings_result', id, settings: getSearchSettings() });
      } else {
        const { isSearchProviderId } = await import('../config/search-settings.ts');
        if (!isSearchProviderId(msg.provider) || msg.provider === 'native') throw new Error('Invalid provider');
        const apiKey = await getCredentialManager().getSearchProviderApiKey(msg.provider);
        this.send({ type: 'search_settings_result', id, apiKey: apiKey ?? '' });
      }
    } catch {
      this.send({ type: 'search_settings_result', id, error: 'Search settings unavailable' });
    }
  }

  private async requestRuntimeConfigUpdate(update: BackendRuntimeUpdate): Promise<boolean> {
    if (!this.subprocess) return true;

    const id = `runtime-config-${++this.rpcIdCounter}`;
    const timeoutMs = 15_000;
    const runtime = update.runtime ?? {};

    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRuntimeConfigUpdates.delete(id);
        reject(new Error(`update_runtime_config timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingRuntimeConfigUpdates.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({
        type: 'update_runtime_config',
        id,
        model: update.model,
        providerType: update.providerType,
        authType: update.authType,
        baseUrl: runtime.baseUrl,
        customEndpoint: runtime.customEndpoint,
        customModels: runtime.customModels,
        imagePixelBudget: runtime.imagePixelBudget,
        imageMaxBytes: runtime.imageMaxBytes,
        imageMaxDimension: runtime.imageMaxDimension,
        imageTokenFamily: runtime.imageTokenFamily,
        vlHighResolutionImages: runtime.vlHighResolutionImages,
        imageMaxPixels: runtime.imageMaxPixels,
      });
    });
  }

  /**
   * Ensure branched Pi sessions are backend-ready before first user message.
   * Called by SessionManager during branch creation to avoid creating
   * transcript-only branches without real Pi session context.
   */
  async prepareExecutionRecovery(): Promise<void> {
    if (!this.config.toolResultRecovery) throw new Error('Tool recovery plan is unavailable');
    const sessionId = await this.requestEnsureSessionReady();
    if (sessionId !== this.config.toolResultRecovery.sdkSessionId) throw new Error('Tool recovery changed the SDK session identity');
    this.config.toolResultRecovery = undefined;
  }

  override async ensureBranchReady(): Promise<void> {
    const isBranchedSession = !!this.config.session?.branchFromMessageId;
    if (!isBranchedSession) return;

    // Branched sessions must include parent session path metadata for Pi forking.
    if (!this.config.session?.branchFromSessionPath) {
      throw new Error('Pi branch preflight failed: missing branchFromSessionPath metadata');
    }

    const sessionId = await this.requestEnsureSessionReady();
    if (!sessionId) {
      throw new Error('Pi branch preflight failed: subprocess did not provide a session ID');
    }

    if (this.piSessionId !== sessionId) {
      this.piSessionId = sessionId;
      this.config.onSdkSessionIdUpdate?.(sessionId);
    }
  }

  // ============================================================
  // Chat (AsyncGenerator backed by the subprocess event queue)
  // ============================================================

  protected async *chatImpl(
    messageParam: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent> {
    let message = messageParam;
    if (this.workingDirectoryChanged) await this.refreshWorkingDirectory();
    // Reset state for new turn
    this._isProcessing = true;
    this.abortReason = undefined;
    this.eventQueue.reset();
    this.currentUserMessage = message;
    this.adapter.startTurn();
    this.adapter.setPresentationProtocol(this.config.presentationProtocol ?? 'legacy');
    // natural-v1: the final tool-free message is the answer. The boundary only
    // strips a stray legacy marker; display no longer depends on it.
    this.adapter.setHostAnswerBoundary(!!this.answerDelivery && !this.answerDelivery.coordinationOnly);

    // Refresh session-scoped tool callbacks (for SubmitPlan, source auth, etc.)
    // IMPORTANT: merge (don't replace) so SessionManager-provided browserPaneFns
    // survives across turns.
    const sessionId = this.config.session?.id;
    if (sessionId) {
      mergeSessionScopedToolCallbacks(sessionId, {
        onPlanSubmitted: (planPath) => this.onPlanSubmitted?.(planPath),
        onAuthRequest: (request) => this.onAuthRequest?.(request),
        queryFn: (request) => this.queryLlm(request),
      });
    }

    try {
      // Ensure subprocess is spawned and ready
      try {
        await this.ensureSubprocess();
      } catch (subprocessError) {
        // Reauthenticating should resume the same chat and its existing history.
        if (subprocessError instanceof ChatGptCredentialError) throw subprocessError;
        const errorMsg = subprocessError instanceof Error ? subprocessError.message : String(subprocessError);
        this.debug(`Failed to spawn Pi subprocess: ${errorMsg}`);

        // If resume failed, clear and try fresh
        if (this.piSessionId && !options?.isRetry && this._isProcessing && !this.abortReason) {
          this.piSessionId = null;
          this.killSubprocess();
          this.clearSessionForRecovery();

          const recoveryContext = this.buildRecoveryContext();
          if (recoveryContext) {
            message = recoveryContext + message;
            this.debug('Injected recovery context into message');
          }

          await this.ensureSubprocess();
        } else {
          throw subprocessError;
        }
      }

      if (!this._isProcessing || this.abortReason) return;
      // Long-lived subprocesses outlast short OAuth tokens (Copilot ~30 min,
      // Kimi Code); refresh before the turn instead of failing it with a 401.
      await this.refreshOAuthIfExpiring('before turn');
      if (!this._isProcessing || this.abortReason) return;
      // Keep registered proxy tools aligned with live session capabilities
      // (permission mode, active task/run bindings, GitHub App auth, sources, answer delivery).
      // nextProxyToolsPayload hashes the payload and skips sending when unchanged.
      await this.refreshGitHubAppConnection();
      if (!this._isProcessing || this.abortReason) return;
      this.syncProxyTools();
      const trimmedMessage = message.trim();
      const compactMatch = trimmedMessage.match(/^\/compact(?:\s+([\s\S]+))?$/i);
      if (compactMatch) {
        const customInstructions = compactMatch[1]?.trim() || undefined;
        const compactResult = await this.requestCompact(customInstructions);
        if (compactResult) {
          yield {
            type: 'info',
            message: `Compacted context to fit within limits (from ~${compactResult.tokensBefore.toLocaleString()} tokens)`,
          };
        } else {
          yield { type: 'info', message: 'Compacted context to fit within limits' };
        }
        yield { type: 'complete' };
        return;
      }

      // Build system prompt
      const projectContext = this.getPinnedProjectContext();
      const promptCaps = this.computeSessionCapabilityFlags();
      const systemPrompt = getSystemPrompt(
        undefined, // pinnedPreferencesPrompt
        this.config.debugMode,
        this.config.workspace.rootPath,
        this.config.session?.workingDirectory,
        this.config.systemPromptPreset,
        'Selection Backend', // backendName
        getCoAuthorPreference(), // respect user's includeCoAuthoredBy preference (#576)
        projectContext ?? undefined,
        // Pi sessions support runtime model switching but cannot safely rebuild
        // their registered tool schemas. Keep the prompt aligned with the strict,
        // provider-neutral schemas registered by pi-agent-server.
        false,
        this.config.session?.swarmEnabled === true && !complexCapabilityError(this.config.session, 'delegate'),
        {
          hasSources: promptCaps.hasSources,
          hasOrchestration: promptCaps.hasOrchestration,
          hasActiveTaskRun: promptCaps.hasActiveTaskRun,
          hasConfigDocs: false,
          hasSessionManagementGuide: false,
        },
      );

      // Build context from sources
      const sourceContext = this.sourceManager.formatSourceState();

      const promptModeDiagnostics = getPermissionModeDiagnostics(this._sessionId)
      this.debug(
        `[ModeSnapshot] sessionId=${this._sessionId} chatPrompt mode=${promptModeDiagnostics.permissionMode} ` +
        `modeVersion=${promptModeDiagnostics.modeVersion} changedBy=${promptModeDiagnostics.lastChangedBy} changedAt=${promptModeDiagnostics.lastChangedAt}`
      )

      // Build context parts using centralized PromptBuilder, split into stable
      // vs volatile (issue #862). Stable blocks (workspace capabilities, working
      // directory) stay in the cached system prefix; volatile blocks (date/time,
      // session_state, source state) ride the user-message tail so a per-turn
      // re-stamp doesn't invalidate the prompt cache. buildVolatileContextParts
      // consumes the one-shot mode-change signal, so it is called exactly once.
      const plansFolderPath = this.config.isolatedOfficeDocumentPath
        ? join(this.config.isolatedShellDirectory!, '.qa', 'plans') : getSessionPlansPath(this.config.workspace.rootPath, this._sessionId);
      const dataFolderPath = this.config.isolatedOfficeDocumentPath
        ? join(this.config.isolatedShellDirectory!, '.qa') : undefined;
      // Pi respawns on folder changes. sdkCwd can still point at the old transcript directory.
      const stableParts = this.promptBuilder.buildStableContextParts(this.resolvedCwd());
      stableParts.push(buildPiExecutionScope(this.config.session, this._sessionId));
      const volatileParts = this.promptBuilder.buildVolatileContextParts(
        {
          plansFolderPath,
          dataFolderPath,
          imageInput: this.resolveCurrentModelSupportsImages(),
        },
        sourceContext
      );

      // Process attachments
      const attachmentParts: string[] = [];
      const images: Array<{ type: string; data: string; mimeType: string }> = [];
      const hydratedAttachments = await hydrateAndTranscodeAttachments(attachments) || [];
      const missingImages = imageAttachmentsMissingBytes(hydratedAttachments);
      if (missingImages.length > 0) {
        const names = missingImages.map(att => att.name).join(', ');
        throw new Error(`image_bytes_unavailable: Image bytes could not be loaded for the model request: ${names}.`);
      }
      for (const att of hydratedAttachments) {
        const isImage = att.type === 'image' || att.mimeType?.startsWith('image/') === true
        if (isImage && att.base64) {
          images.push({
            type: 'image',
            data: att.base64,
            mimeType: att.mimeType || 'image/png',
          });
          const prompt = buildAttachedImagePrompt(att)
          if (prompt) attachmentParts.push(prompt);
        } else if (att.mimeType === 'application/pdf' && att.storedPath) {
          attachmentParts.push(`[Attached PDF: ${att.name}]\n[Stored at: ${att.storedPath}]`);
        } else if (att.type === 'office' && att.storedPath) {
          attachmentParts.push(
            `[Attached Office document: ${att.name}]\n` +
            `[Stored at: ${att.storedPath}]`,
          );
        } else if (att.storedPath) {
          let pathInfo = `[Attached file: ${att.name}]\n[Stored at: ${att.storedPath}]`;
          if (att.markdownPath) {
            pathInfo += `\n[Markdown version: ${att.markdownPath}]`;
          }
          attachmentParts.push(pathInfo);
        }
      }

      // System prompt carries tool-loop-stable context (issue #862): the system
      // block is pi-ai's cache prefix before all history. An explicitly selected
      // writing skill changes that prefix for one turn; volatile blocks still
      // ride the user-message tail instead — exactly as the Claude path already
      // does (buildTextPrompt / buildSDKUserMessage append context to the tail).
      const fullSystemPrompt = [
        systemPrompt,
        ...stableParts,
        this.answerDelivery?.coordinationOnly ? COORDINATION_TURN_PROMPT : this.answerDelivery ? ANSWER_DELIVERY_PROMPT : this.config.presentationProtocol === 'marker-v1' ? MARKER_ANSWER_PROMPT : undefined,
      ].filter(Boolean).join('\n\n');

      // User message: volatile context + attachments + the actual message
      // (skill read directive is already prepended to message by BaseAgent.chat())
      const userParts = [
        ...volatileParts,
        ...attachmentParts,
        message,
      ].filter(Boolean);
      const userMessage = userParts.join('\n\n');

      // Send prompt to subprocess
      const turnId = `turn-${++this.rpcIdCounter}`;
      this.send({
        type: 'prompt',
        presentationProtocol: this.config.presentationProtocol,
        answerRunId: this.answerDelivery?.runId,
        answerRecovery: this.answerDelivery?.recovery,
        answerCoordinationOnly: this.answerDelivery?.coordinationOnly,
        id: turnId,
        message: userMessage,
        userTextOffset: userMessage.length - message.length,
        systemPrompt: fullSystemPrompt,
        images: images.length > 0 ? images : undefined,
      });

      // Yield events as they arrive. The source-activation drain controller
      // captures a pending restart on the first triggering tool_result and
      // drains sibling tool_results from the same parallel-tool batch before
      // firing `source_activated` + `forceAbort` — Pi's subprocess only picks
      // up new proxy tools on the next handlePrompt, so the restart is needed
      // here too. Without the drain, sibling tool_results from parallel
      // source_test calls are lost (#790).
      const sourceActivationDrain = new SourceActivationDrainController('fire-on-non-tool-result');
      for await (const event of this.eventQueue.drain()) {
        // Pre-yield check: when we're past capture and the incoming event is
        // not a tool_result, fire BEFORE yielding it (the event belongs to
        // the about-to-be-aborted next turn — letting it through would leak
        // a fragment of the cancelled response into the session journal).
        const preFire = sourceActivationDrain.shouldFireBeforeEvent(event);
        if (preFire) {
          this.debug(`source_test activated "${preFire.sourceSlug}", drained sibling tool_results, restarting turn`);
          yield preFire;
          this.forceAbort(AbortReason.SourceActivated);
          return;
        }

        if (sourceActivationDrain.observe(event, () => this.consumePendingSourceActivationRestart())) {
          yield event;
          continue;
        }

        yield event;
      }

      // Stream-end fallback: queue drained naturally with a captured restart
      // still pending. Fire and return (no further events expected).
      const sourceActivationFireAtEnd = sourceActivationDrain.shouldFireAtBoundary();
      if (sourceActivationFireAtEnd) {
        this.debug(`source_test activated "${sourceActivationFireAtEnd.sourceSlug}", stream ended with pending restart, restarting turn`);
        yield sourceActivationFireAtEnd;
        this.forceAbort(AbortReason.SourceActivated);
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('abort')) {
        if (this.abortReason === AbortReason.PlanSubmitted
          || this.abortReason === AbortReason.AuthRequest
          || this.abortReason === AbortReason.Clarification) {
          return;
        }
        return;
      }

      const errorObj = error instanceof Error ? error : new Error(String(error));
      const typedError = this.parsePiError(errorObj);

      if (typedError.code !== 'unknown_error') {
        yield { type: 'typed_error', error: typedError };
      } else {
        yield { type: 'error', message: errorObj.message };
      }

      yield { type: 'complete' };
    } finally {
      this._isProcessing = false;
    }
  }

  // ============================================================
  // Permission Handling
  // ============================================================

  /**
   * Respond to a pending permission request.
   * Permission checking now happens in the main process, so this resolves locally.
   */
  respondToPermission(requestId: string, allowed: boolean, alwaysAllow?: boolean): void {
    const pending = this.pendingPermissions.get(requestId);
    if (pending) {
      this.pendingPermissions.delete(requestId);
      // "Always allow" remembers only this exact command / directory / tool for
      // the rest of the session (see smart-confirm rememberKeys).
      if (allowed && alwaysAllow && pending.rememberKey) {
        this.permissionManager.rememberApproval(pending.rememberKey);
        this.debug(`Remembered approval for session: ${pending.rememberKey}`);
      }
      pending.resolve(allowed);
    }
  }

  // ============================================================
  // Model Forwarding
  // ============================================================

  async updateRuntimeConfig(update: BackendRuntimeUpdate): Promise<boolean> {
    const previousModel = this.getModel();
    const previousRuntime = getBackendRuntime(this.config);

    this.config = {
      ...this.config,
      providerType: update.providerType ?? this.config.providerType,
      authType: update.authType ?? this.config.authType,
      model: update.model,
      runtime: {
        ...previousRuntime,
        ...(update.runtime ?? {}),
      },
    };
    this._model = update.model;
    this.adapter.setCallLlmDefaultModel(update.model);
    this.applyCatalogContextWindow(update.model);

    if (!this.subprocess) {
      this.debug(`Runtime config updated locally (no subprocess): ${previousModel} → ${update.model}`);
      return true;
    }

    const updated = await this.requestRuntimeConfigUpdate({
      ...update,
      providerType: this.config.providerType,
      authType: this.config.authType,
      runtime: getBackendRuntime(this.config),
    });
    if (updated) this.setThinkingLevel(this.getThinkingLevel());
    this.debug(`Runtime config refreshed in subprocess: ${previousModel} → ${update.model}`);
    return updated;
  }

  private applyCatalogContextWindow(modelId: string): void {
    const contextWindow = resolveRuntimeModelContextWindow({
      modelId,
      stored: resolveCustomModelContextWindow(getBackendRuntime(this.config).customModels, modelId),
      known: lookupKnownModelContextWindow(modelId),
      registry: getModelById(modelId)?.contextWindow,
    });
    if (!contextWindow) return;
    this.usageTracker.setContextWindow(contextWindow);
    this.adapter.setContextWindow(contextWindow);
  }

  override setModel(model: string): void {
    const previousModel = this.getModel();
    super.setModel(model);
    this.adapter.setCallLlmDefaultModel(model);
    this.applyCatalogContextWindow(model);
    // Forward to subprocess so it uses the new model on next turn
    if (this.subprocess) {
      this.debug(`Forwarding model change to subprocess: ${previousModel} → ${model}`);
      this.send({ type: 'set_model', model });
      this.setThinkingLevel(this.getThinkingLevel());
    } else {
      this.debug(`Model updated but no subprocess to forward to: ${previousModel} → ${model}`);
    }
  }

  private resolveConfiguredThinkingLevel(level: ThinkingLevel): ThinkingLevel {
    const modelId = this.getModel();
    const model = getBackendRuntime(this.config).customModels?.find(entry =>
      connectionModelIdsMatch(typeof entry === 'string' ? entry : entry.id, modelId));
    const provider = getBackendRuntime(this.config).piAuthProvider
    const ref = typeof model === 'object'
      ? { ...model, id: model.id || modelId, provider }
      : { id: typeof model === 'string' ? model : modelId, provider };
    return resolveSessionThinkingLevel(ref, level);
  }

  setFastMode(enabled: boolean): void {
    this.config.fastMode = enabled;
    if (this.subprocess) this.send({ type: 'set_fast_mode', enabled });
  }

  override setThinkingLevel(level: ThinkingLevel): void {
    const effectiveLevel = this.resolveConfiguredThinkingLevel(level);
    const previousLevel = this.getThinkingLevel();
    // Keep user intent across models with narrower/no reasoning support. Only
    // the subprocess receives the model-specific legal value.
    super.setThinkingLevel(level);
    // Forward to subprocess so it uses the new thinking level on next turn
    if (this.subprocess) {
      this.debug(`Forwarding thinking level change to subprocess: ${previousLevel} → ${effectiveLevel}`);
      this.send({ type: 'set_thinking_level', level: effectiveLevel });
    } else {
      this.debug(`Thinking level updated but no subprocess to forward to: ${previousLevel} → ${level}`);
    }
  }

  // ============================================================
  // Source / MCP Integration
  // ============================================================

  override async setSourceServers(
    mcpServers: Record<string, SdkMcpServerConfig>,
    apiServers: Record<string, unknown>,
    intendedSlugs?: string[]
  ): Promise<string[]> {
    // BaseAgent.setSourceServers() handles:
    //   1. SourceManager state tracking (active slugs)
    //   2. McpClientPool sync (connecting/disconnecting MCP + API sources)
    const failures = await super.setSourceServers(mcpServers, apiServers, intendedSlugs);

    // Register pool's proxy tool defs with subprocess so the model can call them.
    this.registerPoolToolsWithSubprocess();
    return failures;
  }

  // ============================================================
  // Lifecycle
  // ============================================================

  isProcessing(): boolean {
    return this._isProcessing;
  }

  async abort(reason?: string): Promise<void> {
    if (this.subprocessStartup) { this._isProcessing = false; this.killSubprocess(); }
    for (const controller of this.sessionToolControllers) controller.abort();

    // Deny all pending permissions
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve(false);
    }
    this.pendingPermissions.clear();

    // Send abort to subprocess
    this.send({ type: 'abort' });
    this.eventQueue.complete();

    // Clear bridge cache for this interrupted turn.
    this.preToolMetadataByCallId.clear();
    this.pendingSkillMutationByCallId.clear();
    this.pendingSourceGuidePreparations.clear();
    this.readToolInputsByCallId.clear();
  }

  async interruptForProgress(): Promise<void> {
    this.abortReason = AbortReason.ProgressRedirect;
    const id = `progress-interrupt-${++this.rpcIdCounter}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.pendingProgressInterrupts.set(id, error => error ? reject(new Error(error)) : resolve());
        timer = setTimeout(() => reject(new Error('Progress interrupt did not drain')), 30_000);
        this.send({ type: 'progress_interrupt', id });
      });
    } finally {
      if (timer) clearTimeout(timer);
      this.pendingProgressInterrupts.delete(id);
    }
  }

  forceAbort(reason: AbortReason): void {
    for (const controller of this.sessionToolControllers) controller.abort();

    this.abortReason = reason;
    this._isProcessing = false;
    if (this.subprocessStartup) this.killSubprocess();

    // Reject all pending permissions
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve(false);
    }
    this.pendingPermissions.clear();

    // Reject all pending tool executions
    for (const [, pending] of this.pendingToolExecutions) {
      pending.reject(new Error(`Force aborted: ${reason}`));
    }
    this.pendingToolExecutions.clear();

    // Signal turn complete to wake up any waiting consumers
    this.eventQueue.complete();

    // Clear bridge cache for aborted turn.
    this.preToolMetadataByCallId.clear();
    this.pendingSkillMutationByCallId.clear();
    this.pendingSourceGuidePreparations.clear();
    this.readToolInputsByCallId.clear();

    // For PlanSubmitted and AuthRequest, just interrupt the turn
    if (reason === AbortReason.PlanSubmitted || reason === AbortReason.AuthRequest || reason === AbortReason.Clarification) {
      return;
    }

    // For other reasons, send abort to subprocess
    this.send({ type: 'abort' });
  }

  /**
   * Redirect mid-stream via Pi SDK's steer().
   * Delivers the message after the current tool finishes, skips remaining
   * queued tools, and continues with full context intact.
   * Events flow through the existing generator — no abort needed.
   */
  override canRedirect(): boolean {
    return this._isProcessing && !!this.subprocess;
  }

  override redirect(message: string): boolean {
    if (!this.canRedirect()) {
      // Not streaming or no subprocess — fall back to abort
      this.forceAbort(AbortReason.Redirect);
      return false;
    }
    this.debug(`Steering mid-stream: "${message.slice(0, 100)}"`);
    this.send({ type: 'steer', message });
    return true;
  }

  // ============================================================
  // Session ID overrides — Pi maintains its own subprocess session id
  // ============================================================

  override getSessionId(): string | null {
    return this.piSessionId;
  }

  override setSessionId(sessionId: string | null): void {
    this.piSessionId = sessionId;
  }

  private workingDirectoryChanged = false;

  override updateWorkingDirectory(path: string): void {
    if (path === this.workingDirectory) return;
    super.updateWorkingDirectory(path);
    this.workingDirectoryChanged = true;
  }

  private async refreshWorkingDirectory(): Promise<void> {
    if (!this.workingDirectoryChanged) return;
    if (this.config.session && this.piSessionId) this.config.session.sdkSessionId = this.piSessionId;
    await this.killSubprocessGracefully();
    this.workingDirectoryChanged = false;
    this._sessionToolContext = null;
  }

  override setWorkspace(workspace: Workspace): void {
    super.setWorkspace(workspace);
    this.piSessionId = null;
    this._sessionToolContext = null;
    this.killSubprocess();
  }

  override clearHistory(): void {
    this.piSessionId = null;
    this.killSubprocess();
    super.clearHistory();
    this.debug('History cleared - next chat will start new subprocess');
  }

  override resetPrerequisiteState(): void {
    super.resetPrerequisiteState();
    this.pendingSourceGuidePreparations.clear();
    this.readToolInputsByCallId.clear();
  }

  destroy(): void {
    this.stopConfigWatcher();

    // Unregister session-scoped tool callbacks
    if (this.config.session?.id) {
      unregisterSessionScopedToolCallbacks(this.config.session.id);
    }

    this._sessionToolContext = null;
    // Pool clients are owned by the main process — don't close them here.
    this.killSubprocess();
    this.debug('PiAgent destroyed');
  }

  async disposeForRestart(): Promise<void> {
    this.stopConfigWatcher();

    if (this.config.session?.id) {
      unregisterSessionScopedToolCallbacks(this.config.session.id);
    }

    this._sessionToolContext = null;
    await this.killSubprocessGracefully();
    this.debug('PiAgent disposed for restart');
  }

  /**
   * Reconnect by killing subprocess -- next chat() will spawn fresh.
   */
  async reconnect(): Promise<void> {
    this.killSubprocess();
    this.debug('PiAgent reconnected (subprocess will be respawned on next chat)');
  }

  /**
   * Gracefully stop the subprocess and wait briefly for the child to exit.
   * Used before an idle runtime restart so we don't leave transient children behind.
   */
  private async killSubprocessGracefully(timeoutMs = 2_000): Promise<void> {
    if (this.subprocessTeardown) return this.subprocessTeardown;
    const teardown = this.stopSubprocessGracefully(timeoutMs);
    this.subprocessTeardown = teardown;
    try { await teardown; }
    finally { if (this.subprocessTeardown === teardown) this.subprocessTeardown = null; }
  }

  private async stopSubprocessGracefully(timeoutMs: number): Promise<void> {
    this.sourceToolRegistrationReady = false;
    this.sentProxyTools = null;
    const wasProcessing = this._isProcessing;
    this._isProcessing = false;
    if (this.subprocessStartup) {
      this.killSubprocess();
      if (wasProcessing) this.eventQueue.complete();
      return;
    }
    const child = this.subprocess;
    if (!child) {
      this.killSubprocess();
      if (wasProcessing) this.eventQueue.complete();
      return;
    }

    // Detach the subprocess handle BEFORE sending shutdown/SIGTERM so expected
    // stdout closure and exit do not fire failSubprocessTransport('stdout closed')
    // or enqueue a spurious Agent Process Unavailable error into an active turn.
    ++this.subprocessEpoch;
    this.subprocess = null;
    this.cancelModelRequests();
    for (const controller of this.sessionToolControllers) controller.abort();
    if (this.readline) {
      this.readline.close();
      this.readline = null;
    }
    this.subprocessReadyReject?.(new Error('Pi subprocess stopped for restart'));
    this.subprocessReadyReject = null;
    this.resetSubprocessErrorDedup();
    this.subprocessReady = null;
    this.subprocessReadyResolve = null;
    this.callbackPort = 0;
    this.rejectPendingSubprocessRequests('Pi subprocess stopped for restart');
    this.preToolMetadataByCallId.clear();
    this.pendingSkillMutationByCallId.clear();
    this.resetPrerequisiteState();
    this.adapter.resetOverflowState();
    if (wasProcessing) {
      this.eventQueue.complete();
    }

    const pid = child.pid;
    const waitForExit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      if (child.exitCode !== null || child.signalCode) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    try {
      if (child.stdin?.writable) {
        child.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n', () => {});
      }
    } catch {
      // stdin may already be closed
    }

    if (child.exitCode === null && !child.signalCode) {
      try { child.kill('SIGTERM'); } catch { /* process may have already exited */ }
    }
    let result = await Promise.race([
      waitForExit,
      new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs)),
    ]);

    if (!result && child.exitCode === null && !child.signalCode) {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} did not exit after ${timeoutMs}ms; sending SIGKILL`);
      try { child.kill('SIGKILL'); } catch { /* process may have already exited */ }
      result = await Promise.race([
        waitForExit,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 1_000)),
      ]);
    }

    if (result) {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} stopped for restart: code=${result.code}, signal=${result.signal}`);
    } else {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} stop timed out after SIGKILL`);
    }
  }

  /**
   * Kill the subprocess and clean up resources.
   */
  private killSubprocess(): void {
    this.cancelModelRequests();
    this.sourceToolRegistrationReady = false;
    this.sentProxyTools = null;
    ++this.subprocessEpoch;
    this.cancelSubprocessStartup?.(new Error('Pi startup cancelled'));
    this.cancelSubprocessStartup = null;
    this.subprocessStartup = null;
    this.subprocessReadyReject?.(new Error('Pi subprocess stopped'));
    this.subprocessReadyReject = null;
    for (const controller of this.sessionToolControllers) controller.abort();
    const child = this.subprocess;
    if (this.readline) {
      this.subprocess = null;
      this.readline.close();
      this.readline = null;
      this.subprocess = child;
    }

    if (this.subprocess) {
      // Try graceful shutdown first
      try {
        this.send({ type: 'shutdown' });
      } catch {
        // stdin may already be closed
      }
      this.subprocess.kill('SIGTERM');
      this.handleSubprocessExit(null, 'stopped');
      const timer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 2000);
      timer.unref();
    }

    this.subprocessReady = null;
    this.subprocessReadyResolve = null;
    this.callbackPort = 0;
    this.preToolMetadataByCallId.clear();
    this.pendingSkillMutationByCallId.clear();
    this.pendingSourceGuidePreparations.clear();
    this.readToolInputsByCallId.clear();

    // Clear any in-flight overflow-recovery state so a stale fallback timer
    // doesn't fire on a torn-down adapter.
    this.adapter.resetOverflowState();
  }

  // ============================================================
  // Mini Completion (for title generation + summarization)
  // ============================================================

  /**
   * Run a simple text completion via the subprocess.
   * Sends a mini_completion request and waits for the result.
   */
  async runMiniCompletion(prompt: string): Promise<string | null> {
    // If subprocess isn't running, spawn it
    await this.ensureSubprocess();

    const id = `mini-${++this.rpcIdCounter}`;
    const resultPromise = new Promise<string | null>((resolve, reject) => {
      this.pendingMiniCompletions.set(id, { resolve, reject });
    });

    this.send({ type: 'mini_completion', id, prompt });

    // Keep this aligned with the subprocess-side queryLlm timeout.
    const timeout = new Promise<string | null>((resolve) => {
      setTimeout(() => {
        if (this.pendingMiniCompletions.has(id)) {
          this.pendingMiniCompletions.delete(id);
          this.debug(`[runMiniCompletion] Timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`);
          resolve(null);
        }
      }, LLM_QUERY_TIMEOUT_MS);
    });

    const text = await Promise.race([resultPromise, timeout]);
    this.debug(`[runMiniCompletion] Result: ${text ? `"${text.slice(0, 200)}"` : 'null'}`);
    return text;
  }

  /**
   * Execute an LLM query via the subprocess.
   * Used by session-scoped tool callbacks (call_llm).
   *
   * Sends the full LLMQueryRequest over the `llm_query` RPC so the subprocess's
   * model-aware queryLlm() can honor `request.model`, `request.systemPrompt`,
   * and (transitively via buildCallLlmRequest) `request.outputSchema`.
   * See packages/shared/CLAUDE.md → "queryLlm backend contract" and
   * packages/pi-agent-server/src/index.ts → handleLlmQuery for the invariant.
   */
  async queryLlm(request: LLMQueryRequest, signal?: AbortSignal): Promise<LLMQueryResult> {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const timeoutMs = request.timeoutMs ?? LLM_QUERY_TIMEOUT_MS;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let abortStartup: (() => void) | undefined;
    try {
      await Promise.race([
        this.ensureSubprocess(),
        new Promise<never>((_, reject) => {
          abortStartup = () => reject(new Error('LLM query cancelled during startup'));
          signal?.addEventListener('abort', abortStartup, { once: true });
          startupTimer = setTimeout(() => reject(new Error(`queryLlm timed out after ${timeoutMs / 1000}s`)), timeoutMs);
          if (signal?.aborted) abortStartup();
        }),
      ]);
    } catch (error) {
      if (this.config.queryOnly) this.killSubprocess();
      throw error;
    } finally {
      if (startupTimer) clearTimeout(startupTimer);
      if (abortStartup) signal?.removeEventListener('abort', abortStartup);
    }
    signal?.throwIfAborted();
    const id = `llm-${++this.rpcIdCounter}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (timedOut = false) => {
      this.send({ type: 'cancel_llm_query', id });
      const pending = this.pendingLlmQueries.get(id);
      this.pendingLlmQueries.delete(id);
      pending?.reject(new Error(timedOut ? `queryLlm timed out after ${(request.timeoutMs ?? LLM_QUERY_TIMEOUT_MS) / 1000}s` : 'LLM query cancelled'));
    };
    const onAbort = () => cancel();
    try {
      return await new Promise<LLMQueryResult>((resolve, reject) => {
        this.pendingLlmQueries.set(id, { resolve, reject });
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => cancel(true), Math.max(1, timeoutMs - (Date.now() - startedAt)));
        this.send({ type: 'llm_query', id, request });
        if (signal?.aborted) cancel();
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.pendingLlmQueries.delete(id);
    }
  }

  // ============================================================
  // Helpers
  // ============================================================

  /**
   * Resolve working directory to an absolute path.
   * BaseAgent stores paths with tilde (~) or Windows `~\` prefixes, which
   * Node.js `spawn({ cwd })` does not expand.
   */
  private resolvedCwd(): string {
    const wd = this.workingDirectory;
    if (!wd) return homedir();
    return expandPath(wd);
  }

  /**
   * Validate the working directory before spawning the Pi subprocess.
   *
   * When an explicit session/project working directory is missing on disk, fail
   * fast with a clear diagnostic rather than letting `spawn()` throw a cryptic
   * `ENOENT` (or silently writing files into an unrelated directory). Only fall
   * back to home/process.cwd when no explicit working directory was configured.
   */
  private resolveSpawnCwd(): string {
    const cwd = this.resolvedCwd();
    if (isExistingDirectory(cwd)) return cwd;

    const explicitSessionWd = this.config.session?.workingDirectory?.trim();
    const workspaceRoot = this.config.workspace?.rootPath;
    const hasExplicitWorkingDirectory = Boolean(explicitSessionWd)
      || (Boolean(workspaceRoot) && this.workingDirectory !== workspaceRoot);

    if (!hasExplicitWorkingDirectory) {
      const home = homedir();
      if (isExistingDirectory(home)) {
        this.debug(`Default working directory missing (${cwd}); falling back to home directory ${home}`);
        return home;
      }
      const fallback = process.cwd();
      if (isExistingDirectory(fallback)) {
        this.debug(`Default working directory missing (${cwd}); falling back to process.cwd() ${fallback}`);
        return fallback;
      }
    }

    throw new PiSubprocessStartupError(
      'working_directory_missing',
      `Pi subprocess working directory does not exist: ${cwd}`,
      { cwd },
    );
  }

  private recordSpawnError(error: unknown): void {
    if (!this.lastSpawnDiagnostics || !error) return;
    const errObj = error as NodeJS.ErrnoException;
    if (typeof errObj.code === 'string' && errObj.code) {
      this.lastSpawnDiagnostics.errorCode = errObj.code;
    }
    if (typeof errObj.syscall === 'string' && errObj.syscall) {
      this.lastSpawnDiagnostics.errorSyscall = errObj.syscall;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message) {
      this.lastSpawnDiagnostics.errorMessage = message;
    }
  }

  private buildSubprocessDiagnosticDetails(): string[] | undefined {
    const details: string[] = [];
    const diag = this.lastSpawnDiagnostics;
    if (diag?.errorCode || diag?.errorMessage) {
      const summary = diag.errorCode && diag.errorMessage
        ? `${diag.errorCode} — ${diag.errorMessage}`
        : (diag.errorMessage || diag.errorCode!);
      details.push(`Spawn error: ${summary}`);
    }
    if (diag?.nodePath) {
      details.push(`Runtime: ${diag.nodePath}`);
    }
    if (diag?.cwd) {
      details.push(`Working directory: ${diag.cwd}`);
    }
    const stderrTail = this.getRecentStderr().trim();
    if (stderrTail) {
      const compactStderr = stderrTail.length > 500
        ? `…${stderrTail.slice(-500)}`
        : stderrTail;
      details.push(`Stderr: ${compactStderr}`);
    }
    return details.length > 0 ? details : undefined;
  }

  // ============================================================
  // Error Parsing
  // ============================================================

  /**
   * Parse a Pi error into a typed AgentError.
   */
  private parsePiError(error: Error): AgentError {
    if (error instanceof PiSubprocessStartupError) {
      if (error.kind === 'working_directory_missing') {
        return {
          code: 'service_error',
          title: 'Working Directory Unavailable',
          message: `The working directory "${error.cwd}" does not exist or cannot be accessed. Verify the folder exists or choose a valid working directory, then retry.`,
          actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
          canRetry: true,
          originalError: error.message,
          details: [`Working directory: ${error.cwd}`],
        };
      }
      return {
        code: 'service_error',
        title: 'Agent Runtime Missing',
        message: `The local agent runtime file "${error.targetPath}" is missing. Security software may have quarantined it or the installation may be incomplete. Restore the file or reinstall Selection, then retry.`,
        actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
        canRetry: true,
        originalError: error.message,
        details: [
          ...(error.targetPath ? [`Missing file: ${error.targetPath}`] : []),
          `Working directory: ${error.cwd}`,
        ],
      };
    }

    const errorMessage = error.message.toLowerCase();

    if (errorMessage.startsWith('pi subprocess ')) {
      const diag = this.lastSpawnDiagnostics;
      const details = this.buildSubprocessDiagnosticDetails();
      const spawnCode = diag?.errorCode;

      if (
        spawnCode === 'EACCES'
        || spawnCode === 'EPERM'
        || /\((?:eacces|eperm)\)/i.test(error.message)
      ) {
        const displayCode = spawnCode ?? (error.message.match(/\((EACCES|EPERM)\)/i)?.[1]?.toUpperCase());
        const runtimeHint = diag?.nodePath ? ` for "${diag.nodePath}"` : '';
        return {
          code: 'service_error',
          title: 'Agent Process Blocked',
          message: `The operating system blocked starting the local agent runtime${displayCode ? ` (${displayCode})` : ''}. Check antivirus/security software exclusions or file permissions${runtimeHint}, then retry.`,
          actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
          canRetry: true,
          originalError: error.message,
          details,
        };
      }

      if (isSpawnEnoent({
        errorCode: diag?.errorCode,
        errorSyscall: diag?.errorSyscall,
        rawErrorMsg: error.message,
        stderr: this.getRecentStderr(),
      })) {
        if (diag?.cwd && !isExistingDirectory(diag.cwd)) {
          return {
            code: 'service_error',
            title: 'Working Directory Unavailable',
            message: `The working directory "${diag.cwd}" does not exist or cannot be accessed. Verify the folder exists or choose a valid working directory, then retry.`,
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
            originalError: error.message,
            details,
          };
        }
        if (diag?.nodePath && isExplicitFilePath(diag.nodePath) && !existsSync(diag.nodePath)) {
          return {
            code: 'service_error',
            title: 'Agent Runtime Missing',
            message: `The local agent runtime file "${diag.nodePath}" is missing. Security software may have quarantined it or the installation may be incomplete. Restore the file or reinstall Selection, then retry.`,
            actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
            canRetry: true,
            originalError: error.message,
            details,
          };
        }
      }

      return {
        code: 'service_error',
        title: 'Agent Process Unavailable',
        message: 'The local agent process could not start or its connection was lost. Retry to start a new process; your MCP source configuration is preserved.',
        actions: [{ key: 'r', label: 'Retry', action: 'retry' }],
        canRetry: true,
        originalError: error.message,
        ...(details ? { details } : {}),
      };
    }

    // Auth errors
    if (
      errorMessage.includes('api key') ||
      errorMessage.includes('unauthorized') ||
      errorMessage.includes('401') ||
      errorMessage.includes('authentication')
    ) {
      // For OAuth connections, attempt token refresh before giving up
      if (this.config.authType === 'oauth') {
        this.refreshAndPushTokens().catch(err => {
          this.debug(`Token refresh from parsePiError failed: ${err}`);
        });
      }

      return {
        code: 'invalid_api_key',
        title: 'Invalid API Key',
        message: 'Your API key was rejected. Check your credentials in Settings.',
        actions: [
          { key: 's', label: 'Update API key', command: '/settings', action: 'settings' },
        ],
        canRetry: this.config.authType === 'oauth',
        originalError: error.message,
      };
    }

    // Rate limiting
    if (errorMessage.includes('rate') || errorMessage.includes('429')) {
      return {
        code: 'rate_limited',
        title: 'Rate Limited',
        message: 'Too many requests. Please wait a moment before trying again.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 5000,
        originalError: error.message,
      };
    }

    // Service errors
    if (
      errorMessage.includes('500') ||
      errorMessage.includes('502') ||
      errorMessage.includes('503') ||
      errorMessage.includes('service') ||
      errorMessage.includes('overloaded')
    ) {
      return {
        code: 'service_error',
        title: 'Service Error',
        message: 'The AI service is temporarily unavailable. Please try again.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 2000,
        originalError: error.message,
      };
    }

    // Network errors
    if (
      errorMessage.includes('network') ||
      errorMessage.includes('econnrefused') ||
      errorMessage.includes('fetch failed')
    ) {
      return {
        code: 'network_error',
        title: 'Connection Error',
        message: 'Could not connect to the server. Check your internet connection.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 1000,
        originalError: error.message,
      };
    }

    // Fall back to shared error parsing
    return parseError(error);
  }

  // ============================================================
  // Debug
  // ============================================================

  protected override debug(message: string): void {
    this.onDebug?.(`[pi] ${message}`);
  }
}

// Alias for consistency with other backend naming
export { PiAgent as PiBackend };
