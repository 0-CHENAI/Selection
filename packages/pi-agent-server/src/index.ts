#!/usr/bin/env node
import { waitForBridgeReply } from './bridge-wait.ts';
import { isScreenshotProxyCall, proxyReplyDeadlineMs } from './proxy-reply-deadline.ts';
import { replaceProxyTools, type ProxyToolDef } from './register-tools.ts';
import { installFastServiceTier } from './gpt-oauth-fast.ts';
import { installGoogleToolSchemaSanitizer } from './google-tool-schema.ts';
import { createIsolatedShell } from '../../shared/src/utils/isolated-shell';
import { registerRecoveryClass, registeredRecoveryClass, ToolNotPerformedError, withExecutionOutcome, installToolExecutionOutcomeTracking } from './tool-recovery';
import { nativeEditOperations, nativeWriteOperations, restoreToolResults, withToolFileOperation } from './tool-file-operations';
import { applyCompactionSettings, installCompactionPolicy, setContextCompactionConnection } from './compaction-policy.ts';
import { installUnknownToolGuard } from './unknown-tool-guard.ts';
import { runManualCompaction } from './manual-compaction.ts';
import { waitForCompaction } from './wait-for-compaction.ts';
import { snapshotContextBreakdown } from './context-breakdown.ts';
/**
 * Pi Agent Server
 *
 * Out-of-process Pi agent server communicating via JSONL over stdio.
 * Wraps @earendil-works/pi-coding-agent SDK and communicates with the main
 * Electron process using a line-delimited JSON protocol.
 *
 * The main process spawns this as a child process. All Pi SDK interactions
 * (session creation, prompting, tool execution, permissions) happen here,
 * with events forwarded back to the main process for UI rendering.
 *
 * This design isolates the Pi SDK's ESM + heavy dependencies into a
 * separate process, avoiding bundling issues in the Electron main process.
 */

import { answerPreviewContext } from '../../shared/src/answer-preview-context.ts';
import {
  alignModelImageInput,
  connectionModelIdsMatch,
  planPromptImagesForModel,
  planUnsupportedImageRetry,
  resolveModelImageSupportFromCatalog,
} from '../../shared/src/config/model-image-support.ts';
import '../../shared/src/config/models-pi.ts';
import { streamTrace } from '../../shared/src/stream-trace.ts';
import { createSessionHistoryTool } from './context-retention.ts';
import { setModelRequestGate } from '../../shared/src/model-request-gate';
import { createModelRequestSlots, type ModelRequestSlotMessage } from './model-request-slots';
import { createTaskContextTool } from './task-context.ts';
import { userSourceMetadata } from './history-records.ts';
import { AnswerBatchGate, collectAnswerBatchParts } from './answer-batch-gate.ts';
import { answerExecutionError, isAnswerTool, isTurnCompletionTool, acceptsTurnCompletion, answerTurnToolNames } from './answer-delivery-guard.ts';
import http from 'node:http';
import { githubShellEnvironment } from '../../session-tools-core/src/runtime/github-shell.ts';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { extname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createIsolatedPiSettings, resolveIsolatedAgentDir } from './pi-isolation.ts';
import { applyProviderEndpointEnv } from './provider-endpoint-env.ts';
import { withChatGptModels } from '../../shared/src/config/chatgpt-oauth-catalog.ts';
import { withGoogleModels } from '../../shared/src/config/google-catalog.ts';
import { PI_PREFERRED_DEFAULTS } from '../../shared/src/config/llm-connections.ts';
import { piRuntimeProviderId } from '../../shared/src/config/pi-provider-ids.ts';
import { homedir } from 'node:os';

// Pi SDK
import {
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  SessionManager as PiSessionManager,
  ModelRegistry as PiModelRegistry,
  ModelRuntime as PiModelRuntime,
  SettingsManager as PiSettingsManager,
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  AgentToolResult,
  CreateAgentSessionOptions,
  ToolDefinition,
  ResourceLoader,
} from '@earendil-works/pi-coding-agent';

// Pi AI types
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type ImageContent as PiImageContent,
  type TextContent as PiTextContent,
} from '@earendil-works/pi-ai';

// Pre-register the Bedrock provider module so the Pi SDK doesn't attempt a
// dynamic import of "./amazon-bedrock.js" — which fails in the bundled output
// because bun collapses everything into a single file.
// pi-ai is deduped (single hoisted copy), so one registration covers both
// pi-ai and pi-agent-core module scopes.
import { setBedrockProviderModule } from '@earendil-works/pi-ai/api/bedrock-converse-stream.lazy';
import { bedrockProviderModule } from '@earendil-works/pi-ai/bedrock-provider';
setBedrockProviderModule(bedrockProviderModule);

import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
registerBunOAuthFlows();

// Model resolution (extracted for testability + custom-endpoint precedence)
import { resolvePiModel, isDeniedMiniModelId, isModelNotFoundError } from './model-resolution.ts';
import { pickProviderAppropriateMiniModel, resolveUtilityModelId } from './pick-mini-model.ts';
import {
  buildCustomEndpointModelDef,
  findCustomEndpointModelEntry,
  normalizeCustomEndpointModelEntry,
  stripPiPrefix,
  type CustomEndpointApi,
  type CustomEndpointModelEntry,
  type CustomEndpointModelOverrides,
} from './custom-endpoint-models.ts';
import { syncCredentialForPiSdk, type PiCredential } from './adapt-credential.ts';
import { registerMissingOpenRouterModels } from './openrouter-dynamic-models.ts';

// Direct source imports from shared (bundled by bun build)
import { compactToolResult } from './compact-tool-result.ts';
import { getSessionPlansPath, getSessionPath } from '../../shared/src/sessions/storage.ts';
import { buildCallLlmRequest, callLlmPromptImages, withTimeout, LLM_QUERY_TIMEOUT_MS } from '../../shared/src/agent/llm-tool.ts';
import type { LLMQueryRequest, LLMQueryResult } from '../../shared/src/agent/llm-tool.ts';
import { PI_TOOL_NAME_MAP, THINKING_TO_PI } from '../../shared/src/agent/backend/pi/constants.ts';
import { constrainThinkingLevel, modelThinkingCapability, resolveSessionThinkingLevel, type ThinkingModelRef } from '../../shared/src/agent/thinking-capabilities.ts';
import { parseUnsupportedThinkingEffort } from '../../shared/src/agent/thinking-effort-error.ts';
import { normalizeThinkingLevel, type ThinkingLevel } from '../../shared/src/agent/thinking-levels.ts';
import { ModelConfigurationQueue } from './model-configuration-queue.ts';
import { resolveSessionToolProxyName } from '../../shared/src/agent/backend/pi/session-tool-defs.ts';
import { getDefaultSummarizationModel } from '../../shared/src/config/models.ts';
import { createDocumentTools } from './tools/documents.ts';
import { createWebFetchTool } from './tools/web-fetch.ts';
import { createDynamicSearchProvider, requestAnySearchApiKey, resolveSearchProvider } from './tools/search/resolve-provider.ts';
import { createSearchTool } from './tools/search/create-search-tool.ts';
import { createOrderedProviderResolver } from './tools/search/ordered-providers.ts';
import { requestSearchSettings, type SearchSettingsRequest, type SearchSettingsResponse } from './tools/search/search-settings-bridge.ts';
import { allowCraftMetadataProperties, stripCraftMetadata } from './craft-metadata-schema.ts';
import { createRecoveringArgumentPreparer } from './tool-argument-recovery.ts';
import {
  noteAssistantPreviewFenceToolCalls,
  noteToolCompatEvent,
  type ToolCompatEvent,
} from '../../shared/src/agent/core/tool-input-recovery.ts';
import { applySystemPromptOverride } from './system-prompt-override.ts';
import { installContextBudgetGuard } from './context-budget-stream.ts';
import { resolvePiSessionPaths } from './session-paths.ts';
import { createPiSessionManager } from './pi-session-manager.ts';
import { createSelectionReadToolDefinition } from './tools/read/create-read-tool.ts';
import { LEGACY_WORD_TIMEOUT_MS } from './tools/read/read-legacy-word.ts';
import { resolveDocumentRenderImagePolicy, resolveImageSendPolicy } from '../../shared/src/utils/image-send-size.ts';
import { resolveModelImageProcessingOptions } from './tools/read/image-processing.ts';
import { fitToolResultImages } from './tool-result-images.ts';
import { describePromptImages } from '../../shared/src/utils/image-input.ts';
import { getSourceSlugForTool } from '../../shared/src/sources/guide-content.ts';
import {
  formatSourceGuidePreparationResult,
  getSourceGuidePreparationFailure,
  SourceGuideEventGate,
  type SourceGuidePreparation,
} from './source-guide-protocol.ts';
import {
  normalizeProxyToolExecutionEnd,
  proxyToolDetails,
} from './proxy-tool-protocol.ts';
import { SpawnFanOutQualificationCache } from './spawn-fan-out-preparation.ts';

// ============================================================
// Types — JSONL Protocol
// ============================================================

/** Init message from main process — configures the Pi agent server */
interface InitMessage {
  type: 'init';
  apiKey: string;
  model: string;
  cwd: string;
  thinkingLevel: string;
  fastMode?: boolean;
  workspaceRootPath: string;
  sessionId: string;
  sessionPath: string;
  workingDirectory: string;
  plansFolderPath: string;
  miniModel?: string;
  agentDir?: string;
  providerType?: string;
  authType?: string;
  workspaceId?: string;
  baseUrl?: string;
  modelRequestSlots?: boolean;
  branchFromSdkSessionId?: string;
  branchFromSessionPath?: string;
  branchFromSdkTurnId?: string;
  resumeSdkSessionId?: string;
  isolatedShellDirectory?: string;
  isolatedOfficeDocument?: { path: string; binary: string };
  denyExternalBrowsers?: boolean;

  documentSourceDirectory?: string;
  proDocumentReading?: boolean;
  toolResultRecovery?: import('../../shared/src/agent/backend/pi/file-operation-receipts').ToolResultRecoveryPlan;
  forceFreshSession?: boolean;
  /** Swarm sessions enable an earlier auto-compaction policy. */
  swarmEnabled?: boolean;
  /** Independent budget for a spawned agent; roots omit this value. */
  swarmAgentTokenBudget?: number;
  customEndpoint?: { api: CustomEndpointApi; supportedThinkingLevels?: Array<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>; supportsImages?: boolean };
  customModels?: Array<string | { id: string; contextWindow?: number; maxTokens?: number; supportedThinkingLevels?: Array<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>; thinkingMode?: 'unsupported' | 'always-on' | 'levels'; supportsImages?: boolean; imageSupport?: 'auto' | 'on' | 'off'; learnedSupportsImages?: boolean }>;
  piAuth?: { provider: string; credential: PiCredential };
  imagePixelBudget?: number;
  imageMaxBytes?: number;
  imageMaxDimension?: number;
  imageTokenFamily?: string;
  vlHighResolutionImages?: boolean;
  imageMaxPixels?: number;
  connectionSlug?: string;
}

interface RuntimeConfigUpdateMessage {
  type: 'update_runtime_config';
  id: string;
  model: string;
  providerType?: string;
  authType?: string;
  baseUrl?: string;
  customEndpoint?: { api: CustomEndpointApi; supportedThinkingLevels?: Array<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>; supportsImages?: boolean };
  customModels?: Array<string | { id: string; contextWindow?: number; maxTokens?: number; supportedThinkingLevels?: Array<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>; thinkingMode?: 'unsupported' | 'always-on' | 'levels'; supportsImages?: boolean; imageSupport?: 'auto' | 'on' | 'off'; learnedSupportsImages?: boolean }>;
  imagePixelBudget?: number;
  imageMaxBytes?: number;
  imageMaxDimension?: number;
  imageTokenFamily?: string;
  vlHighResolutionImages?: boolean;
  imageMaxPixels?: number;
}

type ProxyToolContent = PiTextContent | PiImageContent;

interface ProxyToolExecutionResult {
  content: string | ProxyToolContent[];
  isError: boolean;
}

function normalizeProxyToolContent(content: ProxyToolExecutionResult['content']): ProxyToolContent[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content;
}

/** Messages from main process (stdin) */
type InboundMessage =
  | InitMessage
  | { type: 'prompt'; presentationProtocol?: 'native' | 'marker-v1' | 'legacy'; answerRunId?: string; answerRecovery?: boolean; answerCoordinationOnly?: boolean; id: string; message: string; userTextOffset?: number; systemPrompt: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }
  | { type: 'register_tools'; tools: ProxyToolDef[] }
  | { type: 'set_active_skill_groups'; groups: string[] }
  | { type: 'tool_execute_response'; requestId: string; result: ProxyToolExecutionResult }
  | { type: 'model_request_granted'; requestId: string; error?: string }
  | {
      type: 'pre_tool_use_response';
      requestId: string;
      action: 'allow' | 'block' | 'modify' | 'prepare_source_guide';
      input?: Record<string, unknown>;
      reason?: string;
      sourceGuide?: SourceGuidePreparation;
    }
  | { type: 'abort' }
  | { type: 'mini_completion'; id: string; prompt: string }
  | { type: 'progress_interrupt'; id: string }
  | { type: 'cancel_llm_query'; id: string }
  | { type: 'llm_query'; id: string; request: LLMQueryRequest }
  | { type: 'ensure_session_ready'; id: string }
  | { type: 'set_model'; model: string }
  | { type: 'set_thinking_level'; level: string }
  | { type: 'set_fast_mode'; enabled: boolean }
  | { type: 'compact'; id: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id: string; enabled: boolean }
  | RuntimeConfigUpdateMessage
  | { type: 'steer'; message: string }
  | { type: 'token_update'; piAuth: { provider: string; credential: PiCredential } }
  | { type: 'anysearch_api_key_result'; id: string; apiKey: string }
  | SearchSettingsResponse
  | { type: 'shutdown' };

/** Canonical tool metadata propagated on Pi tool start events */
interface ToolExecutionMetadata {
  intent?: string;
  displayName?: string;
  source: 'interceptor';
}

type EnrichedToolExecutionStartEvent = Extract<AgentSessionEvent, { type: 'tool_execution_start' }> & {
  toolMetadata?: ToolExecutionMetadata;
};

type OutboundAgentEvent = (AgentSessionEvent | EnrichedToolExecutionStartEvent
  | { type: 'answer_preview'; answerRunId: string; toolCallId: string; text: string })
  & { contextBreakdown?: ReturnType<typeof snapshotContextBreakdown> };

/** Messages to main process (stdout) */
interface OutboundReady { type: 'ready'; sessionId: string | null; callbackPort: number }
interface OutboundEvent { type: 'event'; event: OutboundAgentEvent }
interface OutboundPreToolUseReq {
  confinedShellDirectory?: string;
  recoveryClass?: 'read-only' | 'idempotent' | 'file-verifiable' | 'unknown';
  type: 'pre_tool_use_request';
  requestId: string;
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  assistantGeneration?: number;
  answerRunId?: string;
}
interface OutboundSourceGuidePrepared {
  type: 'source_guide_prepared';
  toolCallId: string;
  sourceSlug: string;
  guidePath: string;
  guideVersion: string;
  assistantGeneration?: number;
  answerRunId?: string;
}
interface OutboundSourceGuideFailed extends Omit<OutboundSourceGuidePrepared, 'type'> {
  type: 'source_guide_failed';
  reason: string;
}
interface OutboundToolExecReq { answerRunId?: string; toolCallId?: string; sdkMessageId?: string; sdkTurnAnchor?: string; type: 'tool_execute_request'; requestId: string; toolName: string; args: Record<string, unknown> }
interface OutboundRuntimeContextReq { type: 'runtime_context_request'; requestId: string; answerRunId?: string }
interface OutboundSessionToolCompleted { type: 'session_tool_completed'; toolName: string; args: Record<string, unknown>; isError: boolean }
interface OutboundMiniResult { type: 'mini_completion_result'; id: string; text: string | null }
interface OutboundLlmQueryResult {
  type: 'llm_query_result';
  id: string;
  result: LLMQueryResult | null;
  errorMessage?: string;
  /**
   * When set, signals the main process that a generic `error` with the same code
   * was also emitted on the error channel (for centralized auth-refresh detection).
   */
  errorCode?: string;
}
interface OutboundEnsureSessionReadyResult { type: 'ensure_session_ready_result'; id: string; sessionId: string | null }
interface OutboundCompactResult {
  type: 'compact_result';
  id: string;
  success: boolean;
  result?: { summary: string; firstKeptEntryId: string; tokensBefore: number };
  errorMessage?: string;
}
interface OutboundSetAutoCompactionResult {
  type: 'set_auto_compaction_result';
  id: string;
  success: boolean;
  enabled: boolean;
  errorMessage?: string;
}
interface OutboundRuntimeConfigUpdateResult {
  type: 'update_runtime_config_result';
  id: string;
  success: boolean;
  updated: boolean;
  errorMessage?: string;
}
interface OutboundSessionIdUpdate { type: 'session_id_update'; sessionId: string }
interface OutboundAnySearchApiKeyRequest { type: 'anysearch_api_key_request'; id: string }
interface OutboundError { type: 'error'; message: string; code?: string }
interface OutboundImageInputSkipped {
  type: 'image_input_skipped';
  modelId: string;
  imageCount: number;
}
interface OutboundThinkingProbe {
  type: 'thinking_probe';
  modelId: string;
  provider?: string;
  mode: 'unsupported' | 'always-on' | 'levels';
  levels: string[];
  level?: string;
}

type OutboundMessage =
  | ModelRequestSlotMessage
  | { type: 'progress_interrupt_result'; id: string; error?: string }
  | OutboundReady
  | OutboundEvent
  | OutboundPreToolUseReq
  | OutboundSourceGuidePrepared
  | OutboundSourceGuideFailed
  | OutboundToolExecReq
  | OutboundRuntimeContextReq
  | OutboundSessionToolCompleted
  | OutboundMiniResult
  | OutboundLlmQueryResult
  | OutboundEnsureSessionReadyResult
  | OutboundCompactResult
  | OutboundSetAutoCompactionResult
  | OutboundRuntimeConfigUpdateResult
  | OutboundAnySearchApiKeyRequest
  | SearchSettingsRequest
  | OutboundSessionIdUpdate
  | OutboundThinkingProbe
  | OutboundImageInputSkipped
  | OutboundError;

// ============================================================
// State
// ============================================================

let piSession: AgentSession | null = null;
let piModelRegistry: PiModelRegistry | null = null;
let piSettingsManager: PiSettingsManager | null = null;
let scratchQueryAgentDir: string | undefined;

/** Empty agent dir for sessionless queryLlm calls, reused so scratch dirs do not pile up. */
function isolatedQueryAgentDir(): string {
  if (initConfig?.sessionPath || initConfig?.agentDir) {
    return resolveIsolatedAgentDir({
      sessionPath: initConfig.sessionPath,
      agentDir: initConfig.agentDir,
    });
  }
  scratchQueryAgentDir ??= resolveIsolatedAgentDir({});
  return scratchQueryAgentDir;
}
let moduleCredentialStore: InMemoryCredentialStore | null = null;
type AuthenticatedRuntime = {
  modelRuntime: PiModelRuntime;
  modelRegistry: PiModelRegistry;
};
let moduleRuntimePromise: Promise<AuthenticatedRuntime> | null = null;
let runtimeConfigGeneration = 0;
const modelConfigurationQueue = new ModelConfigurationQueue();
const pendingAnySearchApiKeys = new Map<string, (apiKey: string) => void>();
const pendingSearchSettings = new Map<string, (response: SearchSettingsResponse) => void>();
let unsubscribeEvents: (() => void) | null = null;

// Init config (set on 'init' message)
let initConfig: Extract<InboundMessage, { type: 'init' }> | null = null;

function applyContextMeterConnection(): void {
  setContextCompactionConnection(initConfig?.connectionSlug ?? '', {
    piAuthProvider: initConfig?.piAuth?.provider,
    baseUrl: initConfig?.baseUrl,
    imageTokenFamily: initConfig?.imageTokenFamily,
    vlHighResolutionImages: initConfig?.vlHighResolutionImages,
    imageMaxPixels: initConfig?.imageMaxPixels,
  });
}

function currentImageProcessingOptions() {
  const policy = resolveImageSendPolicy({
    baseUrl: initConfig?.baseUrl,
    piAuthProvider: initConfig?.piAuth?.provider,
    imagePixelBudget: initConfig?.imagePixelBudget,
    imageMaxBytes: initConfig?.imageMaxBytes,
    imageMaxDimension: initConfig?.imageMaxDimension,
  });
  const model = piSession?.routedModel?.model ?? piSession?.model;
  return resolveModelImageProcessingOptions(policy, model?.inputLimits?.images?.resize);
}

function documentRenderImageProcessingOptions() {
  const policy = resolveDocumentRenderImagePolicy({
    baseUrl: initConfig?.baseUrl,
    piAuthProvider: initConfig?.piAuth?.provider,
    imagePixelBudget: initConfig?.imagePixelBudget,
    imageMaxBytes: initConfig?.imageMaxBytes,
    imageMaxDimension: initConfig?.imageMaxDimension,
  });
  const model = piSession?.routedModel?.model ?? piSession?.model;
  return resolveModelImageProcessingOptions(policy, model?.inputLimits?.images?.resize);
}
const WINDOWS_BASH_DEFAULT_TIMEOUT_SECONDS = 120;

let thinkingEffortRetried = false;
let promptToolsStarted = false;
const modelRequestSlots = createModelRequestSlots(message => send(message));

function applyCompactionPolicy(model: { contextWindow?: number } | undefined, enabled: boolean): void {
  if (!piSettingsManager) return;
  const contextWindow = model?.contextWindow ?? 0;
  const settings = applyCompactionSettings(piSettingsManager, contextWindow, enabled, initConfig?.swarmAgentTokenBudget);
  if (!settings) return;
  const triggerTokens = contextWindow - settings.reserveTokens + 1;
  debugLog(
    `Auto-compaction threshold configured at ${triggerTokens} tokens (80% policy, ${settings.keepRecentTokens} recent tokens retained)`,
  );
}

// Mutable state
let currentUserMessage = '';
let currentAssistantGeneration = 0;
let answerRunId: string | undefined;
let answerRecovery = false;
let answerAccepted = false;
let answerSdkMessageId: string | undefined;
let answerBatchSize = 0;
const answerBatchGate = new AnswerBatchGate();
let answerSubmissionSdkMessageId: string | undefined;
let unscopedToolNames: string[] | undefined;

const sourceGuideEventGate = new SourceGuideEventGate<OutboundAgentEvent>();

// Pending promises for async handshakes
type PreToolUseResponse = {
  action: 'allow' | 'block' | 'modify' | 'prepare_source_guide';
  input?: Record<string, unknown>;
  reason?: string;
  sourceGuide?: SourceGuidePreparation;
};
const pendingPreToolUse = new Map<string, { resolve: (response: PreToolUseResponse) => void }>();
const pendingToolExecutions = new Map<string, { resolve: (result: ProxyToolExecutionResult) => void }>();

// Pending session MCP tool calls for completion detection
const pendingSessionToolCalls = new Map<string, { toolName: string; arguments: Record<string, unknown> }>();
const pendingSpawnFanOutQualifications = new SpawnFanOutQualificationCache();
let activeSpawnTools: ToolDefinition<any, any>[] = [];

// Proxy tool definitions from main process
let proxyToolDefs: ProxyToolDef[] = [];
let registeredToolNames: string[] = [];
let activeSkillGroups = new Set<string>();
let currentAnswerCoordinationOnly: boolean | undefined;

function computeActiveToolNames(allNames: readonly string[]): string[] {
  const gatedGroups = new Map<string, string>();
  for (const def of proxyToolDefs) {
    if (def.activationGroup) {
      gatedGroups.set(def.name, def.activationGroup);
    }
  }
  return allNames.filter(name => {
    const group = gatedGroups.get(name);
    return !group || activeSkillGroups.has(group);
  });
}

function applyActiveSkillGroupsToSession(): void {
  if (!piSession) return;
  const sourceNames = registeredToolNames.length > 0 ? registeredToolNames : piSession.getActiveToolNames();
  const baseTools = computeActiveToolNames(sourceNames);
  unscopedToolNames = baseTools;
  piSession.setActiveToolsByName(answerTurnToolNames(baseTools, {
    runId: answerRunId,
    recovery: answerRecovery,
    coordinationOnly: currentAnswerCoordinationOnly,
  }));
}

// Flag: proxy tools changed since last session creation — session needs recreation
let toolsChanged = false;

// Callback server for call_llm
let callbackServer: http.Server | null = null;
let callbackPort = 0;

// ============================================================
// JSONL I/O
// ============================================================

function send(msg: OutboundMessage): void {
  const line = JSON.stringify(msg);
  if (msg.type === 'event') {
    const update = msg.event as { type?: string; assistantMessageEvent?: { type?: string; delta?: string } };
    const kind = update.assistantMessageEvent?.type;
    if (update.type === 'message_update' && (kind === 'text_delta' || kind === 'thinking_delta')) {
      streamTrace('stdout-write', { event: kind, chars: update.assistantMessageEvent?.delta?.length ?? 0 });
    }
  }
  process.stdout.write(line + '\n');
}

function debugLog(message: string): void {
  // Write debug messages to stderr so they don't interfere with JSONL protocol
  process.stderr.write(`[pi-server] ${message}\n`);
}

function currentToolCompatContext(): { provider?: string; model?: string } {
  const provider = initConfig?.piAuth?.provider
    ?? initConfig?.customEndpoint?.api
    ?? initConfig?.providerType;
  const model = initConfig?.model;
  return {
    ...(typeof provider === 'string' && provider ? { provider } : {}),
    ...(typeof model === 'string' && model ? { model } : {}),
  };
}

function reportToolCompatEvents(events: ToolCompatEvent[]): void {
  const context = currentToolCompatContext();
  for (const event of events) {
    const recorded = noteToolCompatEvent({ ...event, ...context });
    debugLog(`tool-compat ${JSON.stringify({ ...event, ...context, count: recorded.count })}`);
  }
}

// ============================================================
// Callback Server (for call_llm from session MCP server)
// ============================================================

async function startCallbackServer(): Promise<void> {
  if (callbackServer) return;

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/call-llm') {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;

      debugLog('Received call_llm request via callback server');
      const result = await preExecuteCallLlm(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      debugLog(`call_llm via callback failed: ${msg}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: msg }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      callbackPort = typeof addr === 'object' && addr ? addr.port : 0;
      debugLog(`Callback server listening on 127.0.0.1:${callbackPort}`);
      resolve();
    });
    server.on('error', reject);
  });

  callbackServer = server;
}

function stopCallbackServer(): void {
  if (callbackServer) {
    callbackServer.close();
    callbackServer = null;
    callbackPort = 0;
  }
}

// ============================================================
// Pi Session Management
// ============================================================

function resolvedCwd(): string {
  const wd = initConfig?.cwd || initConfig?.workingDirectory || process.cwd();
  if (wd.startsWith('~/')) return join(homedir(), wd.slice(2));
  if (wd === '~') return homedir();
  return wd;
}

// Helper: derive preferCustomEndpoint flag from init config
function shouldPreferCustomEndpoint(): boolean {
  return Boolean(initConfig?.customEndpoint && initConfig?.baseUrl?.trim());
}

/**
 * Expose the active Pi model API/provider/base URL to the interceptor process.
 * This gives the interceptor a robust routing hint (instead of brittle URL-only matching).
 */
function setInterceptorApiHints(model: { api?: string; provider?: string; baseUrl?: string } | undefined): void {
  if (!model) {
    delete process.env.CRAFT_PI_MODEL_API;
    delete process.env.CRAFT_PI_MODEL_PROVIDER;
    delete process.env.CRAFT_PI_MODEL_BASE_URL;
    return;
  }

  process.env.CRAFT_PI_MODEL_API = model.api || '';
  process.env.CRAFT_PI_MODEL_PROVIDER = model.provider || '';
  process.env.CRAFT_PI_MODEL_BASE_URL = model.baseUrl || '';

  debugLog(
    `[interceptor-hint] api=${process.env.CRAFT_PI_MODEL_API || '-'} provider=${process.env.CRAFT_PI_MODEL_PROVIDER || '-'} baseUrl=${process.env.CRAFT_PI_MODEL_BASE_URL || '-'}`,
  );
}

function resolveOpenRouterApiKey(): string | undefined {
  if (initConfig?.piAuth?.credential?.type === 'api_key') {
    const key = initConfig.piAuth.credential.key.trim();
    if (key) return key;
  }
  const key = initConfig?.apiKey?.trim();
  return key || undefined;
}

/** Additional Google model IDs requested dynamically at runtime outside the initial catalog. */
const extraGoogleModelIds = new Set<string>();

function googleConnectionModels() {
  if (initConfig?.piAuth?.provider !== 'google') return [];
  const configured = initConfig?.customModels ?? [];
  const extras: string[] = [];
  if (initConfig?.model) extras.push(initConfig.model);
  for (const id of extraGoogleModelIds) extras.push(id);
  if (extras.length === 0) return configured;
  return [...configured, ...extras];
}

function registerConfiguredOpenRouterModels(registry: PiModelRegistry): void {
  if (initConfig?.piAuth?.provider !== 'openrouter') return;
  const apiKey = resolveOpenRouterApiKey();
  if (!apiKey) return;

  const entries: CustomEndpointModelEntry[] = [];
  if (initConfig.model) {
    entries.push(findCustomEndpointModelEntry(initConfig.model, initConfig.customModels));
  }
  for (const model of initConfig.customModels ?? []) {
    entries.push(normalizeCustomEndpointModelEntry(model));
  }
  const added = registerMissingOpenRouterModels(registry, entries, apiKey);
  if (added.length > 0) {
    debugLog(`[openrouter] Registered ${added.length} live model(s) missing from the Pi snapshot: ${added.join(', ')}`);
  }
}

function resolveSessionPiModel(
  registry: PiModelRegistry,
  modelId: string,
): ReturnType<typeof resolvePiModel> {
  let piModel = resolvePiModel(
    registry,
    modelId,
    initConfig?.piAuth?.provider,
    shouldPreferCustomEndpoint(),
  );
  if (piModel || initConfig?.piAuth?.provider !== 'openrouter') return piModel;

  const apiKey = resolveOpenRouterApiKey();
  if (!apiKey) return piModel;
  registerMissingOpenRouterModels(
    registry,
    [findCustomEndpointModelEntry(modelId, initConfig.customModels)],
    apiKey,
  );
  return resolvePiModel(registry, modelId, 'openrouter', false);
}

/**
 * Resolve the API key for custom endpoint auth.
 * Returns empty string for local endpoints (Ollama etc.) that don't need auth.
 */
function resolveCustomEndpointApiKey(): string {
  if (initConfig?.piAuth?.credential?.type === 'api_key') {
    return initConfig.piAuth.credential.key;
  }
  const key = initConfig?.apiKey || '';
  if (!key && initConfig?.baseUrl) {
    if (isLocalhostUrl(initConfig.baseUrl)) {
      // Local endpoints (Ollama, LM Studio) don't need auth.
      // Pi SDK requires a truthy apiKey to register models, so use a placeholder.
      return 'not-needed';
    }
    debugLog('[custom-endpoint] Warning: no API key found for non-localhost endpoint — requests will likely fail');
  }
  return key;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    const normalizedHostname = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    return normalizedHostname === 'localhost' || normalizedHostname === '127.0.0.1' || normalizedHostname === '::1';
  } catch {
    return false;
  }
}

/** Model IDs currently registered under the custom-endpoint provider */
let customEndpointModelIds: Set<string> = new Set();

/**
 * Register (or re-register) the custom-endpoint provider with the given models.
 * Note: registerProvider replaces the entire provider, so we maintain a Set of all
 * known model IDs and always pass the full set.
 */
const customModelOverrides = new Map<string, CustomEndpointModelOverrides>();

function registerCustomEndpointModels(
  registry: PiModelRegistry,
  api: CustomEndpointApi,
  baseUrl: string,
  models: CustomEndpointModelEntry[],
): void {
  for (const m of models) {
    customEndpointModelIds.add(m.id);
    if (m.contextWindow || m.maxTokens || m.supportsImages !== undefined || m.imageSupport || m.learnedSupportsImages !== undefined || m.supportedThinkingLevels !== undefined || m.thinkingMode) {
      customModelOverrides.set(m.id, {
        ...(m.thinkingMode ? { thinkingMode: m.thinkingMode } : {}),
        ...(m.supportedThinkingLevels !== undefined ? { supportedThinkingLevels: m.supportedThinkingLevels } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
        ...(m.supportsImages !== undefined ? { supportsImages: m.supportsImages } : {}),
        ...(m.imageSupport ? { imageSupport: m.imageSupport } : {}),
        ...(m.learnedSupportsImages !== undefined ? { learnedSupportsImages: m.learnedSupportsImages } : {}),
      });
    }
  }
  const allIds = [...customEndpointModelIds];
  registry.registerProvider('custom-endpoint', {
    baseUrl,
    apiKey: resolveCustomEndpointApiKey(),
    api,
    authHeader: true,
    models: allIds.map(id => buildCustomEndpointModelDef(
      id,
      typeof initConfig?.customEndpoint?.supportsImages === 'boolean'
        ? { supportsImages: initConfig.customEndpoint.supportsImages }
        : undefined,
      customModelOverrides.get(id),
      api,
    )),
  });
  debugLog(`Registered custom endpoint: ${baseUrl} with ${allIds.length} model(s) [${allIds.join(', ')}], api: ${api}`);
}

/**
 * Return the shared Pi runtime and registry, refreshing the mutable credential
 * store first. Caching avoids rebuilding the provider catalog for every utility
 * completion while keeping token updates visible to all sessions.
 */
async function createAuthenticatedRuntime(): Promise<AuthenticatedRuntime> {
  const generation = runtimeConfigGeneration;
  if (!moduleCredentialStore) moduleCredentialStore = new InMemoryCredentialStore();
  const credentials = moduleCredentialStore;

  if (initConfig?.piAuth) {
    const { provider, credential } = initConfig.piAuth;
    const mode = await syncCredentialForPiSdk(credentials, provider, credential);
    if (mode === 'stored') {
      debugLog(`Injected ${credential.type} credential for provider: ${provider}`);
    } else {
      debugLog(`Using ambient ${credential.type} credential for provider: ${provider}`);
    }
  } else if (initConfig?.apiKey) {
    const apiKey = initConfig.apiKey;
    await credentials.modify('anthropic', async () => ({ type: 'api_key', key: apiKey }));
    debugLog('Injected API key into credential store (legacy fallback)');
  }

  // A concurrent init/runtime-config update changed the source of truth while
  // credential synchronization was awaiting its serialized store write.
  if (generation !== runtimeConfigGeneration) return createAuthenticatedRuntime();

  if (!moduleRuntimePromise) {
    let guardedBuild: Promise<AuthenticatedRuntime>;
    const build = (async () => {
      const modelRuntime = await PiModelRuntime.create({
        credentials,
        modelsPath: null,
        modelsStore: new InMemoryModelsStore(),
      });
      installContextBudgetGuard(modelRuntime, (info) => {
        debugLog(
          `Context budget ${info.phase}: ${info.model} ` +
          `${info.requestedMaxTokens} -> ${info.appliedMaxTokens}`,
        );
      });
      if (generation !== runtimeConfigGeneration) {
        throw new Error('Runtime configuration changed during initialization');
      }
      const codexProvider = modelRuntime.getProvider('openai-codex');
      if (codexProvider && initConfig?.piAuth?.provider === 'openai-codex') {
        modelRuntime.registerNativeProvider(withChatGptModels(codexProvider, () => initConfig?.customModels));
      }
      const googleProvider = modelRuntime.getProvider('google');
      if (googleProvider) {
        modelRuntime.registerNativeProvider(withGoogleModels(googleProvider, googleConnectionModels));
      }
      const modelRegistry = new PiModelRegistry(modelRuntime);

      const hasCustomEndpoint = !!initConfig?.baseUrl?.trim();
      if (hasCustomEndpoint && initConfig?.customEndpoint) {
        const { api } = initConfig.customEndpoint;
        const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
          ? initConfig.customModels
          : [initConfig.model || 'default']
        ).map(normalizeCustomEndpointModelEntry);
        customEndpointModelIds = new Set();
        customModelOverrides.clear();
        registerCustomEndpointModels(modelRegistry, api, initConfig.baseUrl!.trim(), modelEntries);
      } else if (hasCustomEndpoint) {
        debugLog('Custom endpoint without protocol config — models may not resolve. Set customEndpoint.api for proper routing.');
      }

      registerConfiguredOpenRouterModels(modelRegistry);
      piModelRegistry = modelRegistry;
      return { modelRuntime, modelRegistry };
    })();
    guardedBuild = build.catch((error) => {
      // A stale build from a preceding init must not clear a newer cache.
      if (moduleRuntimePromise === guardedBuild) moduleRuntimePromise = null;
      throw error;
    });
    moduleRuntimePromise = guardedBuild;
  }

  return moduleRuntimePromise;
}

async function ensureSession(): Promise<AgentSession> {
  if (piSession) return piSession;
  if (!initConfig) throw new Error('Cannot create session: init not received');

  const cwd = resolvedCwd();

  const { modelRuntime, modelRegistry } = await createAuthenticatedRuntime();

  // Build tools: coding tools + web tools wrapped with permission hooks + proxy tools.
  // Exact built-in providers use their official native search and citations
  // first. Resolve per call so token refreshes and model/connection changes
  // apply without recreating the session. AnySearch remains the isolated
  // default and explicit fallback; custom endpoint credentials never leave
  // their configured endpoint.
  const resolveAnySearchApiKey = (signal?: AbortSignal) =>
    requestAnySearchApiKey(send, pendingAnySearchApiKeys, 5_000, signal);
  const searchOptions = () => ({
    customEndpoint: !!initConfig?.customEndpoint,
    authType: initConfig?.authType,
    baseUrl: initConfig?.baseUrl,
    accountModels: initConfig?.piAuth?.provider === 'openai-codex'
      ? initConfig.customModels?.map(entry => typeof entry === 'string' ? entry : entry.id) : undefined,
  });
  const searchProvider = createDynamicSearchProvider(
    () => initConfig?.piAuth, () => initConfig?.model, resolveAnySearchApiKey, searchOptions,
  );
  const anySearchFallback = resolveSearchProvider(undefined, undefined, resolveAnySearchApiKey);
  const orderedProviders = createOrderedProviderResolver(
    async signal => {
      const response = await requestSearchSettings(send, pendingSearchSettings, undefined, signal);
      if (!('settings' in response)) throw new Error('Search settings response is missing');
      if (response.settings === undefined) throw new Error('Search settings response is invalid');
      return response.settings;
    },
    async (provider, signal) => {
      const response = await requestSearchSettings(send, pendingSearchSettings, provider, signal);
      if (typeof response.apiKey !== 'string') throw new Error('Search key response is invalid');
      return response.apiKey;
    },
    () => resolveSearchProvider(initConfig?.piAuth, initConfig?.model, resolveAnySearchApiKey,
      searchOptions()),
  );
  const searchTool = createSearchTool(searchProvider, anySearchFallback, orderedProviders);
  const webFetchTool = createWebFetchTool(() =>
    initConfig ? getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId) : null,
    () => cwd,
  );
  const webTools = [searchTool, webFetchTool];

  // Pi SDK tool registration contract:
  //   - `customTools` accepts ToolDefinition[] — our hook-wrapped objects go here
  //   - `tools` is a string[] name allowlist — MUST include every tool we want active,
  //     otherwise Pi SDK defaults to the built-in [read, bash, edit, write] set and
  //     silently filters out everything else. Custom tool names with matching built-in
  //     names override the SDK's raw implementation inside _refreshToolRegistry, so
  //     our hooked versions take effect (permissions + large-response summarization).
  //   - Do NOT pass tool *objects* to `tools` — `allowedToolNames = new Set(options.tools)`
  //     then `.has(name)` returns false for every string lookup → zero tools active.
  confinedShellCleanup?.(); confinedShellCleanup = undefined;
  const isolatedShell = initConfig.isolatedShellDirectory ? createIsolatedShell(initConfig.isolatedShellDirectory, {
    denyExternalBrowsers: initConfig.denyExternalBrowsers, officeDocument: initConfig.isolatedOfficeDocument,
  }) : undefined;
  confinedShellCleanup = isolatedShell?.dispose;
  const bashTool = registerRecoveryClass(createBashToolDefinition(cwd, {
    operations: isolatedShell?.operations,
    spawnHook: context => {
      const env = { ...githubShellEnvironment(context.env) };
      if (process.platform === 'win32') {
        if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';
        if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';
      }
      return { ...context, env };
    },
  }), 'unknown');
  if (isolatedShell && process.platform === 'win32') {
    bashTool.description = 'Execute a Windows cmd.exe command in the current working directory. Use cmd.exe syntax, not Bash: use && for sequencing, double quotes for paths, and %NAME% for environment variables. Do not use export, source, POSIX quoting, printf, or heredocs. For complex scripts, write a file first and invoke it with python -s, node, or bun. Returns stdout and stderr.';
    bashTool.promptSnippet = 'Execute Windows cmd.exe commands (python, node, bun)';
    bashTool.promptGuidelines = ['Use cmd.exe syntax in this isolated worker. You can inspect PI_* environment variables for current model and session details.'];
  }
  if (process.platform === 'win32') {
    const timeoutDescription = `Timeout in seconds. Defaults to ${WINDOWS_BASH_DEFAULT_TIMEOUT_SECONDS} on Windows. Set this explicitly for longer commands.`;
    const timeoutSchema = { ...bashTool.parameters.properties.timeout, description: timeoutDescription };
    bashTool.parameters = {
      ...bashTool.parameters,
      properties: { ...bashTool.parameters.properties, timeout: timeoutSchema },
    };
    bashTool.description += ` ${timeoutDescription} For legacy Word .doc text, call Read directly. When invoking PowerShell scripts, keep the script's exit status and stream progress before slow steps. Windows PowerShell 5.1 needs a BOM on UTF-8 scripts containing non-ASCII characters.`;
  }
  const builtinDefs = [
    registerRecoveryClass(createSelectionReadToolDefinition(cwd, undefined, {
      getOptions: currentImageProcessingOptions,
    }), 'read-only'),
    bashTool,
    registerRecoveryClass(createEditToolDefinition(cwd, { operations: nativeEditOperations }), 'file-verifiable'),
    registerRecoveryClass(createWriteToolDefinition(cwd, { operations: nativeWriteOperations }), 'file-verifiable'),
    registerRecoveryClass(createGrepToolDefinition(cwd), 'read-only'),
    registerRecoveryClass(createFindToolDefinition(cwd), 'read-only'),
    registerRecoveryClass(createLsToolDefinition(cwd), 'read-only'),
    registerRecoveryClass(createSessionHistoryTool(() => piSession?.sessionManager), 'read-only'),
    registerRecoveryClass(createTaskContextTool(() => piSession?.sessionManager), 'idempotent'),
  ];
  confinedBashTool = isolatedShell ? builtinDefs[1] : undefined;
  confinedBashDirectory = isolatedShell?.directory;
  builtinDefs.push(...createDocumentTools(() => cwd, () => initConfig?.documentSourceDirectory, initConfig?.proDocumentReading).map(tool => registerRecoveryClass(tool, 'read-only')));
  const proxyTools = buildProxyTools();
  // Pi sessions can switch models at runtime, while their registered tool schemas
  // are fixed for the lifetime of the session. Keep the schemas provider-neutral
  // and strict so a later model switch cannot leave stale metadata requirements.
  const wrappedAll = wrapToolsWithHooks([...builtinDefs, ...webTools, ...proxyTools], false);
  activeSpawnTools = wrappedAll.filter(
    tool => resolveSessionToolProxyName(tool.name) === 'mcp__session__spawn_session',
  );
  const toolAllowlist = wrappedAll.map(t => t.name);
  debugLog(`Session tools: ${builtinDefs.length} builtin + ${webTools.length} web + ${proxyTools.length} proxy = ${wrappedAll.length} total`);

  // Build session options
  const sessionOptions: CreateAgentSessionOptions = {
    cwd,
    modelRuntime,
    customTools: wrappedAll,
    tools: toolAllowlist,
  };

  // Keep Pi off ~/.pi/agent and off a trusted cwd `.pi` (extensions, skills, settings).
  // Session paths still get an empty `<session>/.pi-agent`; an explicit agentDir is honored.
  // Selection manages its own skills catalog and system prompt, so suppress Pi's default
  // scanning of global `~/.agents/skills/`, Pi SDK `<docs>`, prompt templates, and themes.
  const isolatedAgentDir = resolveIsolatedAgentDir({
    sessionPath: initConfig.sessionPath,
    agentDir: initConfig.agentDir,
  });
  sessionOptions.agentDir = isolatedAgentDir;
  piSettingsManager = createIsolatedPiSettings();
  sessionOptions.settingsManager = piSettingsManager;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: isolatedAgentDir,
    settingsManager: piSettingsManager,
    noSkills: !initConfig.agentDir,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: '',
  });
  await resourceLoader.reload();
  sessionOptions.resourceLoader = resourceLoader;
  // Selection already fits its images with the connection policy. Keep SDK resizing for
  // explicit Pi extension directories, whose tools can return images outside that path.
  piSettingsManager.setImageAutoResize(Boolean(initConfig.agentDir));

  if (initConfig.sessionPath) {
    const { sessionDir } = resolvePiSessionPaths(initConfig.sessionPath, initConfig.agentDir);

    // Session resume: use a per-Craft-session directory so the Pi SDK can
    // persist and resume its own session across subprocess restarts.
    mkdirSync(sessionDir, { recursive: true });

    sessionOptions.sessionManager = createPiSessionManager({
      cwd,
      sessionDir,
      resumeSdkSessionId: initConfig.resumeSdkSessionId,
      branchFromSessionPath: initConfig.branchFromSessionPath,
      branchFromSdkSessionId: initConfig.branchFromSdkSessionId,
      branchFromSdkTurnId: initConfig.branchFromSdkTurnId,
      forceFreshSession: initConfig.forceFreshSession,
    });
    if (initConfig.toolResultRecovery) {
      restoreToolResults(sessionOptions.sessionManager,
        getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId), initConfig.toolResultRecovery);
      initConfig.toolResultRecovery = undefined;
    }

  }

  // Set model if specified
  if (initConfig.model) {
    let piModel: ReturnType<typeof resolveSessionPiModel>;
    try {
      piModel = resolveSessionPiModel(modelRegistry, initConfig.model);
    } catch (error) {
      throw new Error(`无法解析 Pi 模型 ${initConfig.model}：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!piModel) throw new Error(`模型 ${initConfig.model} 不在当前 Pi SDK 目录中，请重新选择可用模型。`);
    // Never let an incompatible or retired ID fall through to Pi's default.
    const resolvedProvider = piModel.provider;
    if (initConfig.piAuth && resolvedProvider !== initConfig.piAuth.provider && resolvedProvider !== 'custom-endpoint') {
      throw new Error(`模型 ${initConfig.model} 属于 ${resolvedProvider}，与当前认证提供方 ${initConfig.piAuth.provider} 不匹配。`);
    }
    sessionOptions.model = piModel;
    setInterceptorApiHints(piModel);
  } else {
    setInterceptorApiHints(undefined);
  }

  // Set thinking level
  const requestedThinking = normalizeThinkingLevel(initConfig.thinkingLevel);
  const piThinkingLevel = requestedThinking
    ? THINKING_TO_PI[sessionOptions.model
      ? resolveSessionThinkingLevel(sessionOptions.model as ThinkingModelRef, requestedThinking)
      : requestedThinking]
    : undefined;
  if (piThinkingLevel) {
    sessionOptions.thinkingLevel = piThinkingLevel;
  }

  piSettingsManager ??= createIsolatedPiSettings();
  sessionOptions.settingsManager = piSettingsManager;
  piSettingsManager.setCompactionEnabled(true);
  applyCompactionPolicy(sessionOptions.model, true);

  // Create the session — tools flow through customTools + allowlist (see comment above).
  const { session } = await createAgentSession(sessionOptions);
  installToolExecutionOutcomeTracking(session.agent);
  installUnknownToolGuard(session);
  applyContextMeterConnection();
  installCompactionPolicy(session, initConfig?.swarmAgentTokenBudget, readRuntimeContext);
  installFastServiceTier(session, () => initConfig?.fastMode);
  installGoogleToolSchemaSanitizer(session);
  applyCompactionPolicy(session.model, true);
  piSession = session;
  registeredToolNames = toolAllowlist;
  session.setActiveToolsByName(computeActiveToolNames(registeredToolNames));

  toolsChanged = false;
  debugLog(`Created Pi session: ${session.sessionId} (${wrappedAll.length} tools)`);

  // Tool-set rebuilds recreate the session in this process. Keep the child's
  // SDK id so the next createPiSessionManager resumes the branch instead of
  // forking the parent again.
  if (initConfig) initConfig.resumeSdkSessionId = session.sessionId;

  // Notify main process of session ID
  send({ type: 'session_id_update', sessionId: session.sessionId });

  return session;
}


// ============================================================
// Tool Wrapping (Permission Enforcement + Large Response Summarization)
// ============================================================

/**
 * Shared permission enforcement for both coding tools and proxy tools.
 * Checks mode-manager rules and, in Ask mode, prompts the user via the
 * pending-permissions handshake. Throws on deny or block.
 */
/**
 * Send pre_tool_use_request to main process and wait for response.
 * Returns the (potentially modified) input if approved, throws if blocked.
 * All permission checking, transforms, and source activation happen in the main process.
 */
let confinedShellCleanup: (() => void) | undefined;
let confinedBashTool: object | undefined;
let confinedBashDirectory: string | undefined;

async function requestPreToolUseApproval(
  sdkToolName: string,
  input: Record<string, unknown>,
  toolCallId?: string,
  recoveryClass: 'read-only' | 'idempotent' | 'file-verifiable' | 'unknown' = 'unknown',
  confinedShellDirectory?: string,
  signal?: AbortSignal,
): Promise<
  | { action: 'execute'; input: Record<string, unknown> }
  | { action: 'prepare_source_guide'; preparation: SourceGuidePreparation }
> {
  const answerError = answerExecutionError({
    runId: answerRunId,
    accepted: answerAccepted,
    recovery: answerRecovery,
    batchSize: answerBatchSize,
    siblingsSettled: isAnswerTool(sdkToolName) && answerBatchGate.canSettleAnswer,
    answerCalls: answerBatchGate.answerCount,
  }, sdkToolName);
  if (answerError) throw new Error(answerError);
  const requestId = `pi-ptu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Permission prompts intentionally have no execution deadline.
  const response = await waitForBridgeReply(pendingPreToolUse, requestId, {
    signal, interrupted: { action: 'block', reason: 'Aborted' },
  }, () => send({
    type: 'pre_tool_use_request',
    confinedShellDirectory,
    recoveryClass,
    answerRunId,
    requestId,
    toolName: sdkToolName,
    ...(toolCallId ? { toolCallId } : {}),
    ...(currentAssistantGeneration ? { assistantGeneration: currentAssistantGeneration } : {}),
    input,
  }));

  if (response.action === 'prepare_source_guide') {
    if (!response.sourceGuide || !toolCallId) {
      if (toolCallId) {
        const bufferedStart = sourceGuideEventGate.releaseStart(toolCallId);
        if (bufferedStart) send({ type: 'event', event: bufferedStart });
      }
      throw new Error(`Source guide preparation for "${sdkToolName}" is incomplete; the tool was not executed.`);
    }
    sourceGuideEventGate.suppress(toolCallId, response.sourceGuide);
    return { action: 'prepare_source_guide', preparation: response.sourceGuide };
  }

  if (toolCallId) {
    const bufferedStart = sourceGuideEventGate.releaseStart(toolCallId);
    if (bufferedStart) send({ type: 'event', event: bufferedStart });
  }

  if (response.action === 'block') {
    throw new Error(response.reason || `Tool "${sdkToolName}" is not allowed`);
  }

  return {
    action: 'execute',
    input: response.action === 'modify' && response.input ? response.input : input,
  };
}

function wrapToolsWithHooks(
  tools: ToolDefinition<any, any>[],
  allowRichMetadata: boolean,
): ToolDefinition<any, any>[] {
  return tools.map(tool => wrapSingleTool(tool, allowRichMetadata));
}

function makeErrorResult(message: string): AgentToolResult<any> {
  return {
    content: [{ type: 'text', text: message }],
    details: { isError: true },
  };
}

function wrapSingleTool(
  tool: ToolDefinition<any, any>,
  allowRichMetadata: boolean,
): ToolDefinition<any, any> {
  const originalExecute = tool.execute;
  const parameters = allowRichMetadata
    ? allowCraftMetadataProperties(tool.parameters)
    : tool.parameters;
  const sdkToolName = PI_TOOL_NAME_MAP[tool.name] || resolveSessionToolProxyName(tool.name);
  const prepareArguments = createRecoveringArgumentPreparer(
    sdkToolName,
    tool.prepareArguments,
    allowRichMetadata,
    reportToolCompatEvents,
  );

  const wrappedExecute: ToolDefinition<any, any>['execute'] = async (
    toolCallId,
    params,
    signal,
    onUpdate,
    ctx,
  ) => {
    let executionStarted = false;
    try {
      let inputObj: Record<string, unknown> = { ...(params as Record<string, unknown>) };
      // Extract intent before main process strips metadata (used for summarization)
      const intent = typeof inputObj._intent === 'string' ? inputObj._intent : undefined;

      // Normalize Pi SDK parameter names: path → file_path
      if ((sdkToolName === 'Write' || sdkToolName === 'Edit' || sdkToolName === 'MultiEdit' || sdkToolName === 'NotebookEdit')
          && typeof inputObj.path === 'string' && !inputObj.file_path) {
        inputObj = { ...inputObj, file_path: inputObj.path };
      }

      const fanOutQualification = pendingSpawnFanOutQualifications.consume(toolCallId);
      if (fanOutQualification && inputObj.qualification == null) {
        inputObj = { ...inputObj, qualification: fanOutQualification };
      }

      const executingRunId = answerRunId;
      if (isAnswerTool(sdkToolName) && answerBatchSize > 1) {
        await answerBatchGate.waitForSiblings(signal);
      }
      if (signal?.aborted || answerAccepted || executingRunId !== answerRunId) {
        throw new Error('Tool execution was interrupted.');
      }
      // Send to main process for permission checking + transforms
      const approval = await requestPreToolUseApproval(sdkToolName, inputObj, toolCallId, registeredRecoveryClass(tool), tool === confinedBashTool ? confinedBashDirectory : undefined, signal);
      if (approval.action === 'prepare_source_guide') {
        return withExecutionOutcome({
          content: [{ type: 'text', text: formatSourceGuidePreparationResult(approval.preparation) }],
          details: { isError: false },
        }, 'not-performed');
      }
      inputObj = approval.input;

      // Metadata is for Craft UI only. Keep a final defensive strip here so the
      // upstream Pi tool implementation always receives clean executable args,
      // even if a future pre-tool-use path returns `allow` without modification.
      inputObj = stripCraftMetadata(inputObj);

      if (signal?.aborted || answerAccepted || executingRunId !== answerRunId) throw new Error('Tool execution was interrupted.');
      if (answerRecovery) throw new Error('Tools are unavailable during answer recovery. Write the final answer as plain text.');
      const screenshot = isScreenshotProxyCall(sdkToolName, inputObj);
      let timeoutMs = screenshot ? proxyReplyDeadlineMs(sdkToolName, inputObj) : undefined;
      if (sdkToolName === 'Bash') {
        if (process.platform === 'win32' && inputObj.timeout === undefined) {
          inputObj = { ...inputObj, timeout: WINDOWS_BASH_DEFAULT_TIMEOUT_SECONDS };
        }
        if (typeof inputObj.timeout === 'number' && Number.isFinite(inputObj.timeout) && inputObj.timeout > 0) {
          timeoutMs = inputObj.timeout * 1000;
        }
      } else if (sdkToolName === 'Read') {
        const path = inputObj.path ?? inputObj.file_path;
        if (typeof path === 'string' && extname(path).toLowerCase() === '.doc') timeoutMs = LEGACY_WORD_TIMEOUT_MS;
      }
      // Execute original tool with (potentially modified) input
      const fileOperation = registeredRecoveryClass(tool) === 'file-verifiable'
        && (sdkToolName === 'Write' || sdkToolName === 'Edit');
      if (fileOperation && (!initConfig || !piSession?.sessionId)) throw new Error('Native file operation session identity is unavailable');
      const execute = () => originalExecute(toolCallId, inputObj, signal, onUpdate, ctx);
      executionStarted = true;
      const executionStartedAt = Date.now();
      onUpdate?.({ content: [], details: { selectionToolProgress: {
        phase: 'running', at: executionStartedAt,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      } } });
      const executed = fileOperation
        ? await withToolFileOperation(getSessionPath(initConfig!.workspaceRootPath, initConfig!.sessionId), {
          sessionId: initConfig!.sessionId, sdkSessionId: piSession!.sessionId, answerRunId: executingRunId,
          toolCallId, toolName: sdkToolName,
        }, execute)
        : await execute();
      onUpdate?.({ content: [], details: { selectionToolProgress: {
        phase: 'processing_result', at: Date.now(), executionMs: Date.now() - executionStartedAt,
      } } });
      const failed = executed.isError === true || executed.details?.isError === true;
      // A failed standalone capture has no uncertain page mutation to reconcile.
      const result = withExecutionOutcome(executed, failed && !screenshot ? 'unknown' : 'completed');

      // Preserve full source guides and explicit history access contracts.
      const preserveContextSource = tool.name === 'session_history' || tool.name === 'task_context';
      if (!preserveContextSource && initConfig) {
        try {
          return await compactToolResult(result, {
            toolName: sdkToolName, input: inputObj, intent, userRequest: currentUserMessage,
            sessionPath: getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId),
            contextWindow: piSession?.agent.state.model?.contextWindow,
            summarize: runMiniCompletion,
          });
        } catch (error) {
          debugLog(`Large response handling failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      return result;
    } catch (error) {
      return withExecutionOutcome({ content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], details: { isError: true } },
        !executionStarted || error instanceof ToolNotPerformedError ? 'not-performed' : 'unknown');
    } finally {
      answerBatchGate.markDone(toolCallId, sdkToolName);
    }
  };

  return {
    ...tool,
    parameters,
    prepareArguments,
    execute: wrappedExecute,
  };
}

// ============================================================
// Proxy Tools (tools executed in main process)
// ============================================================

/** Internal read-only context is independent of the model's answer-recovery tool restrictions. */
async function readRuntimeContext(signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted || !proxyToolDefs.some(tool => resolveSessionToolProxyName(tool.name) === 'mcp__session__get_session_info')) return undefined;
  const requestId = `context-${randomUUID()}`;
  const result = await new Promise<ProxyToolExecutionResult>(resolve => {
    const finish = (value: ProxyToolExecutionResult) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      pendingToolExecutions.delete(requestId);
      resolve(value);
    };
    const cancel = () => finish({ content: '', isError: true });
    const timer = setTimeout(cancel, 2000);
    signal?.addEventListener('abort', cancel, { once: true });
    pendingToolExecutions.set(requestId, { resolve: finish });
    send({ type: 'runtime_context_request', requestId, answerRunId });
  });
  if (result.isError) return JSON.stringify({ unavailable: true, instruction: 'Live scheduler state unavailable. Do not infer completion from an old summary.' });
  try {
    const info = JSON.parse(normalizeProxyToolContent(result.content).filter(part => part.type === 'text').map(part => part.text).join(''));
    return info.orchestration ? JSON.stringify(info.orchestration) : undefined;
  } catch {
    return JSON.stringify({ unavailable: true });
  }
}

function buildProxyTools(): ToolDefinition<any, any>[] {
  debugLog(`Building proxy tools from ${proxyToolDefs.length} definitions: ${proxyToolDefs.map(t => t.name).join(', ')}`);

  return proxyToolDefs.map<ToolDefinition<any, any>>(def => {
    const executionName = resolveSessionToolProxyName(def.name);
    return registerRecoveryClass({
      name: def.name,
      label: def.name
        .replace(/^mcp__.*?__/, '')
        .replace(/_/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2'),
      description: def.description,
      // Pi SDK omits tools without promptSnippet from the system prompt's
      // "Available tools" section, making them invisible to the LLM.
      // Short-name aliases stay in the registry for exact-name lookup but are
      // kept out of that text list so the model does not see duplicates.
      promptSnippet: executionName !== def.name
        ? undefined
        : def.description.length > 200
          ? def.description.slice(0, 197) + '...'
          : def.description,
      parameters: def.inputSchema,
      execute: async (
        _toolCallId: string,
        params: any,
        signal?: AbortSignal,
      ): Promise<AgentToolResult<any>> => {
        if (isTurnCompletionTool(executionName)) answerSubmissionSdkMessageId = answerSdkMessageId ?? piSession?.sessionManager.getLeafId() ?? undefined;
        const requestId = `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const interrupted: ProxyToolExecutionResult = {
          isError: true, content: 'Tool wait interrupted. Operation outcome unknown; verify before retrying.',
        };
        const screenshot = isScreenshotProxyCall(executionName, params);
        const result = await waitForBridgeReply(pendingToolExecutions, requestId, {
          signal, interrupted, timeoutMs: proxyReplyDeadlineMs(executionName, params),
          timedOut: { isError: true, content: screenshot
            ? 'Browser screenshot did not return. Verify that the browser is responsive, then retry the screenshot if needed.'
            : 'Tool execution reply deadline exceeded. Operation outcome unknown; do not automatically retry.' },
          onTimeout: () => {
            // A standalone capture does not change the page. Let the model recover.
            if (screenshot) return;
            send({ type: 'error', code: 'tool_wait_timeout', message: '工具执行回包超时，已停止本轮。操作结果尚未确认，请核对实际结果后再继续。' });
            void handleAbort();
          },
        }, () => send({
          type: 'tool_execute_request',
          answerRunId,
          toolCallId: _toolCallId,
          sdkMessageId: answerSubmissionSdkMessageId ?? answerSdkMessageId,
          sdkTurnAnchor: piSession?.sessionManager.getLeafId() ?? undefined,
          requestId,
          toolName: executionName,
          args: params as Record<string, unknown>,
        }));

        if (acceptsTurnCompletion(executionName, result)) answerAccepted = true;
        const documentRender = executionName === 'mcp__session__document_render';
        const { content, blockedImages } = await fitToolResultImages(
          normalizeProxyToolContent(result.content),
          documentRender ? documentRenderImageProcessingOptions() : currentImageProcessingOptions(),
          {
            signal,
            // Bundled Bun on Windows can stall starting a Worker after a document render reply.
            preferInProcess: process.platform === 'win32' && documentRender,
            enforceModelLimits: documentRender,
          },
        );
        return {
          content,
          details: proxyToolDetails({ isError: result.isError || blockedImages > 0 }),
        };
      },
    }, executionName === 'mcp__session__task_help' ? 'read-only' : 'unknown');
  });
}

// ============================================================
// LLM Query (ephemeral session for call_llm + mini completions)
// ============================================================

async function queryLlm(request: LLMQueryRequest, signal?: AbortSignal): Promise<LLMQueryResult> {
  signal?.throwIfAborted();
  const strict = request.purpose === 'progress-evaluation';
  let queryUsage: Pick<LLMQueryResult, 'inputTokens' | 'outputTokens' | 'stopReason' | 'costUsd'> = {};
  if (!initConfig) throw new Error('Cannot run queryLlm: init not received');

  debugLog('[queryLlm] Starting');

  // Resolve against the shared authenticated runtime used by the main session.
  const { modelRuntime, modelRegistry } = await createAuthenticatedRuntime();

  const piAuthProvider = initConfig.piAuth?.provider;
  let model: string

  // Custom endpoints must not fall through to the OpenAI/Anthropic catalogs.
  // Those requests never reach the local worker, so the UI looks stalled.
  if (shouldPreferCustomEndpoint()) {
    const customModel = resolveUtilityModelId({
      requestModel: request.model,
      miniModel: initConfig.miniModel,
      sessionModel: initConfig.model,
      customModels: initConfig.customModels,
      piAuthProvider,
      preferCustomEndpoint: true,
      registry: modelRegistry,
    });
    if (!customModel) {
      throw new Error('Could not resolve a custom-endpoint model for utility completion');
    }
    if (strict && stripPiPrefix(customModel).toLowerCase() !== 'laufry') throw new Error('Laufry is unavailable on this connection');
    model = customModel;
  } else {
    // Unspecified call_llm inherits the current session model (#192).
    // Title generation / summarization pass miniModel explicitly.
    // If that session model uses a different provider than the user
    // authenticated with, fall back to a provider-compatible default.
    const inheritedModel = request.model ?? initConfig.model
    model = inheritedModel ?? initConfig.miniModel ?? getDefaultSummarizationModel();

    // If piAuth is set, the chosen model must resolve under that provider.
    // Pi SDK will fail with "No API key found" if the model requires a different provider.
    // Exception: 'custom-endpoint' provider is always compatible because it has its own
    // API key configured via resolveCustomEndpointApiKey() and doesn't use the credential store.
    // isDeniedMiniModelId only applies to the utility fallback, not an explicit
    // or current-session model — those should run as requested (#192).
    if (initConfig.piAuth) {
      const authProvider = initConfig.piAuth.provider;
      const bareModel = model.startsWith('pi/') ? model.slice(3) : model;
      const resolved = resolveSessionPiModel(modelRegistry, bareModel);
      const resolvedProvider = (resolved as any)?.provider;
      const isCompatible = resolvedProvider === authProvider || resolvedProvider === 'custom-endpoint';
      const deniedUtility = !inheritedModel && isDeniedMiniModelId(model, piAuthProvider);
      if (!resolved || !isCompatible || deniedUtility) {
        if (strict) throw new Error('Laufry is unavailable on this connection');
        // Anthropic: keep Haiku (the cheap/fast mini). For every other provider
        // Haiku is unresolvable, so walk PI_PREFERRED_DEFAULTS for a model that
        // actually works under the user's auth.
        const providerDefault = authProvider === 'anthropic'
          ? undefined
          : pickProviderAppropriateMiniModel(authProvider, modelRegistry, false, initConfig.customModels);
        if (!providerDefault && authProvider === 'openai-codex') {
          throw new Error('当前 ChatGPT 账户没有可用于此操作的模型，请刷新模型列表。');
        }
        const fallback = providerDefault ?? getDefaultSummarizationModel();
        debugLog(`[queryLlm] Model ${bareModel} incompatible with ${authProvider} (resolved: ${resolvedProvider}), falling back to ${fallback}`);
        model = fallback;
      }
    }
  }

  const promptImages = callLlmPromptImages(request.images);

  const runQueryWithModel = async (modelId: string): Promise<string> => {
    debugLog(`[queryLlm] Using model: ${modelId}`);

    // Resolve model — fail fast if unresolvable so we don't let the Pi SDK
    // fall back to its own internal default (which may require a provider
    // the user hasn't authenticated with, surfacing as a misleading
    // "No API key found for <provider>" error).
    const piModel = resolveSessionPiModel(modelRegistry, modelId);
    if (!piModel) {
      throw new Error(
        `Could not resolve model "${modelId}" for provider "${initConfig!.piAuth?.provider ?? '(unknown)'}"`,
      );
    }

    signal?.throwIfAborted();
    // Create minimal ephemeral session
    const isolatedResources: ResourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => request.systemPrompt,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
      extendResources: () => {}, reload: async () => {},
    };
    const ephemeralOptions: CreateAgentSessionOptions = {
      cwd: resolvedCwd(),
      agentDir: isolatedQueryAgentDir(),
      modelRuntime,
      tools: [],
      sessionManager: PiSessionManager.inMemory(),
      settingsManager: createIsolatedPiSettings(
        strict ? { compaction: { enabled: false }, retry: { enabled: false } } : undefined,
      ),
      ...(strict ? { resourceLoader: isolatedResources } : {}),
      model: piModel,
    };

    const { session: ephemeralSession } = await createAgentSession(ephemeralOptions);

    // Pi SDK ignores options.model for ephemeral sessions (same issue as options.tools).
    // Explicitly set the model after creation to ensure the mini model is used.
    try {
      await ephemeralSession.setModel(piModel);
    } catch (error) {
      if (strict) { ephemeralSession.dispose(); throw error; }
      debugLog(`[queryLlm] Failed to set model on ephemeral session, proceeding with default`);
    }
    ephemeralSession.setActiveToolsByName([]);
    if (strict) {
      ephemeralSession.setAutoCompactionEnabled(false);
      ephemeralSession.settingsManager.setRetryEnabled(false);
    }
    const stream = ephemeralSession.agent.streamFunction;
    ephemeralSession.agent.streamFunction = (model, context, options) => stream(model, context, {
      ...options,
      ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    });
    const abort = () => { void ephemeralSession.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    debugLog(`[queryLlm] Created ephemeral session: ${ephemeralSession.sessionId}`);

    // Pi drops image blocks when the model `input` list has no `image`.
    // call_llm only attaches images after the resolved model supports vision,
    // so this ephemeral model must accept them even if its catalog entry lagged.
    if (promptImages) {
      const current = ephemeralSession.model as { input?: string[] };
      const aligned = alignModelImageInput(current, true);
      if (aligned.input && aligned.input !== current.input) current.input = [...aligned.input];
    }

    // Force the system prompt — see system-prompt-override.ts for why direct
    // assignment to `state.systemPrompt` doesn't survive `session.prompt()`.
    const promptForSession =
      (request.systemPrompt ?? 'Reply with ONLY the requested text. No explanation.')
      + (request.outputSchema ? `\nReturn only JSON matching this schema: ${JSON.stringify(request.outputSchema)}` : '');
    applySystemPromptOverride(ephemeralSession, promptForSession);

    // Collect response text and errors from events
    let result = '';
    let lastError = '';
    let completionResolve: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });

    const unsub = ephemeralSession.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'message_end') {
        // Only capture assistant messages — Pi SDK emits message_end for user messages too
        const msg = event.message as {
          role?: string;
          content?: string | Array<{ type: string; text?: string }>;
          stopReason?: string;
          errorMessage?: string;
          usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
        };
        if (msg.role !== 'assistant') return;
        queryUsage = { stopReason: msg.stopReason,
          inputTokens: (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0),
          outputTokens: msg.usage?.output ?? 0, costUsd: msg.usage?.cost?.total ?? 0 };

        // Capture API errors from message_end (e.g. auth failures, model errors)
        if (msg.stopReason === 'error' && msg.errorMessage) {
          lastError = msg.errorMessage;
          debugLog(`[queryLlm] API error in message_end: ${msg.errorMessage}`);
        }

        if (typeof msg.content === 'string') {
          result = msg.content;
        } else if (Array.isArray(msg.content)) {
          result = msg.content
            .filter((c) => c.type === 'text' && c.text)
            .map((c) => c.text!)
            .join('');
        }
      }
      if (event.type === 'agent_end') {
        completionResolve();
      }
    });

    try {
      signal?.throwIfAborted();
      const prompted = promptImages
        ? ephemeralSession.prompt(request.prompt, { images: promptImages })
        : ephemeralSession.prompt(request.prompt);
      await withTimeout(
        prompted.then(() => completionPromise),
        request.timeoutMs ?? LLM_QUERY_TIMEOUT_MS,
        `queryLlm timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`
      );
      debugLog(`[queryLlm] Result length: ${result.trim().length}`);

      // If we got no text but captured an error, throw so callers see the real issue
      if (!result.trim() && lastError) {
        throw new Error(lastError);
      }

      return result.trim();
    } finally {
      signal?.removeEventListener('abort', abort);
      await ephemeralSession.abort();
      unsub();
      ephemeralSession.dispose();
    }
  };

  const providerPreferredFallbacks = piAuthProvider
    ? (PI_PREFERRED_DEFAULTS[piAuthProvider] ?? []).map((id) => (id.startsWith('pi/') ? id : `pi/${id}`))
    : [];
  // Custom endpoints stay on custom-endpoint. Catalog fallbacks (gpt-5-mini,
  // Haiku) would send the retry somewhere else and leave the local worker idle.
  const fallbackCandidates = shouldPreferCustomEndpoint()
    ? [initConfig.model, initConfig.miniModel].filter(
        (candidate): candidate is string =>
          !!candidate && !isDeniedMiniModelId(candidate, piAuthProvider),
      )
    : [
        // Removed 'pi/gpt-5.1-codex-mini' (#596) — stale on several OpenAI catalogs.
        // The connection-configured miniModel is still tried via `initConfig.miniModel`.
        'pi/gpt-5-mini',
        initConfig.miniModel,
        ...providerPreferredFallbacks,
        getDefaultSummarizationModel(),
      ].filter((candidate): candidate is string => !!candidate && !isDeniedMiniModelId(candidate, piAuthProvider));

  const triedModels = new Set<string>();
  let currentModel = model;

  while (true) {
    triedModels.add(currentModel);
    try {
      const text = await runQueryWithModel(currentModel);
      return { text, model: currentModel, ...queryUsage };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const shouldRetry = isModelNotFoundError(errorMsg);

      if (!shouldRetry || strict || signal?.aborted) {
        throw error;
      }

      const retryModel = fallbackCandidates.find(candidate => {
        if (triedModels.has(candidate)) return false;
        try {
          const resolved = resolvePiModel(modelRegistry, candidate, initConfig!.piAuth?.provider, shouldPreferCustomEndpoint());
          if (!resolved) return false;
          const rp = (resolved as { provider?: string }).provider;
          if (shouldPreferCustomEndpoint()) {
            return rp === 'custom-endpoint';
          }
          if (initConfig!.piAuth) {
            if (rp !== initConfig!.piAuth.provider && rp !== 'custom-endpoint') {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      });

      if (!retryModel) {
        throw error;
      }

      debugLog(`[queryLlm] Model ${currentModel} not found, retrying with ${retryModel}`);
      currentModel = retryModel;
    }
  }
}

async function preExecuteCallLlm(input: Record<string, unknown>): Promise<LLMQueryResult> {
  const sessionPath = initConfig
    ? getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId)
    : undefined;
  const request = await buildCallLlmRequest(input, {
    backendName: 'Pi',
    sessionPath,
    defaultModel: initConfig?.model,
    imageSupport: {
      models: initConfig?.customModels,
      endpointSupportsImages: initConfig?.customEndpoint?.supportsImages,
      allowCatalogLookup: !initConfig?.customEndpoint,
    },
  });
  return queryLlm(request);
}

async function runMiniCompletion(prompt: string): Promise<string | null> {
  try {
    const result = await queryLlm({
      prompt,
      model: initConfig?.miniModel ?? getDefaultSummarizationModel(),
    });
    const text = result.text || null;
    debugLog(`[runMiniCompletion] Result: ${text ? `"${text.slice(0, 200)}"` : 'null'}`);
    return text;
  } catch (error) {
    debugLog(`[runMiniCompletion] Failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ============================================================
// Event Handling
// ============================================================

function extractToolExecutionMetadata(args: Record<string, unknown> | undefined): ToolExecutionMetadata | undefined {
  if (!args) return undefined;

  const intent = typeof args._intent === 'string' ? args._intent : undefined;
  const displayName = typeof args._displayName === 'string' ? args._displayName : undefined;

  if (!intent && !displayName) return undefined;

  return {
    intent,
    displayName,
    source: 'interceptor',
  };
}

function handleSessionEvent(event: AgentSessionEvent): void {
  if (event.type === 'message_update') {
    const kind = event.assistantMessageEvent?.type;
    if (kind === 'text_delta' || kind === 'thinking_delta') {
      const delta = event.assistantMessageEvent?.delta;
      streamTrace('sdk-event', { event: kind, chars: typeof delta === 'string' ? delta.length : 0 });
    }
  }
  let forwardedEvent: OutboundAgentEvent = event;
  // abort() is how the SDK yields after the accepted tool receipt. Its empty
  // aborted assistant stub is not a provider interruption or another answer.
  // Keep genuine error/truncation events and all unaccepted aborts visible.
  if (answerAccepted && event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'aborted') return;
  if (event.type === 'message_end' && event.message.role === 'toolResult' && answerAccepted && isTurnCompletionTool(event.message.toolName)) {
    const currentSession = piSession;
    const correlation = answerSubmissionSdkMessageId;
    // Run after the SDK appends the successful tool result. A branch at this
    // entry contains both the answer arguments and the matching tool receipt.
    queueMicrotask(() => {
      const anchor = currentSession?.sessionManager.getLeafId();
      if (currentSession && currentSession === piSession && correlation && anchor) {
        send({ type: 'event', event: { type: 'pi_turn_anchor', sdkMessageId: correlation, sdkTurnAnchor: anchor } as unknown as OutboundAgentEvent });
        void currentSession.abort();
      }
    });
  }

  // Log API errors for debugging and attach provider-native turn anchor for branch cutoffs.
  if (event.type === 'message_end') {
    const msg = event.message as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
      content?: Array<{
        type: string;
        id?: string;
        name?: string;
        arguments?: unknown;
      }>;
    } | undefined;
    if (msg?.stopReason === 'error') {
      debugLog(`API error in message_end: ${msg.errorMessage || 'unknown'}`);
      const parsed = msg.errorMessage ? parseUnsupportedThinkingEffort(msg.errorMessage) : undefined;
      const model = piSession?.model as { id?: string; provider?: string } | undefined;
      if (parsed && model?.id) {
        const current = (initConfig?.thinkingLevel || 'medium') as ThinkingLevel;
        const known = modelThinkingCapability({ id: model.id, provider: model.provider, reasoning: true });
        const allowed = parsed.allowed?.length
          ? parsed.allowed
          : (parsed.rejected && known.mode === 'levels' ? known.levels.filter(level => level !== parsed.rejected) : []);
        if (allowed.length > 0) {
          const next = constrainThinkingLevel(current, allowed);
          const piLevel = THINKING_TO_PI[next];
          if (piLevel) {
            try { piSession?.setThinkingLevel(piLevel); } catch { /* next turn still uses the cached probe */ }
            if (initConfig) initConfig.thinkingLevel = next;
            publishThinkingProbe(model.id, model.provider, allowed, next);
          }
        }
      }
    }

    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      const previewFenceCalls = noteAssistantPreviewFenceToolCalls(
        msg.content,
        currentToolCompatContext(),
      );
      for (const event of previewFenceCalls) {
        debugLog(`tool-compat ${JSON.stringify(event)}`);
      }
    }

    if (msg?.role === 'assistant' && piSession) {
      // Pi AssistantMessage need not retain the provider's message id. This
      // correlation token is separate from the real persisted SDK entry below.
      const sdkMessageId = (msg as { id?: string }).id || `assistant-${randomUUID()}`;
      answerSdkMessageId = sdkMessageId;
      const batchParts = collectAnswerBatchParts(msg.content);
      answerBatchSize = batchParts.length;
      answerBatchGate.begin(batchParts);
      currentAssistantGeneration++;
      pendingSpawnFanOutQualifications.prepare(
        msg.stopReason,
        Array.isArray(msg.content) ? msg.content : [],
        activeSpawnTools,
      );
      // CRITICAL: do NOT read `getLeafId()` here.
      //
      // The Pi SDK fires `message_end` synchronously BEFORE calling
      // `appendMessage(event.message)` (see `agent-session.js:_processAgentEvent`).
      // At this moment the assistant entry does not yet exist in the
      // SessionManager — `leafId` still points at the *previous* leaf, which for
      // a plain text turn is the user message that triggered the response.
      // Recording that wrong anchor and using it for `branch()` makes the next
      // turn a sibling of the assistant message, dropping the assistant reply
      // from the LLM's view of history (craft-agents-oss#782).
      //
      // Instead, attach a correlation id to the forwarded event so the main
      // process can correlate this turn, then queue a microtask to read the
      // correct leaf AFTER `appendMessage` has run. The microtask drains before
      // any subsequent SDK event is dispatched, so the follow-up
      // `pi_turn_anchor` event is delivered to the main process in the right
      // order (after this `message_end`, before the next event).
      forwardedEvent = {
        ...(event as Record<string, unknown>),
        sdkMessageId,
      } as unknown as OutboundAgentEvent;

      const sessionManagerSnapshot = piSession.sessionManager;
      queueMicrotask(() => {
        // Defensive: session may have been disposed between the message_end
        // emit and the microtask drain.
        if (!piSession || piSession.sessionManager !== sessionManagerSnapshot) {
          return;
        }
        const sdkTurnAnchor = sessionManagerSnapshot.getLeafId();
        if (!sdkTurnAnchor) return;
        const entry = sessionManagerSnapshot.getEntry(sdkTurnAnchor);
        if (entry?.type !== 'message' || entry.message !== event.message) return;
        send({
          type: 'event',
          event: {
            type: 'pi_turn_anchor',
            sdkMessageId,
            sdkTurnAnchor,
          } as unknown as OutboundAgentEvent,
        });
      });

    }
  }

  if (event.type === 'turn_end' || event.type === 'agent_end') {
    pendingSpawnFanOutQualifications.clear();
  }

  // Detect session MCP tool completions + enrich tool starts with canonical metadata
  if (event.type === 'tool_execution_start') {
    promptToolsStarted = true;
    const toolName = event.toolName;
    if (toolName.startsWith('session__') || toolName.startsWith('mcp__session__')) {
      const mcpToolName = toolName.replace(/^(mcp__session__|session__)/, '');
      pendingSessionToolCalls.set(event.toolCallId, {
        toolName: mcpToolName,
        arguments: (event.args ?? {}) as Record<string, unknown>,
      });
    }

    const toolMetadata = extractToolExecutionMetadata((event.args ?? {}) as Record<string, unknown>);
    if (toolMetadata) {
      forwardedEvent = {
        ...event,
        toolMetadata,
      };
    }
  }

  if (event.type === 'tool_execution_end') {
    const prepared = sourceGuideEventGate.consumeSuppressed(event.toolCallId);
    if (prepared) {
      const correlation = {
        toolCallId: event.toolCallId,
        sourceSlug: prepared.sourceSlug,
        guidePath: prepared.guidePath,
        guideVersion: prepared.guideVersion,
        ...(prepared.assistantGeneration !== undefined
          ? { assistantGeneration: prepared.assistantGeneration }
          : {}),
      };
      const failure = getSourceGuidePreparationFailure(event.isError, event.result);
      send(failure
        ? { type: 'source_guide_failed', ...correlation, reason: failure }
        : { type: 'source_guide_prepared', ...correlation });
      return;
    }

    const pending = pendingSessionToolCalls.get(event.toolCallId);
    const normalized = normalizeProxyToolExecutionEnd(event, pending);
    forwardedEvent = normalized.forwardedEvent;
    if (normalized.sessionToolCompleted) {
      pendingSessionToolCalls.delete(event.toolCallId);
      send(normalized.sessionToolCompleted);
    }
  }

  if (event.type === 'tool_execution_start' && getSourceSlugForTool(event.toolName)) {
    sourceGuideEventGate.bufferStart(event.toolCallId, forwardedEvent);
    return;
  }

  if (event.type === 'compaction_start') {
    debugLog('[compaction] started');
  } else if (event.type === 'compaction_end') {
    debugLog(event.result
      ? `[compaction] succeeded: before=${event.result.tokensBefore}, after=${event.result.estimatedTokensAfter ?? 'unknown'}`
      : `[compaction] ${event.aborted ? 'cancelled' : 'failed'}: ${event.errorMessage ?? 'no result'}`);
  }

  if (event.type === 'message_end' || event.type === 'compaction_end') {
    const contextBreakdown = snapshotContextBreakdown(piSession);
    if (contextBreakdown) {
      forwardedEvent = { ...forwardedEvent, contextBreakdown };
    } else if (event.type === 'compaction_end') {
      // Compaction rewrote history. Clear a stale pre-compact split if we
      // cannot estimate the new one yet.
      forwardedEvent = {
        ...forwardedEvent,
        contextBreakdown: { systemPrompt: 0, tools: 0, messages: 0 },
      };
    }
  }

  // Forward all events to main process
  send({ type: 'event', event: forwardedEvent });
}

// ============================================================
// Command Handlers
// ============================================================

/** Wire auth with the provider id the Pi SDK knows. Stored configs stay unchanged. */
function toPiAuth<T extends { provider: string }>(piAuth: T, customEndpointApi?: string): T {
  return { ...piAuth, provider: piRuntimeProviderId(piAuth.provider, customEndpointApi) };
}

/**
 * Azure's tenant endpoint reaches the SDK through AZURE_OPENAI_BASE_URL.
 * Re-applied when the runtime config or credential changes so an edited
 * endpoint takes effect without restarting the subprocess.
 */
function syncProviderEndpointEnv(config: { piAuth?: { provider: string }; baseUrl?: string }): void {
  const previous = process.env.AZURE_OPENAI_BASE_URL;
  applyProviderEndpointEnv(config.piAuth?.provider, config.baseUrl);
  const next = process.env.AZURE_OPENAI_BASE_URL;
  if (next && next !== previous) debugLog(`Set AZURE_OPENAI_BASE_URL=${next}`);
  else if (!next && previous) debugLog('Cleared AZURE_OPENAI_BASE_URL');
}

async function handleInit(msg: Extract<InboundMessage, { type: 'init' }>): Promise<void> {
  modelRequestSlots.close();
  setModelRequestGate(msg.modelRequestSlots ? modelRequestSlots.acquire : undefined);
  runtimeConfigGeneration += 1;
  pendingSpawnFanOutQualifications.clear();
  activeSpawnTools = [];
  // Clean up any existing session from a previous init
  if (piSession) {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    piSession.dispose();
    piSession = null;
    debugLog('Cleaned up existing session for re-init');
  }
  moduleCredentialStore = null;
  moduleRuntimePromise = null;
  piModelRegistry = null;
  piSettingsManager = null;
  customEndpointModelIds = new Set();
  customModelOverrides.clear();

  // Stored provider ids (azure-openai-responses) become Pi SDK ids (azure) once,
  // so credentials, model lookup, and the endpoint env all see the same id.
  // The connection record itself is not rewritten.
  initConfig = msg.piAuth ? { ...msg, piAuth: toPiAuth(msg.piAuth, msg.customEndpoint?.api) } : msg;
  applyContextMeterConnection();
  syncProviderEndpointEnv(initConfig);

  // Start callback server for call_llm (idempotent — skips if already running)
  await startCallbackServer();

  send({
    type: 'ready',
    sessionId: null,
    callbackPort,
  });
}

/**
 * Wait for any in-flight compaction to finish before sending a prompt or
 * starting another compaction. Prevents a race in the Pi SDK where concurrent
 * _runAutoCompaction calls crash on a shared AbortController
 * (see craft-agents-oss#464). Default timeout matches the RPC compact timeout
 * in PiAgent.requestCompact (300 s), since GPT compactions can legitimately
 * take 60–120 s.
 */

const pendingOperationControllers = new Set<AbortController>();

function publishThinkingProbe(modelId: string, provider: string | undefined, levels: ThinkingLevel[], level: ThinkingLevel): void {
  send({
    type: 'thinking_probe',
    modelId,
    provider,
    mode: 'levels',
    levels,
    level,
  });
}

/**
 * One retry when the provider names the efforts it accepts. The corrected
 * stop is cached by the parent process and the slider drops the rejected one.
 */
async function retryPromptForUnsupportedEffort(
  session: AgentSession,
  errorMsg: string,
  message: string,
  images: Array<{ type: 'image'; data: string; mimeType: string }> | undefined,
): Promise<boolean> {
  if (thinkingEffortRetried) return false;
  const parsed = parseUnsupportedThinkingEffort(errorMsg);
  if (!parsed) return false;
  const model = session.model as { id?: string; provider?: string } | undefined;
  const modelId = model?.id || initConfig?.model;
  if (!modelId) return false;
  const provider = model?.provider;
  const current = (initConfig?.thinkingLevel || 'medium') as ThinkingLevel;
  const known = modelThinkingCapability({ id: modelId, provider, reasoning: true });
  const allowed = parsed.allowed?.length
    ? parsed.allowed
    : (parsed.rejected && known.mode === 'levels'
      ? known.levels.filter(level => level !== parsed.rejected)
      : []);
  if (allowed.length === 0) return false;
  const next = constrainThinkingLevel(current, allowed);
  const piLevel = THINKING_TO_PI[next];
  if (!piLevel) return false;
  thinkingEffortRetried = true;
  session.setThinkingLevel(piLevel);
  if (initConfig) initConfig.thinkingLevel = next;
  publishThinkingProbe(modelId, provider, allowed, next);
  await session.prompt(message, { images, streamingBehavior: 'followUp' });
  return true;
}

function activeModelImageResolution(model: { id?: string; name?: string; input?: readonly string[] } | undefined) {
  const modelId = model?.id || initConfig?.model || '';
  return resolveModelImageSupportFromCatalog({
    modelId,
    modelName: model?.name,
    models: initConfig?.customModels,
    endpointSupportsImages: initConfig?.customEndpoint?.supportsImages,
    catalogSupportsImages: Array.isArray(model?.input) ? model.input.includes('image') : undefined,
    allowCatalogLookup: !initConfig?.customEndpoint,
  });
}

function alignActiveModelImageInput(session: AgentSession): ReturnType<typeof activeModelImageResolution> {
  const model = session.model as { id?: string; name?: string; input?: string[] };
  const resolution = activeModelImageResolution(model);
  const aligned = alignModelImageInput(model, resolution.supportsImages);
  if (aligned.input && aligned.input !== model.input) model.input = [...aligned.input];
  return resolution;
}

function rememberRejectedImageInput(modelId: string): void {
  if (!initConfig || !modelId) return;
  const models = [...(initConfig.customModels ?? [])];
  const index = models.findIndex(model => {
    const id = typeof model === 'string' ? model : model.id;
    return connectionModelIdsMatch(id, modelId);
  });
  const learned = { id: modelId, imageSupport: 'auto' as const, learnedSupportsImages: false as const };
  if (index === -1) models.push(learned);
  else {
    const current = models[index]!;
    models[index] = typeof current === 'string'
      ? { id: current, imageSupport: 'auto', learnedSupportsImages: false }
      : { ...current, imageSupport: 'auto', learnedSupportsImages: false, supportsImages: undefined };
  }
  initConfig = { ...initConfig, customModels: models };
}

async function handlePrompt(msg: Extract<InboundMessage, { type: 'prompt' }>): Promise<void> {
  thinkingEffortRetried = false;
  promptToolsStarted = false;
  const promptController = new AbortController();
  pendingOperationControllers.add(promptController);
  currentUserMessage = msg.message;
  answerRunId = msg.answerRunId;
  answerRecovery = !!msg.answerRecovery;
  answerAccepted = false;
  answerSdkMessageId = undefined;
  answerSubmissionSdkMessageId = undefined;
  answerBatchSize = 0;
  answerBatchGate.reset();
  const promptImages = msg.images && msg.images.length > 0 ? msg.images : undefined;
  let imageResolution = activeModelImageResolution(undefined);
  let promptImagePlan = planPromptImagesForModel({
    images: promptImages,
    resolution: imageResolution,
    message: msg.message,
  });

  try {
    await modelConfigurationQueue.ready();
    // If proxy tools changed since last session creation, dispose and recreate.
    // This avoids calling _buildRuntime() for dynamic tool updates — instead
    // we create a fresh session via continueRecent() with all tools known upfront.
    if (toolsChanged && piSession) {
      debugLog('Recreating session due to tool changes');
      unscopedToolNames = undefined; // The rebuilt session has the newly registered tool set.
      if (unsubscribeEvents) {
        unsubscribeEvents();
        unsubscribeEvents = null;
      }
      piSession.dispose();
      piSession = null;
    }

    const session = await ensureSession();
    currentAnswerCoordinationOnly = msg.answerCoordinationOnly;
    const baseToolNames = computeActiveToolNames(
      registeredToolNames.length > 0 ? registeredToolNames : session.getActiveToolNames(),
    );
    unscopedToolNames = baseToolNames;
    session.setActiveToolsByName(answerTurnToolNames(baseToolNames, {
      runId: answerRunId, recovery: answerRecovery, coordinationOnly: msg.answerCoordinationOnly,
    }));
    // Force the Craft-built system prompt onto the Pi session. Direct assignment
    // to `state.systemPrompt` is wiped on every `session.prompt()` call by the Pi
    // SDK (see system-prompt-override.ts).
    if (msg.systemPrompt) {
      applySystemPromptOverride(session, msg.systemPrompt);
    }

    // Wire up event handler
    if (unsubscribeEvents) {
      unsubscribeEvents();
    }
    unsubscribeEvents = session.subscribe(handleSessionEvent);

    // Wait for any in-flight auto-compaction to avoid race (craft-agents-oss#464)
    await waitForCompaction(session, 300_000, 200, false, promptController.signal);
    // A settings reload can drop in-memory overrides without changing the
    // session object. Restore the trigger before the SDK's pre-prompt check.
    applyCompactionPolicy(session.model, session.autoCompactionEnabled);

    imageResolution = alignActiveModelImageInput(session);
    promptImagePlan = planPromptImagesForModel({
      images: promptImages,
      resolution: imageResolution,
      message: msg.message,
    });
    if (promptImagePlan.skipped) {
      const modelId = (session.model as { id?: string } | undefined)?.id || initConfig?.model || '';
      send({ type: 'image_input_skipped', modelId, imageCount: promptImagePlan.skippedCount });
    }
    if (promptImages) {
      debugLog(`image-input ${JSON.stringify({
        requestId: msg.id,
        payloadImageCount: promptImagePlan.images?.length ?? 0,
        skippedImageCount: promptImagePlan.skippedCount,
        learnable: imageResolution.learnable,
        source: imageResolution.source,
        images: describePromptImages(promptImagePlan.images ?? promptImages),
      })}`);
    }

    // Fire prompt — use followUp when session is already streaming so the
    // message is queued instead of throwing "Agent is already processing".
    const previewRunId = msg.answerRunId;
    const sourceMetadata = userSourceMetadata(promptImagePlan.message, msg.userTextOffset);
    if (sourceMetadata) session.sessionManager.appendCustomEntry('selection-user-source-v1', sourceMetadata);
    await answerPreviewContext.run(({ toolCallId, text }) => {
      if (!previewRunId || previewRunId !== answerRunId || answerAccepted) return;
      send({ type: 'event', event: { type: 'answer_preview', answerRunId: previewRunId, toolCallId, text } });
    }, () => session!.prompt(promptImagePlan.message, {
      images: promptImagePlan.images,
      streamingBehavior: 'followUp',
    }));
  } catch (error) {
    let reported = error;
    const errorMsg = error instanceof Error ? error.message : String(error);
    if (piSession && !thinkingEffortRetried) {
      try {
        const retried = await retryPromptForUnsupportedEffort(piSession, errorMsg, promptImagePlan.message, promptImagePlan.images);
        if (retried) return;
      } catch (retryError) {
        reported = retryError;
      }
    }
    const reportedBeforeImageRetry = reported instanceof Error ? reported.message : String(reported);
    const imageRetry = piSession
      ? planUnsupportedImageRetry({
        error: reportedBeforeImageRetry,
        message: promptImagePlan.message,
        imageCount: promptImagePlan.images?.length ?? 0,
        toolsStarted: promptToolsStarted,
        alreadyRetried: false,
        learnable: imageResolution.learnable,
      })
      : null;
    if (piSession && imageRetry) {
      try {
        const model = piSession.model as { id?: string; input?: string[] };
        const modelId = model.id || initConfig?.model || '';
        if (model.input) {
          const textOnly = alignModelImageInput(model, false);
          model.input = [...(textOnly.input ?? ['text'])];
        }
        rememberRejectedImageInput(modelId);
        send({ type: 'image_input_skipped', modelId, imageCount: promptImages?.length ?? 0 });
        await piSession.prompt(imageRetry.message, { streamingBehavior: 'followUp' });
        return;
      } catch (retryError) {
        reported = retryError;
      }
    }
    const reportedMsg = reported instanceof Error ? reported.message : String(reported);

    // No wrapper-side overflow recovery here. The Pi SDK's _checkCompaction
    // already runs `_runAutoCompaction("overflow", true)` on overflow and
    // calls agent.continue() to retry once. Running our own session.compact()
    // in parallel raced against the SDK and is the documented cause of the
    // AbortController crash in `_runAutoCompaction` (see
    // plans/fix-pi-gpt-compaction.md). PiEventAdapter holds the Craft event
    // queue open across the SDK's recovery flow so the recovered turn
    // reaches the UI.

    debugLog(`Prompt failed: ${reportedMsg}`);
    send({ type: 'error', message: reportedMsg, code: 'prompt_error' });
    // Send synthetic agent_end so the main process event queue unblocks.
    // willRetry: false — this is the terminal error path, no retry follows.
    send({ type: 'event', event: { type: 'agent_end', messages: [], willRetry: false } });
  } finally {
    pendingOperationControllers.delete(promptController);
  }
}

function handleRegisterTools(msg: Extract<InboundMessage, { type: 'register_tools' }>): void {
  // The main process sends the whole set: a tool it leaves out (a source turned off) is dropped
  const { tools, changed } = replaceProxyTools(proxyToolDefs, msg.tools);
  proxyToolDefs = tools;
  debugLog(`Registered ${msg.tools.length} proxy tools${changed ? '' : ' (unchanged)'}: ${msg.tools.map(t => t.name).join(', ')}`);

  // If session exists, mark for recreation on next prompt.
  // Don't dispose mid-generation — the flag is checked in handlePrompt().
  if (piSession && changed) {
    toolsChanged = true;
    debugLog('Proxy tools changed — session will be recreated on next prompt');
  }
}

function handleSetActiveSkillGroups(msg: Extract<InboundMessage, { type: 'set_active_skill_groups' }>): void {
  activeSkillGroups = new Set(Array.isArray(msg.groups) ? msg.groups.filter((g): g is string => typeof g === 'string' && g.length > 0) : []);
  debugLog(`Active skill groups updated: [${Array.from(activeSkillGroups).join(', ')}]`);
  applyActiveSkillGroupsToSession();
}

function handleToolExecuteResponse(msg: Extract<InboundMessage, { type: 'tool_execute_response' }>): void {
  const pending = pendingToolExecutions.get(msg.requestId);
  if (pending) {
    pendingToolExecutions.delete(msg.requestId);
    pending.resolve(msg.result);
  } else {
    debugLog(`No pending tool execution for requestId: ${msg.requestId}`);
  }
}

function handlePreToolUseResponse(msg: Extract<InboundMessage, { type: 'pre_tool_use_response' }>): void {
  const pending = pendingPreToolUse.get(msg.requestId);
  if (pending) {
    pendingPreToolUse.delete(msg.requestId);
    pending.resolve({
      action: msg.action,
      input: msg.input,
      reason: msg.reason,
      sourceGuide: msg.sourceGuide,
    });
  } else {
    debugLog(`No pending pre_tool_use for requestId: ${msg.requestId}`);
  }
}

async function handleAbort(strict = false): Promise<void> {
  for (const controller of pendingOperationControllers) controller.abort();
  // SDK abort waits for tools. Release bridge waits first to break the cycle
  // where the pending tool is itself waiting for the abort handler to finish.
  for (const pending of pendingPreToolUse.values()) {
    pending.resolve({ action: 'block', reason: 'Aborted' });
  }
  pendingPreToolUse.clear();
  for (const pending of pendingToolExecutions.values()) {
    pending.resolve({ isError: true, content: [{ type: 'text', text: 'Tool wait interrupted. The operation outcome may be unknown; do not automatically retry.' }] });
  }
  pendingToolExecutions.clear();
  sourceGuideEventGate.clear();
  pendingSpawnFanOutQualifications.clear();
  if (piSession) {
    try { await piSession.abort(); }
    catch (error) {
      debugLog(`Abort failed: ${error instanceof Error ? error.message : String(error)}`);
      if (strict) throw error;
    }
  }
}

async function handleMiniCompletion(msg: Extract<InboundMessage, { type: 'mini_completion' }>): Promise<void> {
  // Call queryLlm directly (not runMiniCompletion) so auth errors propagate
  // as 'error' messages instead of being swallowed and returned as null.
  // runMiniCompletion is kept for the summarize callback where null is acceptable.
  try {
    const result = await queryLlm({
      prompt: msg.prompt,
      model: initConfig?.miniModel ?? getDefaultSummarizationModel(),
    });
    send({ type: 'mini_completion_result', id: msg.id, text: result.text || null });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleMiniCompletion] Error: ${errorMsg}`);
    send({ type: 'error', message: errorMsg, code: 'mini_completion_error' });
  }
}

// INVARIANT: the full LLMQueryRequest shape must pass through this RPC unchanged.
// Adding a field to LLMQueryRequest? Nothing to do here — we pass `msg.request`
// to queryLlm() verbatim. But verify queryLlm() actually honors the new field;
// request-propagation + request-honoring are independent (see #596).
const activeLlmQueries = new Map<string, AbortController>();

async function handleLlmQuery(msg: Extract<InboundMessage, { type: 'llm_query' }>): Promise<void> {
  const controller = new AbortController();
  activeLlmQueries.set(msg.id, controller);
  try {
    const result = await queryLlm(msg.request, controller.signal);
    send({ type: 'llm_query_result', id: msg.id, result });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleLlmQuery] Error: ${errorMsg}`);
    // Dual-emit: the generic `error` channel drives main-process OAuth
    // auth-refresh detection (centralized in PiAgent), while the targeted
    // `llm_query_result` rejects the pending promise for this specific call.
    if (msg.request.purpose !== 'progress-evaluation') send({ type: 'error', message: errorMsg, code: 'llm_query_error' });
    send({ type: 'llm_query_result', id: msg.id, result: null, errorMessage: errorMsg, errorCode: 'llm_query_error' });
  } finally {
    activeLlmQueries.delete(msg.id);
  }
}

async function handleEnsureSessionReady(msg: Extract<InboundMessage, { type: 'ensure_session_ready' }>): Promise<void> {
  const session = await ensureSession();
  send({
    type: 'ensure_session_ready_result',
    id: msg.id,
    sessionId: session.sessionId || null,
  });
}

async function handleCompact(msg: Extract<InboundMessage, { type: 'compact' }>): Promise<void> {
  const controller = new AbortController();
  pendingOperationControllers.add(controller);
  try {
    const session = await ensureSession();
    // Serialize manual /compact behind any in-flight auto-compaction. Public
    // session.compact() calls agent.abort() and uses its own controller; if
    // it runs while _runAutoCompaction is suspended, agent state churns and
    // the SDK's race surface widens. Wait for the auto-compaction to drain
    // before starting a manual one. Reserve the request before the SDK awaits
    // abort(), and fail on timeout rather than overlap another compaction.
    const result = await runManualCompaction(session, msg.customInstructions,
      () => applyCompactionPolicy(session.model, session.autoCompactionEnabled), controller.signal);
    send({
      type: 'compact_result',
      id: msg.id,
      success: true,
      result: {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
      },
    });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[compact] Failed: ${errorMsg}`);
    send({
      type: 'compact_result',
      id: msg.id,
      success: false,
      errorMessage: errorMsg,
    });
  } finally {
    pendingOperationControllers.delete(controller);
  }
}

async function handleSetAutoCompaction(msg: Extract<InboundMessage, { type: 'set_auto_compaction' }>): Promise<void> {
  try {
    const session = await ensureSession();
    session.setAutoCompactionEnabled(msg.enabled);
    applyCompactionPolicy(session.model, msg.enabled);
    send({
      type: 'set_auto_compaction_result',
      id: msg.id,
      success: true,
      enabled: session.autoCompactionEnabled,
    });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_auto_compaction] Failed: ${errorMsg}`);
    send({
      type: 'set_auto_compaction_result',
      id: msg.id,
      success: false,
      enabled: msg.enabled,
      errorMessage: errorMsg,
    });
  }
}

async function handleUpdateRuntimeConfig(msg: RuntimeConfigUpdateMessage): Promise<void> {
  try {
    if (!initConfig) {
      throw new Error('Runtime config update received before init');
    }

    runtimeConfigGeneration += 1;
    if (!piModelRegistry) moduleRuntimePromise = null;
    initConfig = {
      ...initConfig,
      model: msg.model,
      providerType: msg.providerType ?? initConfig.providerType,
      authType: msg.authType ?? initConfig.authType,
      baseUrl: msg.baseUrl,
      customEndpoint: msg.customEndpoint,
      customModels: msg.customModels,
      imagePixelBudget: msg.imagePixelBudget,
      imageMaxBytes: msg.imageMaxBytes,
      imageMaxDimension: msg.imageMaxDimension,
      imageTokenFamily: msg.imageTokenFamily,
      vlHighResolutionImages: msg.vlHighResolutionImages,
      imageMaxPixels: msg.imageMaxPixels,
    };
    if (initConfig.piAuth?.provider !== 'google') {
      extraGoogleModelIds.clear();
    }
    applyContextMeterConnection();
    syncProviderEndpointEnv(initConfig);

    if (piModelRegistry) {
      customEndpointModelIds = new Set();
      customModelOverrides.clear();
      if (initConfig.baseUrl?.trim() && initConfig.customEndpoint) {
        const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
          ? initConfig.customModels
          : [initConfig.model || 'default']
        ).map(normalizeCustomEndpointModelEntry);
        registerCustomEndpointModels(piModelRegistry, initConfig.customEndpoint.api, initConfig.baseUrl.trim(), modelEntries);
      } else {
        // Runtime updates can move away from a custom endpoint. Leaving the old
        // synthetic provider registered lets later model resolution route back
        // to stale URL/capability data.
        piModelRegistry.unregisterProvider('custom-endpoint');
      }
    }

    if (piSession && piModelRegistry) {
      let piModel = resolveSessionPiModel(piModelRegistry, msg.model);
      if (!piModel && initConfig.baseUrl?.trim() && initConfig.customEndpoint) {
        const entry = findCustomEndpointModelEntry(msg.model, initConfig.customModels);
        registerCustomEndpointModels(piModelRegistry, initConfig.customEndpoint.api, initConfig.baseUrl.trim(), [entry]);
        piModel = piModelRegistry.find('custom-endpoint', entry.id) ?? undefined;
        debugLog(`[runtime_config] Dynamically registered custom endpoint model: ${entry.id}`);
      } else if (!piModel && initConfig.piAuth?.provider === 'google' && !shouldPreferCustomEndpoint()) {
        extraGoogleModelIds.add(msg.model);
        piModel = resolveSessionPiModel(piModelRegistry, msg.model);
        if (piModel) debugLog(`[runtime_config] Dynamically resolved live Google model: ${piModel.id}`);
      }

      if (!piModel) {
        throw new Error(`Could not resolve model after runtime update: ${msg.model}`);
      }

      const compactionEnabled = piSession.autoCompactionEnabled;
      await piSession.setModel(piModel);
      if (initConfig) await handleSetThinkingLevel({ type: 'set_thinking_level', level: initConfig.thinkingLevel });
      applyCompactionPolicy(piModel, compactionEnabled);
      setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
      debugLog(`[runtime_config] Updated runtime config and active model: ${piModel.provider}/${piModel.id}`);
    } else {
      debugLog('[runtime_config] Stored update; no active session/model registry yet');
    }

    send({ type: 'update_runtime_config_result', id: msg.id, success: true, updated: true });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[runtime_config] Failed: ${errorMsg}`);
    send({ type: 'update_runtime_config_result', id: msg.id, success: false, updated: false, errorMessage: errorMsg });
  }
}

async function handleSetModel(msg: Extract<InboundMessage, { type: 'set_model' }>): Promise<void> {
  debugLog(`[set_model] Received: ${msg.model}`);
  if (!piSession || !piModelRegistry) {
    if (initConfig) initConfig.model = msg.model;
    debugLog(`[set_model] Stored model for the next session`);
    return;
  }
  let piModel = resolveSessionPiModel(piModelRegistry, msg.model);

  // For custom endpoints, dynamically register unknown models so mid-session switching works.
  // Uses registerCustomEndpointModels which accumulates into the existing model set
  // (registerProvider replaces, so we track all IDs and re-register the full set).
  if (!piModel && initConfig?.baseUrl?.trim() && initConfig?.customEndpoint) {
    const entry = findCustomEndpointModelEntry(msg.model, initConfig.customModels);
    registerCustomEndpointModels(piModelRegistry, initConfig.customEndpoint.api, initConfig.baseUrl!.trim(), [entry]);
    piModel = piModelRegistry.find('custom-endpoint', entry.id) ?? undefined;
    debugLog(`[set_model] Dynamically registered custom endpoint model: ${entry.id}`);
  } else if (!piModel && initConfig?.piAuth?.provider === 'google' && !shouldPreferCustomEndpoint()) {
    extraGoogleModelIds.add(msg.model);
    piModel = resolveSessionPiModel(piModelRegistry, msg.model);
    if (piModel) debugLog(`[set_model] Dynamically resolved live Google model: ${piModel.id}`);
  }

  if (!piModel) {
    debugLog(`[set_model] Could not resolve model: ${msg.model}`);
    setInterceptorApiHints(undefined);
    return;
  }
  try {
    const compactionEnabled = piSession.autoCompactionEnabled;
    await piSession.setModel(piModel);
    applyCompactionPolicy(piModel, compactionEnabled);
    setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
    if (initConfig) initConfig.model = msg.model;
    if (initConfig) await handleSetThinkingLevel({ type: 'set_thinking_level', level: initConfig.thinkingLevel });
    debugLog(`[set_model] Model changed to: ${msg.model} (resolved: ${piModel.provider}/${piModel.id})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_model] Failed to set model: ${errorMsg}`);
  }
}

async function handleSetThinkingLevel(msg: Extract<InboundMessage, { type: 'set_thinking_level' }>): Promise<void> {
  debugLog(`[set_thinking_level] Received: ${msg.level}`);
  const requested = normalizeThinkingLevel(msg.level);
  if (!requested) return;
  if (initConfig) initConfig.thinkingLevel = requested;

  if (!piSession) {
    debugLog('[set_thinking_level] Stored effort for the next session');
    return;
  }

  const effective = resolveSessionThinkingLevel(piSession.model as ThinkingModelRef | undefined, requested);
  const piLevel = THINKING_TO_PI[effective];
  if (!piLevel) {
    debugLog(`[set_thinking_level] No Pi mapping for level: ${msg.level}`);
    return;
  }

  try {
    const compactionEnabled = piSession.autoCompactionEnabled;
    piSession.setThinkingLevel(piLevel);
    applyCompactionPolicy(piSession.model, compactionEnabled);
    debugLog(`[set_thinking_level] Thinking level changed to: ${msg.level} (mapped: ${piLevel})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_thinking_level] Failed to set thinking level: ${errorMsg}`);
  }
}

function handleShutdown(): void {
  debugLog('Shutdown requested');
  pendingSpawnFanOutQualifications.clear();
  activeSpawnTools = [];

  // Unsubscribe events
  if (unsubscribeEvents) {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }

  // Dispose session
  if (piSession) {
    piSession.dispose();
    piSession = null;
  }

  confinedShellCleanup?.(); confinedShellCleanup = undefined;
  // Stop callback server
  stopCallbackServer();

  // Reject pending promises
  for (const [, pending] of pendingPreToolUse) {
    pending.resolve({ action: 'block', reason: 'Server shutting down' });
  }
  pendingPreToolUse.clear();

  for (const [, pending] of pendingToolExecutions) {
    pending.resolve({ content: 'Server shutting down', isError: true });
  }
  pendingToolExecutions.clear();

  process.exit(0);
}

// ============================================================
// Main JSONL Reader Loop
// ============================================================

async function processMessage(msg: InboundMessage): Promise<void> {
  switch (msg.type) {
    case 'init':
      await handleInit(msg);
      break;

    case 'prompt':
      await handlePrompt(msg);
      break;

    case 'register_tools':
      handleRegisterTools(msg);
      break;

    case 'set_active_skill_groups':
      handleSetActiveSkillGroups(msg);
      break;

    case 'tool_execute_response':
      handleToolExecuteResponse(msg);
      break;

    case 'model_request_granted':
      modelRequestSlots.granted(msg.requestId, msg.error);
      break;

    case 'pre_tool_use_response':
      handlePreToolUseResponse(msg);
      break;

    case 'abort':
      await handleAbort();
      break;

    case 'mini_completion':
      await handleMiniCompletion(msg);
      break;

    case 'progress_interrupt':
      try {
        await handleAbort(true);
        send({ type: 'progress_interrupt_result', id: msg.id });
      } catch (error) {
        send({ type: 'progress_interrupt_result', id: msg.id, error: error instanceof Error ? error.message : String(error) });
      }
      break;

    case 'cancel_llm_query':
      activeLlmQueries.get(msg.id)?.abort();
      break;

    case 'llm_query':
      await handleLlmQuery(msg);
      break;

    case 'ensure_session_ready':
      await modelConfigurationQueue.ready();
      await handleEnsureSessionReady(msg);
      break;

    case 'set_model':
      await modelConfigurationQueue.enqueue(() => handleSetModel(msg));
      break;

    case 'set_fast_mode':
      if (initConfig) initConfig.fastMode = msg.enabled === true;
      break;
    case 'set_thinking_level':
      await modelConfigurationQueue.enqueue(() => handleSetThinkingLevel(msg));
      break;

    case 'compact':
      await handleCompact(msg);
      break;

    case 'set_auto_compaction':
      await handleSetAutoCompaction(msg);
      break;

    case 'update_runtime_config':
      await modelConfigurationQueue.enqueue(() => handleUpdateRuntimeConfig(msg));
      break;

    case 'anysearch_api_key_result': {
      const resolve = pendingAnySearchApiKeys.get(msg.id);
      pendingAnySearchApiKeys.delete(msg.id);
      resolve?.(typeof msg.apiKey === 'string' ? msg.apiKey : '');
      break;
    }

    case 'search_settings_result': {
      const resolve = pendingSearchSettings.get(msg.id);
      pendingSearchSettings.delete(msg.id);
      resolve?.(msg);
      break;
    }

    case 'steer':
      if (piSession) {
        debugLog(`Steering with: "${msg.message.slice(0, 100)}"`);
        await piSession.steer(msg.message);
      } else {
        debugLog('Steer ignored — no active session');
      }
      break;

    case 'token_update':
      if (!initConfig) {
        debugLog('token_update received before init; ignoring');
        break;
      }
      initConfig.piAuth = toPiAuth(msg.piAuth, initConfig.customEndpoint?.api);
      syncProviderEndpointEnv(initConfig);
      if (moduleCredentialStore) {
        const { provider, credential } = initConfig.piAuth;
        await syncCredentialForPiSdk(moduleCredentialStore, provider, credential);
        debugLog(`Updated ${credential.type} credential for provider: ${provider}`);
      } else {
        // createAuthenticatedRuntime reads initConfig, so retaining the update is
        // sufficient when the first runtime has not been created yet.
        debugLog('Stored token_update for pending runtime initialization');
      }
      break;

    case 'shutdown':
      handleShutdown();
      break;

    default:
      debugLog(`Unknown message type: ${(msg as any).type}`);
  }
}

function main(): void {
  debugLog('Pi agent server starting');

  const rl = createInterface({ input: process.stdin });

  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as InboundMessage;
      processMessage(msg).catch((error) => {
        const errorMsg = error instanceof Error ? error.message : String(error);
        debugLog(`Error processing message: ${errorMsg}`);
        send({ type: 'error', message: errorMsg });
      });
    } catch (parseError) {
      debugLog(`Failed to parse JSONL: ${parseError}`);
    }
  });

  rl.on('close', () => {
    debugLog('stdin closed, shutting down');
    handleShutdown();
  });

  // Handle unexpected errors — process state is unreliable after these,
  // so we attempt to report and then exit immediately.
  // send() is wrapped in try/catch because stdout itself may be broken
  // (e.g. EFAULT from a closed pipe), and we must not let the error
  // report trigger another uncaughtException (which would loop).
  process.on('uncaughtException', (error) => {
    debugLog(`Uncaught exception: ${error.message}`);
    try {
      send({ type: 'error', message: `Uncaught exception: ${error.message}`, code: 'uncaught' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    debugLog(`Unhandled rejection: ${msg}`);
    try {
      send({ type: 'error', message: `Unhandled rejection: ${msg}`, code: 'unhandled_rejection' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });
}

main();
