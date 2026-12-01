/**
 * Session Self-Management Bindings
 *
 * Attaches 6 session management properties to a SessionToolContext using
 * Object.defineProperty with non-memoized lazy getters. Each access resolves
 * the callback from the session-scoped tool callback registry at call time,
 * so late merges and callback replacements are immediately visible without
 * recreating the context.
 *
 * Used by both the Claude and Pi agent paths to ensure a single binding
 * implementation — the root cause of #511 was that PiAgent's context was
 * missing these bindings entirely.
 *
 * Design rules:
 * - Each getter calls getSessionScopedToolCallbacks() fresh — NO memoization
 * - Returns undefined when the callback is missing — NO no-ops, NO fake data
 * - getSessionInfo is the only field that wraps (for sid ?? sessionId defaulting)
 * - All other fields return the raw registry callback directly (signatures match)
 */

import type { SessionToolContext } from '@craft-agent/session-tools-core';
import { getSessionScopedToolCallbacks } from './session-scoped-tool-callback-registry.ts';

/**
 * Attach session self-management bindings to a SessionToolContext.
 *
 * Defines lazy getters for: setSessionLabels, setSessionStatus,
 * getSessionInfo, listSessions, resolveLabels, resolveStatus.
 *
 * @param context - The SessionToolContext to augment (mutated in place)
 * @param sessionId - The session ID for registry lookup and getSessionInfo defaulting
 */
export function attachSessionSelfManagementBindings(
  context: SessionToolContext,
  sessionId: string,
): void {
  Object.defineProperty(context, 'artifactVersions', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.artifactVersionsFn;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'loadWorkspaceDependencies', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.loadWorkspaceDependenciesFn;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'documentRender', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.documentRenderFn;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'documentConvert', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.documentConvertFn;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'documentRecalculate', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.documentRecalculateFn;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'githubRepository', {
    get: () => getSessionScopedToolCallbacks(sessionId)?.githubRepositoryFn,
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'githubIssue', {
    get: () => getSessionScopedToolCallbacks(sessionId)?.githubIssueFn,
    configurable: true,
    enumerable: true,
  });
  // Direct pass-through bindings — signatures match, no wrapping needed.
  // Each getter resolves fresh from the registry on every access.

  Object.defineProperty(context, 'setSessionLabels', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.setSessionLabelsFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'setSessionStatus', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.setSessionStatusFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'archiveSession', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.archiveSessionFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'projectHistory', { get() { return getSessionScopedToolCallbacks(sessionId)?.projectHistoryFn; }, configurable: true, enumerable: true });

  Object.defineProperty(context, 'listSessions', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.listSessionsFn;
    },
    configurable: true,
    enumerable: true,
  });

  // listBackgroundTasks defaults sid → sessionId (like getSessionInfo)
  Object.defineProperty(context, 'listBackgroundTasks', {
    get() {
      const fn = getSessionScopedToolCallbacks(sessionId)?.listBackgroundTasksFn;
      if (!fn) return undefined;
      return (sid?: string) => fn(sid ?? sessionId);
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'resolveLabels', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.resolveLabelsFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'resolveStatus', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.resolveStatusFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'sendAgentMessage', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.sendAgentMessageFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'activateSourceInSession', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.activateSourceInSessionFn;
    },
    configurable: true,
    enumerable: true,
  });

  // Messaging gateway bindings
  Object.defineProperty(context, 'getMessagingBindings', {
    get() {
      const fn = getSessionScopedToolCallbacks(sessionId)?.getMessagingBindingsFn;
      if (!fn) return undefined;
      return (sid: string) => fn(sid ?? sessionId);
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'unbindMessagingChannel', {
    get() {
      const fn = getSessionScopedToolCallbacks(sessionId)?.unbindMessagingChannelFn;
      if (!fn) return undefined;
      return (sid: string, platform?: string) => fn(sid ?? sessionId, platform);
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'createTask', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.createTaskFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'runTask', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.runTaskFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'getTaskResults', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.getTaskResultsFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'updateTaskList', {
    get() { return getSessionScopedToolCallbacks(sessionId)?.updateTaskListFn; },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(context, 'submitTaskOutput', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitTaskOutputFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'submitTaskVerdict', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitTaskVerdictFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'submitOrchestrationPatch', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitOrchestrationPatchFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'submitOrchestrationDecision', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitOrchestrationDecisionFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'submitTaskNodeVerdict', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitTaskNodeVerdictFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'taskHelp', {
    get() { return getSessionScopedToolCallbacks(sessionId)?.taskHelpFn; },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'submitTaskDefinition', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.submitTaskDefinitionFn;
    },
    configurable: true,
    enumerable: true,
  });

  Object.defineProperty(context, 'controlTaskRun', {
    get() {
      return getSessionScopedToolCallbacks(sessionId)?.controlTaskRunFn;
    },
    configurable: true,
    enumerable: true,
  });

  // getSessionInfo needs wrapping to default sid → sessionId
  Object.defineProperty(context, 'getSessionInfo', {
    get() {
      const fn = getSessionScopedToolCallbacks(sessionId)?.getSessionInfoFn;
      if (!fn) return undefined;
      return (sid?: string) => fn(sid ?? sessionId);
    },
    configurable: true,
    enumerable: true,
  });
}
