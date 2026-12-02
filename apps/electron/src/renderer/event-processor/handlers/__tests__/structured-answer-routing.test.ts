import { expect, test } from 'bun:test'
import { messageToStored, storedToMessage } from '@craft-agent/core'
import { groupMessagesByTurn } from '@craft-agent/ui/chat/turn-utils'
import { processEvent } from '../../processor'
import { missingCommittedAnswerRun, recoverCommittedAnswer } from '../../answer-recovery'
import type { SessionState, AgentEvent } from '../../types'

const initial = (): SessionState => ({ session: {
  id: 's', workspaceId: 'w', workspaceName: 'Test', lastMessageAt: 1, isProcessing: true,
  messages: [{ id: 'u', role: 'user', content: '问题', timestamp: 1 }],
}, streaming: null })
const send = (state: SessionState, event: AgentEvent) => processEvent(state, event).state
const preview = { type: 'answer_preview', sessionId: 's', userMessageId: 'u', answerRunId: 'r', answerRoutingVersion: 1, toolCallId: 't', text: '预览' } as const
const commit = { type: 'text_complete', sessionId: 's', answerProtocol: 'explicit-v1', answerRunId: 'r', answerRoutingVersion: 1, answerCommitted: true, answerSalvaged: true, messageId: 'answer', timestamp: 10, text: '完整正文' } as const

test('classified commentary streams in the work chain before the answer preview', () => {
  let state = send(initial(), { type: 'text_delta', sessionId: 's', answerProtocol: 'explicit-v1',
    answerRunId: 'r', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress', delta: '正在检查' })
  expect(state.session.messages.find(m => m.turnId === 'progress')).toMatchObject({
    content: '正在检查', isStreaming: true, isIntermediate: true,
  })
  state = send(state, { type: 'text_complete', sessionId: 's', answerProtocol: 'explicit-v1',
    answerRunId: 'r', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress',
    text: '正在检查', isIntermediate: true })
  state = send(state, preview)
  expect(state.session.messages.find(m => m.turnId === 'progress')?.isIntermediate).toBe(true)
  expect(state.session.messages.find(m => m.answerPreview)?.content).toBe('预览')
})

test('live, replay and exported answers preserve body and salvage provenance', () => {
  for (const text of ['好', '请提供文件。', '无法完成：工具失败。', '# 解释\n提交答案不会改变正文。', '```ts\nconst a = 1\n```', '| A | B |\n|---|---|\n| 1 | 2 |', '> 引用\n\n[文件](D:/成果/报告.html)', '长文段落\n\n'.repeat(1000)]) {
    const event = { ...commit, text }
    let state = send(send(initial(), preview), event)
    state = send(state, event)
    expect(state.session.messages.filter(m => m.answerCommitted)).toHaveLength(1)
    expect(state.session.messages.some(m => m.answerPreview)).toBe(false)
    const stored = JSON.parse(JSON.stringify(state.session.messages.map(messageToStored))).map(storedToMessage)
    for (const messages of [state.session.messages, stored]) {
      const turns = groupMessagesByTurn(messages, { isSessionProcessing: false }).filter(t => t.type === 'assistant')
      expect(turns).toHaveLength(1)
      expect(turns[0]!.response).toMatchObject({ text, answerSalvaged: true })
    }
  }
})

test('missing event refresh uses only a persisted answer and cannot overwrite a newer run', () => {
  const running = send(initial(), preview)
  const stopped = send(running, { type: 'complete', sessionId: 's' }).session
  const loaded = send(running, commit).session
  expect(missingCommittedAnswerRun(stopped)).toBe('r')
  expect(recoverCommittedAnswer(stopped, stopped, 'r')).toBe(stopped)
  const restored = recoverCommittedAnswer(stopped, loaded, 'r')
  expect(restored.messages.filter(m => m.answerCommitted)).toHaveLength(1)
  expect(recoverCommittedAnswer(restored, loaded, 'r')).toBe(restored)
  expect(recoverCommittedAnswer(running.session, loaded, 'r')).toBe(running.session)
  const newer = { ...stopped, messages: [...stopped.messages, { id: 'new-user', role: 'user' as const, content: '新问题', timestamp: 20 }] }
  expect(recoverCommittedAnswer(newer, loaded, 'r')).toBe(newer)
})

test('artifact snapshot badges retain their delivered identity through live events, duplicate delivery and reload', () => {
  const artifactVersions = [{ path: 'report.html', versionId: 'abcdef01-1111-4444-8888-111111111111', ordinal: 2 }]
  const event = { ...commit, text: '[报告](report.html)', artifactVersions }
  let state = send(send(initial(), preview), event)
  state = send(state, event)
  const reloaded = JSON.parse(JSON.stringify(state.session.messages.map(messageToStored))).map(storedToMessage)
  for (const messages of [state.session.messages, reloaded]) {
    const turns = groupMessagesByTurn(messages, { isSessionProcessing: false }).filter(turn => turn.type === 'assistant')
    expect(turns).toHaveLength(1)
    expect(turns[0]!.response?.artifactVersions).toEqual(artifactVersions)
  }
})

test('tool result inherits metadata when a compatibility sender omits it', () => {
  let state = send(initial(), { type: 'tool_start', sessionId: 's', toolUseId: 't', toolName: 'submit_answer', toolPurpose: 'work', answerRoutingVersion: 1, answerRunId: 'r' })
  state = send(state, { type: 'tool_result', sessionId: 's', toolUseId: 't', toolName: 'submit_answer', result: 'result' })
  expect(state.session.messages.find(m => m.toolUseId === 't')).toMatchObject({ toolPurpose: 'work', answerRoutingVersion: 1, answerRunId: 'r' })
})


test('completion metadata can recover when all delivery stream events were lost', () => {
  const stopped = send(initial(), { type: 'complete', sessionId: 's', answerRunId: 'r', answerRoutingVersion: 1 }).session
  const loaded = send(initial(), commit).session
  expect(missingCommittedAnswerRun(stopped)).toBe('r')
  expect(recoverCommittedAnswer(stopped, loaded, 'r').messages.filter(m => m.answerCommitted)).toHaveLength(1)
})


test('refresh identifies a new user turn after history and ignores old completion metadata', () => {
  const base = initial()
  base.session.messages.unshift({ id: 'old', role: 'user', content: '历史', timestamp: 0, answerRoutingVersion: 1, answerRunId: 'old-run' })
  const stopped = send(base, { type: 'complete', sessionId: 's', answerRunId: 'r', answerRoutingVersion: 1 }).session
  expect(missingCommittedAnswerRun(stopped)).toBe('r')
  const stale = send(base, { type: 'complete', sessionId: 's', answerRunId: 'old-run', answerRoutingVersion: 1 }).session
  expect(missingCommittedAnswerRun(stale)).toBeUndefined()
})

test('regenerating on a streaming connection after a rolled-back explicit-v1 retry displays the final body (261130-bright-bobcat)', () => {
  const userMsg = { id: 'u-target', role: 'user' as const, content: 'orca的star数似乎比herdr高很多', timestamp: 100 }
  const errMsg = { id: 'err-prev', role: 'error' as const, content: 'Connection error.', timestamp: 101 }
  let state: SessionState = {
    session: {
      id: 's', workspaceId: 'w', workspaceName: 'Test', lastMessageAt: 101, isProcessing: false,
      messages: [userMsg, errMsg],
    },
    streaming: null,
  }

  // Simulate a failed explicit-v1 retry that rolled back and even emitted a stale complete with answerRunId/answerRoutingVersion
  state = send(state, { type: 'regenerate_started', sessionId: 's', runId: 'regen-1' })
  state = send(state, { type: 'messages_truncated', sessionId: 's', keepThroughMessageId: userMsg.id, runId: 'regen-1' })
  state = send(state, { type: 'error', sessionId: 's', error: '550 status code', timestamp: 102 })
  state = send(state, { type: 'messages_restored', sessionId: 's', messages: [userMsg, errMsg], runId: 'regen-1' })
  state = send(state, { type: 'complete', sessionId: 's', answerRunId: 'stale-explicit-run', answerRoutingVersion: 1 })

  // Switch to streaming connection (legacy protocol, no answerRunId) and regenerate
  state = send(state, { type: 'regenerate_started', sessionId: 's', runId: 'regen-2' })
  state = send(state, { type: 'messages_truncated', sessionId: 's', keepThroughMessageId: userMsg.id, runId: 'regen-2' })
  expect(state.session.messages[0]).not.toHaveProperty('answerRunId')
  expect(state.session.messages[0]).not.toHaveProperty('answerProtocol')
  expect(state.session.messages[0]).not.toHaveProperty('answerRoutingVersion')

  state = send(state, { type: 'text_delta', sessionId: 's', delta: 'Let me check GitHub.', phase: 'intermediate', streamKind: 'thinking', presentationProtocol: 'legacy', turnId: 'pi-turn-1__think0' })
  state = send(state, { type: 'text_complete', sessionId: 's', text: 'Let me check GitHub.', isIntermediate: true, phase: 'intermediate', streamKind: 'thinking', presentationProtocol: 'legacy', turnId: 'pi-turn-1__think0', messageId: 'think-0', timestamp: 200 })
  state = send(state, { type: 'tool_start', sessionId: 's', toolName: 'Bash', toolUseId: 'call-1', toolInput: { command: 'curl ...' }, turnId: 'pi-turn-1', timestamp: 201 })
  state = send(state, { type: 'tool_result', sessionId: 's', toolUseId: 'call-1', toolName: 'Bash', result: '147459', isError: false, turnId: 'pi-turn-1', timestamp: 202 })

  const finalBody = '你说得对，我查了实时数据确认了这一点 —— **Orca 的 star 数差不多是 Herdr 的 2.7 倍**。'
  state = send(state, { type: 'text_delta', sessionId: 's', delta: finalBody, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m4' })
  const liveTurn = groupMessagesByTurn(state.session.messages, { isSessionProcessing: true }).find(t => t.type === 'assistant')!
  expect(liveTurn.response?.text).toBe(finalBody)

  state = send(state, { type: 'text_complete', sessionId: 's', text: finalBody, isIntermediate: false, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m4', messageId: 'final-msg', timestamp: 210 })
  state = send(state, { type: 'complete', sessionId: 's' })

  const finalTurn = groupMessagesByTurn(state.session.messages, { isSessionProcessing: false }).find(t => t.type === 'assistant')!
  expect(finalTurn.response).toMatchObject({ text: finalBody, messageId: 'final-msg', isStreaming: false })
  expect(finalTurn.isComplete).toBe(true)
  expect(finalTurn.activities.some(a => a.content === finalBody)).toBe(false)
  expect(missingCommittedAnswerRun(state.session)).toBeUndefined()
})

test('stale explicit-v1 complete metadata does not poison a turn that already has a completed streaming final', () => {
  const base: SessionState = {
    session: {
      id: 's', workspaceId: 'w', workspaceName: 'Test', lastMessageAt: 2, isProcessing: false,
      messages: [
        { id: 'u', role: 'user', content: '问题', timestamp: 1 },
        { id: 'a', role: 'assistant', content: '已完成正文', timestamp: 2, isIntermediate: false, phase: 'unclassified', presentationProtocol: 'legacy' },
      ],
    },
    streaming: null,
  }
  const next = send(base, { type: 'complete', sessionId: 's', answerRunId: 'stale-run', answerRoutingVersion: 1 }).session
  expect(next.messages[0]?.answerRunId).toBeUndefined()
  expect(next.messages[0]?.answerRoutingVersion).toBeUndefined()
  const turn = groupMessagesByTurn(next.messages, { isSessionProcessing: false }).find(t => t.type === 'assistant')!
  expect(turn.response?.text).toBe('已完成正文')
  expect(missingCommittedAnswerRun(next)).toBeUndefined()
})
