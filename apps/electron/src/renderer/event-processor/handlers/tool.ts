/**
 * Tool Event Handlers
 *
 * Handles tool_start and tool_result events.
 * Pure functions that return new state - no side effects.
 */

import type { SessionState, ToolStartEvent, ToolResultEvent, TaskBackgroundedEvent, ShellBackgroundedEvent, TaskProgressEvent, TaskCompletedEvent } from '../types'

const OFFICE_DOCUMENT_TOOL_NAMES = new Set([
  'document_render',
  'document_convert',
  'document_recalculate',
  'load_workspace_dependencies',
])

function isOfficeDocumentToolName(toolName: string | undefined): boolean {
  if (!toolName) return false
  const normalized = toolName
    .replace(/^(?:mcp__session__|session__|mcp__workspace__)/, '')
    .toLowerCase()
  return OFFICE_DOCUMENT_TOOL_NAMES.has(normalized)
}

/**
 * Filter live multimodal tool result content for UI state.
 * Office document tools (`document_render`, etc.) return up to 20 PNG page images
 * for the model's visual self-check only; drop those image blocks from renderer
 * state so the chat UI stays crisp and does not hold megabytes of PNG buffers.
 */
function filterToolResultContentForUi(
  toolName: string | undefined,
  content: ToolResultEvent['content'],
): ToolResultEvent['content'] {
  if (!content || content.length === 0) return undefined
  if (!isOfficeDocumentToolName(toolName)) return content
  const textOnly = content.filter(block => block.type !== 'image')
  return textOnly.length > 0 ? textOnly : undefined
}
import type { Message } from '../../../shared/types'
import { isParentTaskTool } from '@craft-agent/shared/utils/toolNames'
import {
  findToolMessage,
  updateMessageAt,
  appendMessage,
  generateMessageId,
  timestampAfterVisibleUser,
} from '../helpers'

/**
 * Handle tool_start - create or update tool message
 *
 * SDK sends two events per tool: first from stream_event (empty input),
 * second from assistant message (complete input). We handle both.
 */
export function handleToolProgress(state: SessionState, event: Extract<import('../types').AgentEvent, { type: 'tool_progress' }>): SessionState {
  const index = findToolMessage(state.session.messages, event.toolUseId)
  const message = state.session.messages[index]
  if (!state.session.isProcessing || !message || message.toolStatus !== 'executing') return state
  if (message.toolProgress && (message.toolProgress.at > event.progress.at || (message.toolProgress.phase === 'processing_result' && event.progress.phase === 'running'))) return state
  return { ...state, session: updateMessageAt(state.session, index, { toolProgress: { ...message.toolProgress, ...event.progress } }) }
}

export function handleToolStart(
  state: SessionState,
  event: ToolStartEvent
): SessionState {
  const { session, streaming } = state

  // Check if tool message already exists (SDK sends two events)
  const existingIndex = findToolMessage(session.messages, event.toolUseId)

  if (existingIndex !== -1) {
    // Update with complete input (second event has full input)
    const updatedSession = updateMessageAt(session, existingIndex, {
      toolInput: event.toolInput,
      toolIntent: event.toolIntent,
      toolDisplayName: event.toolDisplayName,
      toolDisplayMeta: event.toolDisplayMeta,
      answerProtocol: event.answerProtocol ?? session.messages[existingIndex]?.answerProtocol,
      answerRunId: event.answerRunId ?? session.messages[existingIndex]?.answerRunId,
      answerRoutingVersion: event.answerRoutingVersion ?? session.messages[existingIndex]?.answerRoutingVersion,
      toolPurpose: event.toolPurpose ?? session.messages[existingIndex]?.toolPurpose,
      turnId: event.turnId,
      parentToolUseId: event.parentToolUseId,
    })
    return { session: updatedSession, streaming }
  }

  // Create new tool message
  const toolMessage: Message = {
    id: generateMessageId(),
    role: 'tool',
    content: '',
    timestamp: timestampAfterVisibleUser(session.messages, event.timestamp ?? Date.now()),
    toolUseId: event.toolUseId,
    toolName: event.toolName,
    toolInput: event.toolInput,
    toolStatus: 'executing',
    answerProtocol: event.answerProtocol,
    answerRunId: event.answerRunId,
    answerRoutingVersion: event.answerRoutingVersion,
    toolPurpose: event.toolPurpose,
    turnId: event.turnId,
    parentToolUseId: event.parentToolUseId,
    toolIntent: event.toolIntent,
    toolDisplayName: event.toolDisplayName,
    toolDisplayMeta: event.toolDisplayMeta,
  }

  return {
    session: appendMessage(session, toolMessage),
    streaming,
  }
}

/**
 * Handle tool_result - complete tool execution
 *
 * Updates the tool message with result. If tool not found (out-of-order),
 * creates the tool message with result included.
 */
export function handleToolResult(
  state: SessionState,
  event: ToolResultEvent
): SessionState {
  const { session, streaming } = state

  const toolIndex = findToolMessage(session.messages, event.toolUseId)

  const inferredError = event.isError ?? /^\s*(\[ERROR\]|Error:|error:)/.test(event.result || '')
  const uiToolResultContent = filterToolResultContentForUi(event.toolName, event.content)

  if (toolIndex !== -1) {
    // If the tool is already backgrounded, preserve that status — task_completed will set the final status.
    // tool_result arrives with the agentId but the task is still running in the background.
    const existingMessage = session.messages[toolIndex]
    const isBackgrounded = existingMessage?.toolStatus === 'backgrounded' || existingMessage?.isBackground
    const newToolStatus = isBackgrounded ? 'backgrounded' : (inferredError ? 'error' : 'completed')

    // Update existing tool message
    let updatedSession = updateMessageAt(session, toolIndex, {
      answerRoutingVersion: event.answerRoutingVersion ?? existingMessage?.answerRoutingVersion,
      toolPurpose: event.toolPurpose ?? existingMessage?.toolPurpose,
      answerRunId: event.answerRunId ?? existingMessage?.answerRunId,
      answerProtocol: event.answerProtocol ?? existingMessage?.answerProtocol,
      ...(event.toolInput ? { toolInput: event.toolInput } : {}),
      toolProgress: undefined,
      toolResult: event.result,
      // A tool_result is authoritative for this execution. Explicitly clear
      // live multimodal blocks when a replacement event has none, otherwise a
      // prior preview can remain attached to a newer text-only result.
      toolResultContent: uiToolResultContent,
      toolStatus: newToolStatus,
      isError: inferredError,
      errorCode: undefined,
    })

    // Safety net: when a parent Task completes, auto-complete any still-pending child tools.
    // This handles the case where child tool_result events never arrive.
    const completedTool = updatedSession.messages[toolIndex]
    if (completedTool && (isParentTaskTool(completedTool.toolName || '') || completedTool.toolName === 'TaskOutput')) {
      const hasOrphanedChildren = updatedSession.messages.some(
        m => m.parentToolUseId === event.toolUseId
          && m.toolStatus !== 'completed'
          && m.toolStatus !== 'error'
      )
      if (hasOrphanedChildren) {
        const updatedMessages = updatedSession.messages.map(m => {
          if (
            m.parentToolUseId === event.toolUseId
            && m.toolStatus !== 'completed'
            && m.toolStatus !== 'error'
          ) {
            return { ...m, toolStatus: 'completed' as const, toolResult: m.toolResult || '' }
          }
          return m
        })
        updatedSession = { ...updatedSession, messages: updatedMessages }
      }
    }

    return { session: updatedSession, streaming }
  }

  // No matching tool_start found — create message from result.
  // This is normal for background subagent child tools where tool_result arrives
  // without a prior tool_start. If tool_start arrives later, findToolMessage will
  // locate this message by toolUseId and update it with input/intent/displayMeta.

  const toolMessage: Message = {
    id: generateMessageId(),
    role: 'tool',
    content: '',
    timestamp: timestampAfterVisibleUser(session.messages, event.timestamp ?? Date.now()),
    toolUseId: event.toolUseId,
    toolName: event.toolName,
    toolResult: event.result,
    ...(uiToolResultContent ? { toolResultContent: uiToolResultContent } : {}),
    toolStatus: inferredError ? 'error' : 'completed',
    isError: inferredError,
    errorCode: undefined,
    answerProtocol: event.answerProtocol,
    answerRunId: event.answerRunId,
    answerRoutingVersion: event.answerRoutingVersion,
    toolPurpose: event.toolPurpose,
    turnId: event.turnId,
    parentToolUseId: event.parentToolUseId,
  }

  return {
    session: appendMessage(session, toolMessage),
    streaming,
  }
}

/**
 * Handle task_backgrounded - mark tool as backgrounded with task ID
 *
 * When a Task is executed with run_in_background: true, the SDK returns
 * immediately with an agentId. This event updates the tool message status
 * to 'backgrounded' and stores the taskId for later polling via TaskOutput.
 */
export function handleTaskBackgrounded(
  state: SessionState,
  event: TaskBackgroundedEvent
): SessionState {
  const { session, streaming } = state

  const toolIndex = findToolMessage(session.messages, event.toolUseId)

  if (toolIndex !== -1) {
    // Update tool status to backgrounded and add task ID
    const updatedSession = updateMessageAt(session, toolIndex, {
      toolStatus: 'backgrounded',
      taskId: event.taskId,
      isBackground: true,
    })
    return { session: updatedSession, streaming }
  }

  // Tool not found - shouldn't happen, but return state unchanged
  return state
}

/**
 * Handle shell_backgrounded - mark shell as backgrounded with shell ID
 *
 * When a Bash command is executed with run_in_background: true, the SDK
 * returns immediately with a shell_id. This event updates the tool message
 * status to 'backgrounded' and stores the shellId for later reference.
 */
export function handleShellBackgrounded(
  state: SessionState,
  event: ShellBackgroundedEvent
): SessionState {
  const { session, streaming } = state

  const toolIndex = findToolMessage(session.messages, event.toolUseId)

  if (toolIndex !== -1) {
    // Update tool status to backgrounded and add shell ID
    const updatedSession = updateMessageAt(session, toolIndex, {
      toolStatus: 'backgrounded',
      shellId: event.shellId,
      isBackground: true,
    })
    return { session: updatedSession, streaming }
  }

  // Tool not found - shouldn't happen, but return state unchanged
  return state
}

/**
 * Handle task_progress - update elapsed time for background task
 *
 * The SDK emits tool_progress events with elapsed_time_seconds for
 * background tasks. This event updates the elapsedSeconds field on
 * the tool message to display live progress in the UI.
 */
export function handleTaskProgress(
  state: SessionState,
  event: TaskProgressEvent
): SessionState {
  const { session, streaming } = state

  const toolIndex = findToolMessage(session.messages, event.toolUseId)

  if (toolIndex !== -1) {
    // Update elapsed time for live progress display
    const updatedSession = updateMessageAt(session, toolIndex, {
      elapsedSeconds: event.elapsedSeconds,
    })
    return { session: updatedSession, streaming }
  }

  // Tool not found - shouldn't happen, but return state unchanged
  return state
}

/**
 * Handle task_completed - update background task message on completion
 *
 * When a background task completes, the SDK sends a task_notification.
 * This handler finds the tool message by taskId and updates its status
 * and result summary.
 */
export function handleTaskCompleted(
  state: SessionState,
  event: TaskCompletedEvent
): SessionState {
  const { session, streaming } = state

  // Find the tool message by taskId (set when task_backgrounded was processed)
  const toolIndex = session.messages.findIndex(m => m.taskId === event.taskId && !m.hidden)

  if (toolIndex !== -1) {
    const updatedSession = updateMessageAt(session, toolIndex, {
      toolStatus: event.status === 'failed' ? 'error' : 'completed',
      toolResult: event.summary || `Background task ${event.status}`,
    })
    return { session: updatedSession, streaming }
  }

  // Tool not found by taskId - return state unchanged
  return state
}
