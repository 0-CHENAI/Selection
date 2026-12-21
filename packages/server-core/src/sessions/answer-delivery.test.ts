import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { AgentEvent } from '@craft-agent/core'
import { messageToStored, storedToMessage } from '@craft-agent/core'
import * as config from '@craft-agent/shared/config'
import type { AnswerDeliveryControl } from '@craft-agent/shared/agent/backend/types'
import { createTypedError } from '@craft-agent/shared/agent/errors'
import { getSessionPath, loadSession as loadStoredSession } from '@craft-agent/shared/sessions'
import { createManagedSession, loadPiTurnAnchors, SessionManager } from './SessionManager'
import { OfficeTurnTiming } from './office-stage-timing'
import { ArtifactVersions, sameArtifactLocation } from '../reliability/artifact-versions'
import { ConversationArtifactVersions } from '../reliability/conversation-artifact-versions'
import { ARTIFACT_WRITE_CLOCK_SKEW_MS } from '../reliability/artifact-candidate-inventory'

const explanation = '蒙提霍尔问题\n\n1. 三扇门，主持人知道奖品位置。\n2. 主持人打开一扇有羊的门。\n\n| 策略 | 胜率 |\n| --- | --- |\n| 换门 | 2/3 |\n| 不换 | 1/3 |'
const markdown = `${explanation}\n\n模拟结果：换门胜率约为 2/3。`
const submission = { markdown, toolCallId: 'submit-330', sdkMessageId: 'sdk-message', sdkTurnAnchor: 'sdk-assistant-entry' }

describe('explicit answer delivery lifecycle (#330)', () => {
  let root: string
  let manager: SessionManager
  let managed: ReturnType<typeof createManagedSession>
  let events: any[]
  let control: AnswerDeliveryControl | undefined
  let prompts: string[]
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'selection-answer-'))
    manager = new SessionManager()
    managed = createManagedSession({ id: 'answer-test', name: 'Existing session' },
      { id: 'workspace', name: 'Workspace', rootPath: root, createdAt: Date.now() } as never,
      { messagesLoaded: true })
    ;(manager as any).sessions.set(managed.id, managed)
    events = []; prompts = []; control = undefined
    manager.setEventSink((_channel, _target, event) => events.push(event))
  })
  afterEach(async () => { await manager.flushSession(managed.id); rmSync(root, { recursive: true, force: true }) })
  function install(chat: (index: number) => AsyncGenerator<AgentEvent>) {
    const agent = {
      configureAnswerDelivery(value: AnswerDeliveryControl | undefined) { control = value },
      setAllSources() {}, getModel() { return 'test-model' }, getSessionId() { return 'sdk-session' },
      chat(prompt: string) { prompts.push(prompt); return chat(prompts.length) },
    }
    ;(manager as any).getOrCreateAgent = async () => agent
    return agent
  }
  function feedbackOptions() {
    managed.messages = [{ id: 'original', role: 'assistant', content: 'Original answer', timestamp: 1,
      annotations: [{ id: 'note', schemaVersion: 1, createdAt: 1,
        body: [{ type: 'note', text: 'Revise this' }],
        target: { source: { sessionId: managed.id, messageId: 'original' }, selectors: [{ type: 'text-quote', exact: 'Original' }] },
      }],
    }]
    return { annotationFollowUps: [{ messageId: 'original', annotationId: 'note', text: 'Revise this', updatedAt: 1 }] }
  }

  for (const mode of ['question', 'edit', 'queued-reload'] as const) it(`uses optional Office context in ordinary chat (${mode})`, async () => {
    // An upload outside scanned roots proves the active document is tracked
    // before model execution even when it has no prior delivered answer link.
    const uploadRoot = mkdtempSync(join(tmpdir(), 'office-context-upload-'))
    const file = join(uploadRoot, '参考 文档.docx')
    writeFileSync(file, '原文')
    const canonical = realpathSync(file)
    const request = mode === 'question' ? '这份文档说了什么？' : '更换内容，换成一个七言绝句'
    const answer = mode === 'question' ? '文档内容是原文。' : '已将全文替换为七言绝句。'
    managed.messages.push({ id: 'upload', role: 'user', content: '上传文档', timestamp: 1,
      attachments: [{ storedPath: file } as never] })
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(managed.workspace)
    install(async function* () {
      expect(prompts[0]).toStartWith(request)
      expect(prompts[0]).toContain(JSON.stringify(canonical))
      expect(prompts[0]).toContain('with no selected scope')
      expect(prompts[0]).toContain('answer questions without changing the file')
      if (mode !== 'question') writeFileSync(file, '已改为七言绝句')
      await control!.submit({ ...submission, markdown: answer })
      yield { type: 'complete' }
    })
    try {
      let existingMessageId: string | undefined
      if (mode === 'queued-reload') {
        const accepted = storedToMessage(JSON.parse(JSON.stringify(messageToStored({
          id: 'queued-context', role: 'user', content: request, timestamp: 2,
          officeDocumentPath: canonical, officeContextPath: file, isQueued: true,
        }))))
        managed.messages.push(accepted)
        existingMessageId = accepted.id
      }
      await manager.sendMessage(managed.id, request, undefined, undefined,
        existingMessageId ? undefined : { officeContext: { path: file } }, existingMessageId)
      const final = events.find(event => event.type === 'text_complete' && event.answerCommitted)
      expect(final?.text).toBe(answer)
      expect(events.some(event => event.type === 'error')).toBe(false)
      const saved = loadStoredSession(root, managed.id)!.messages.map(storedToMessage)
      expect(saved.findLast(message => message.role === 'user')).toMatchObject({ content: request, officeDocumentPath: canonical })
      expect(saved.findLast(message => message.role === 'user')?.content).not.toContain('office_preview_context')
      expect(readFileSync(file, 'utf8')).toBe(mode === 'question' ? '原文' : '已改为七言绝句')
      expect(final.artifactVersions).toHaveLength(mode === 'question' ? 0 : 1)
      if (mode !== 'question') {
        expect(final.artifactVersions[0].change).toBe('modified')
        expect(sameArtifactLocation(final.artifactVersions[0].path, canonical)).toBe(true)
      }
    } finally { lookup.mockRestore(); rmSync(uploadRoot, { recursive: true, force: true }) }
  })

  it('delivers a canonical PRO report on a new answer identity after its start acknowledgment', async () => {
    managed.workMode = 'PRO'
    managed.taskSlug = 'canonical-plan'
    managed.orchestrationStatus = 'running'
    const identities: string[] = []
    install(async function* (index) {
      expect(control).toBeDefined()
      identities.push(control!.runId)
      await control!.submit({ ...submission, markdown: index === 1 ? '计划已启动。' : '核验完成，成本为100万元。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '核验成本')
    await manager.sendMessage(managed.id, '规范运行已结束，请验收并交付。', undefined, undefined, { hidden: true })
    expect(new Set(identities).size).toBe(2)
    expect(managed.messages.filter(message => message.answerCommitted).map(message => message.content)).toEqual(['计划已启动。', '核验完成，成本为100万元。'])
    expect(managed.messages.findLast(message => message.role === 'user')?.hidden).toBe(true)
  })

  it('preserves readable task metadata while executing and persisting the complete model input', async () => {
    install(async function* () { yield { type: 'complete' } })
    const content = 'Canonical execution identity: {"claims":[],"sourceVersion":"hash"}'
    const taskContext = { kind: 'assignment' as const, title: '核对成本资料', description: '比较成本与风险' }
    await manager.sendMessage(managed.id, content, undefined, undefined, { taskContext })
    expect(prompts[0]).toBe(content)
    expect(managed.messages.find(message => message.role === 'user')).toMatchObject({ content, taskContext })
    expect(events.find(event => event.type === 'user_message')?.message).toMatchObject({ content, taskContext })
    await manager.flushSession(managed.id)
    const stored = loadStoredSession(root, managed.id)!
    expect(stored.messages.find(message => message.type === 'user')).toMatchObject({ content, taskContext })
  })

  it('ends an internal coordinator turn without answer recovery and restores delivery for final verification', async () => {
    managed.workMode = 'PRO'
    managed.taskSlug = 'canonical-plan'
    let status = 'running'
    manager.setTaskRunnerLookup(() => ({ progressContext: () => ({ orchestratorSessionId: managed.id, status }) }) as never)
    install(async function* () {
      expect(control?.coordinationOnly).toBe(true)
      await expect(control!.submit(submission)).rejects.toThrow('Internal coordinator turns')
      // A checkpoint can finish after its decision already settled the run.
      status = 'completed'
      yield { type: 'text_complete', text: '已消费检查点。', isIntermediate: false }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '内部协调检查点', undefined, undefined, { hidden: true, taskContext: { kind: 'coordination', runId: 'canonical-run' } })
    expect(prompts).toHaveLength(1)
    expect(managed.messages.some(message => message.answerCommitted || message.role === 'error')).toBe(false)
    expect(events.some(event => event.type === 'text_complete')).toBe(false)
    install(async function* () {
      expect(control?.coordinationOnly).toBe(false)
      await control!.submit(submission)
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '最终验收交付', undefined, undefined, { hidden: true, taskContext: { kind: 'verification', runId: 'canonical-run' } })
    expect(managed.messages.filter(message => message.answerCommitted)).toHaveLength(1)
  })

  it('delivers a failed run explanation without offering more task submissions', async () => {
    managed.workMode = 'PRO'
    managed.taskSlug = 'canonical-plan'
    let status = 'failed'
    manager.setTaskRunnerLookup(() => ({ progressContext: () => undefined,
      getLatestRun: () => ({ orchestratorSessionId: managed.id, runId: 'canonical-run', status }) }) as never)
    install(async function* () {
      expect(control?.recovery).toBe(true)
      await control!.submit({ ...submission, markdown: '研究节点失败，独立复核未完成；已完成的资料不重放。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '执行失败，请说明已知结果和未完成部分。', undefined, undefined,
      { hidden: true, taskContext: { kind: 'feedback', runId: 'canonical-run' } })
    expect(prompts).toHaveLength(1)
    expect(managed.messages.filter(message => message.answerCommitted)).toHaveLength(1)
    status = 'waiting-approval'
    install(async function* () {
      expect(control?.recovery).toBe(false)
      await control!.submit({ ...submission, markdown: '等待用户审批。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '审批反馈', undefined, undefined,
      { hidden: true, taskContext: { kind: 'feedback', runId: 'canonical-run' } })
  })

  it('does not recover or publish a final answer from an unfinished canonical checkpoint', async () => {
    managed.workMode = 'PRO'
    managed.taskSlug = 'canonical-plan'
    let status = 'waiting-coordinator'
    manager.setTaskRunnerLookup(() => ({ progressContext: () => ({ orchestratorSessionId: managed.id, status }) }) as never)
    install(async function* () {
      expect(control?.recovery).toBe(false)
      await expect(control!.submit(submission)).rejects.toThrow('canonical run checkpoint')
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '消费检查点并继续待执行节点。', undefined, undefined, { hidden: true })
    expect(prompts).toHaveLength(1)
    expect(managed.messages.some(message => message.answerCommitted || message.role === 'error')).toBe(false)
    status = 'completed'
    install(async function* (index) {
      if (index === 2) await control!.submit(submission)
      yield { type: 'complete' }
    })
    prompts = []
    await manager.sendMessage(managed.id, '运行已验收，请交付。', undefined, undefined, { hidden: true })
    expect(prompts).toHaveLength(2)
    expect(managed.messages.filter(message => message.answerCommitted)).toHaveLength(1)
  })

  it('can explain a paused canonical run without resuming or certifying it', async () => {
    managed.workMode = 'PRO'
    managed.taskSlug = 'canonical-plan'
    manager.setTaskRunnerLookup(() => ({ progressContext: () => ({ orchestratorSessionId: managed.id, status: 'paused' }) }) as never)
    install(async function* () {
      await control!.submit({ ...submission, markdown: '计划修订已暂停，尚未完成验收。请检查处置后恢复。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '计划已在保护性检查中暂停，请说明问题。', undefined, undefined, { hidden: true })
    expect(prompts).toHaveLength(1)
    expect(managed.messages.filter(message => message.answerCommitted).map(message => message.content)).toEqual(['计划修订已暂停，尚未完成验收。请检查处置后恢复。'])
  })

  it('publishes every supported changed file without links, proposals, or a review model', async () => {
    const dir = getSessionPath(root, managed.id)
    const names = ['报告.DOC', '报告.docx', '报告.docm', '讲稿.ppt', '讲稿.PPTX', '讲稿.pptm', '数据.xls', '数据.xlsx', '数据.xlsm', '数据.xlsb',
      '页面.html', '页面.htm', '论文.tex', '草稿.md', '草稿.markdown', '文档.pdf', 'Q3%20报告.pdf']
    let modelCalls = 0
    const agent = install(async function* () {
      for (const name of [...names, '笔记.txt', '日志.TXT', 'build.js', 'chart.png', 'data.csv', 'raw.json']) writeFileSync(join(dir, name), 'output')
      await control!.submit({ ...submission, markdown: '文件已更新。' })
      yield { type: 'complete' }
    })
    ;(agent as any).queryLlm = () => { modelCalls++; throw new Error('No review model needed') }
    managed.agent = agent as never
    await manager.sendMessage(managed.id, '更新文件')
    const update = events.find(event => event.type === 'text_complete' && event.answerCommitted)
    expect(update?.artifactVersions?.map((ref: { path: string }) => basename(ref.path)).sort()).toEqual(names.sort())
    expect(update?.artifactVersions).toHaveLength(names.length)
    expect(readFileSync(join(dir, '笔记.txt'), 'utf8')).toBe('output')
    expect(readFileSync(join(dir, '日志.TXT'), 'utf8')).toBe('output')
    expect(modelCalls).toBe(0)
    expect(loadStoredSession(root, managed.id)?.messages.map(storedToMessage).at(-1)?.artifactVersions).toEqual(update.artifactVersions)
  })

  it('shows an unlinked edit but never an unchanged linked input', async () => {
    const file = join(root, 'report.md')
    const textFile = join(root, 'report.txt')
    const input = join(root, 'input.pdf')
    writeFileSync(file, 'before')
    writeFileSync(textFile, 'before')
    writeFileSync(input, 'source')
    await Bun.sleep(ARTIFACT_WRITE_CLOCK_SKEW_MS + 20)
    install(async function* () {
      writeFileSync(file, 'after editing')
      writeFileSync(textFile, 'after editing')
      await control!.submit({ ...submission, markdown: `已修改。[参考资料](${input})` })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '修改文档')
    const update = events.find(event => event.type === 'text_complete' && event.answerCommitted)
    expect(update?.artifactVersions).toHaveLength(1)
    expect(sameArtifactLocation(update!.artifactVersions![0]!.path, file)).toBe(true)
    expect(update?.artifactVersions?.[0]?.change).toBe('modified')
    expect(readFileSync(textFile, 'utf8')).toBe('after editing')
  })

  it('includes a newly written file at an explicit destination outside the working directory', async () => {
    const destination = mkdtempSync(join(tmpdir(), 'selection-external-output-'))
    const file = join(destination, 'final report.docx')
    try {
      install(async function* () {
        yield { type: 'tool_start', toolName: 'Write', toolUseId: 'external-write', input: { file_path: file } }
        writeFileSync(file, 'document')
        yield { type: 'tool_result', toolName: 'Write', toolUseId: 'external-write', result: 'done', isError: false }
        await control!.submit({ ...submission, markdown: '文档已生成。' })
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, '将文档保存到指定目录')
      const answer = events.find(event => event.type === 'text_complete' && event.answerCommitted)
      expect(answer?.artifactVersions).toMatchObject([{ change: 'created' }])
      expect(sameArtifactLocation(answer!.artifactVersions![0]!.path, file)).toBe(true)
    } finally { rmSync(destination, { recursive: true, force: true }) }
  })

  it('finds linked document outputs outside the scanned roots without adding an unchanged source', async () => {
    const destination = mkdtempSync(join(tmpdir(), 'selection-office-output-'))
    const created = join(destination, 'Q3%20报告.pdf')
    const edited = join(destination, 'existing.docx')
    const source = join(destination, 'source.pdf')
    try {
      writeFileSync(edited, 'before')
      writeFileSync(source, 'input')
      await Bun.sleep(ARTIFACT_WRITE_CLOCK_SKEW_MS + 20)
      install(async function* () {
        writeFileSync(created, 'new')
        writeFileSync(edited, 'after')
        await control!.submit({ ...submission,
          markdown: `已完成。[新文件](${created.replaceAll('%', '%25')}) [修改稿](${edited}) [源文件](${source})` })
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, '生成并修改指定目录中的文件')
      const refs = events.find(event => event.type === 'text_complete' && event.answerCommitted)?.artifactVersions
      expect(refs?.map((ref: { change: string }) => ref.change)).toEqual(['created', 'modified'])
      expect(sameArtifactLocation(refs![0]!.path, created)).toBe(true)
      expect(sameArtifactLocation(refs![1]!.path, edited)).toBe(true)
    } finally { rmSync(destination, { recursive: true, force: true }) }
  })

  it('includes a new HTML file in the committed answer without a review call', async () => {
    const report = join(getSessionPath(root, managed.id), '中文 报告.html')
    const agent = install(async function* () {
      writeFileSync(report, '<html>hello</html>')
      await control!.submit({ ...submission, markdown: '报告完成。' })
      yield { type: 'complete' }
    })
    ;(agent as any).queryLlm = () => { throw new Error('The fast path should not query a model') }
    managed.agent = agent as never
    await manager.sendMessage(managed.id, '生成一份 HTML 报告')
    expect(events.find(event => event.type === 'text_complete' && event.answerCommitted)?.artifactVersions?.map((ref: { path: string }) => ref.path.endsWith('中文 报告.html'))).toEqual([true])
  })

  it('does not show artifact progress for a reply that produced no files', async () => {
    install(async function* () {
      await control!.submit({ ...submission, markdown: '你好。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '打个招呼')
    expect(events.some(event => event.type === 'text_complete' && event.answerCommitted)).toBe(true)
    expect(events.find(event => event.type === 'text_complete' && event.answerCommitted)?.artifactVersions).toEqual([])
  })

  it('streams progress notes and commits the final tool-free message in place (natural-v1)', async () => {
    const body = '润色与重构已完成。\n\n交付结果：[新报告](report.docx)'
    install(async function* () {
      yield { type: 'text_delta', text: '我先检查报告。', phase: 'intermediate', presentationProtocol: 'native', turnId: 'note' }
      yield { type: 'text_complete', text: '我先检查报告。', isIntermediate: true, phase: 'intermediate', presentationProtocol: 'native', turnId: 'note' }
      yield { type: 'tool_start', toolUseId: 'read', toolName: 'Read', input: {} }
      yield { type: 'tool_result', toolUseId: 'read', toolName: 'Read', result: 'checked', isError: false }
      yield { type: 'text_delta', text: body.slice(0, 5), phase: 'final', presentationProtocol: 'native', turnId: 'answer' }
      ;(manager as any).flushDelta(managed.id, managed.workspace.id)
      // The answer streams before any commit.
      expect(events.filter(event => event.type === 'text_delta').map(event => [event.delta, event.phase])).toEqual([
        ['我先检查报告。', 'intermediate'], [body.slice(0, 5), 'final'],
      ])
      yield { type: 'text_delta', text: body.slice(5), phase: 'final', presentationProtocol: 'native', turnId: 'answer' }
      yield { type: 'text_complete', text: body, isIntermediate: false, phase: 'final', presentationProtocol: 'native', turnId: 'answer', sdkMessageId: 'answer-sdk' }
      yield { type: 'pi_turn_anchor', sdkMessageId: 'answer-sdk', sdkTurnAnchor: 'answer-anchor' }
      // The candidate stays a live stream in the renderer until the run ends.
      expect(events.filter(event => event.type === 'text_complete').map(event => event.text)).toEqual(['我先检查报告。'])
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '更新报告')
    expect(prompts).toHaveLength(1)
    expect(events.some(event => event.type === 'tool_start' && event.toolUseId === 'read')).toBe(true)
    const completes = events.filter(event => event.type === 'text_complete')
    expect(completes.map(event => [event.text, !!event.isIntermediate, !!event.answerCommitted, event.turnId])).toEqual([
      ['我先检查报告。', true, false, 'note'], [body, false, true, 'answer'],
    ])
    const answer = managed.messages.find(message => message.answerCommitted)!
    expect(completes[1].messageId).toBe(answer.id)
    expect(answer).toMatchObject({ content: body, isIntermediate: false, phase: 'final', turnId: 'answer' })
    expect(answer.hidden).toBeFalsy()
    expect(answer.answerSalvaged).toBeFalsy()
    expect(managed.messages.filter(message => message.content === body)).toHaveLength(1)
    expect((await loadPiTurnAnchors(getSessionPath(root, managed.id))).anchors[answer.id]).toBe('answer-anchor')
    const stored = loadStoredSession(root, managed.id)!.messages.map(storedToMessage)
    expect(stored.filter(message => message.answerCommitted).map(message => message.content)).toEqual([body])
    expect(stored.find(message => message.content === '我先检查报告。')).toMatchObject({ isIntermediate: true })
  })

  it('commits an unmarked final message without a recovery call', async () => {
    const body = '交付完成：[新报告](report.docx)'
    install(async function* () {
      yield { type: 'text_delta', text: body.slice(0, 4), phase: 'intermediate', presentationProtocol: 'native', turnId: 'draft' }
      ;(manager as any).flushDelta(managed.id, managed.workspace.id)
      yield { type: 'text_delta', text: body.slice(4), phase: 'intermediate', presentationProtocol: 'native', turnId: 'draft' }
      yield { type: 'text_complete', text: body, isIntermediate: false, phase: 'final', presentationProtocol: 'native', turnId: 'draft', sdkMessageId: 'draft-sdk' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '更新报告')
    expect(prompts).toHaveLength(1)
    expect(events.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe(body)
    expect(events.filter(event => event.type === 'text_complete')).toEqual([
      expect.objectContaining({ text: body, answerCommitted: true, turnId: 'draft' }),
    ])
    expect(managed.messages.filter(message => message.content === body)).toHaveLength(1)
  })

  it('reveals a refused candidate as process text when a later tool runs', async () => {
    install(async function* () {
      yield { type: 'text_complete', text: '初稿答案', isIntermediate: false, phase: 'final', turnId: 'early' }
      yield { type: 'tool_start', toolUseId: 'late', toolName: 'Bash', input: {} }
      yield { type: 'tool_result', toolUseId: 'late', toolName: 'Bash', result: 'ok', isError: false }
      yield { type: 'text_complete', text: '最终答案', isIntermediate: false, phase: 'final', turnId: 'final' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(events.filter(event => event.type === 'text_complete').map(event => [event.text, !!event.isIntermediate, !!event.answerCommitted])).toEqual([
      ['初稿答案', true, false], ['最终答案', false, true],
    ])
    expect(managed.messages.filter(message => message.answerCommitted).map(message => message.content)).toEqual(['最终答案'])
  })

  it('streams provider-classified commentary while keeping the answer separate', async () => {
    install(async function* () {
      yield { type: 'text_delta', text: '正在', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress' }
      ;(manager as any).flushDelta(managed.id, managed.workspace.id)
      expect(events.filter(event => event.type === 'text_delta')).toEqual([
        expect.objectContaining({ delta: '正在', phase: 'intermediate', turnId: 'progress' }),
      ])
      yield { type: 'text_delta', text: '检查。', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress' }
      yield { type: 'text_complete', text: '正在检查。', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress' }
      await control!.submit({ ...submission, markdown: '检查完成。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '检查报告')
    expect(events.filter(event => event.type === 'text_delta').map(event => event.delta)).toEqual(['正在', '检查。'])
    expect(events.filter(event => event.type === 'text_complete').map(event => [event.text, event.isIntermediate])).toEqual([
      ['正在检查。', true], ['检查完成。', false],
    ])
    expect(managed.messages.find(message => message.content === '正在检查。')?.hidden).toBeFalsy()
  })

  it('materializes a streamed commentary fragment if the provider omits text_complete', async () => {
    install(async function* () {
      yield { type: 'text_delta', text: '检查中', phase: 'intermediate', presentationProtocol: 'legacy', turnId: 'progress' }
      ;(manager as any).flushDelta(managed.id, managed.workspace.id)
      ;(manager as any).finalizeDanglingTextStream(managed)
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '检查报告')
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: '检查中', turnId: 'progress' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_complete', text: '检查中', isIntermediate: true, turnId: 'progress' }))
  })

  it('salvages the latest progress note when the recovery step also writes nothing', async () => {
    install(async function* (index) {
      if (index === 1) yield { type: 'text_complete', text: '可交付正文', isIntermediate: true, phase: 'intermediate', turnId: 'draft' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释结果')
    expect(prompts).toHaveLength(2)
    expect(events.filter(event => event.type === 'text_complete')).toEqual([
      expect.objectContaining({ text: '可交付正文', isIntermediate: true }),
      expect.objectContaining({ text: '可交付正文', answerCommitted: true, answerSalvaged: true }),
    ])
    expect(managed.messages.filter(message => message.content === '可交付正文')).toHaveLength(1)
  })

  it('recalls a nested delivery on revision even without a Markdown link and protects the original', async () => {
    const folder = join(root, '会议准备')
    const output = join(folder, '输出文件')
    mkdirSync(output, { recursive: true })
    const name = '会议纪要 100%.docx'
    const original = join(folder, name)
    const file = join(output, name)
    writeFileSync(original, 'original')
    managed.workingDirectory = folder
    managed.permissionMode = 'allow-all'
    install(async function* (index) {
      if (index === 1) writeFileSync(file, 'first')
      if (index === 2) {
        const authorize = (path: string) => (manager as any).authorizeSessionOfficeWritePath(managed, path)
        await expect(authorize(name)).rejects.toThrow('absolute path')
        const target = await authorize(realpathSync(file))
        writeFileSync(target, 'second')
      }
      await control!.submit({ ...submission, markdown: '已完成会议纪要。' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '在输出文件下生成会议纪要')
    await manager.sendMessage(managed.id, '修订刚才的纪要')
    expect(prompts[0]).not.toContain('<recent_deliverables>')
    expect(prompts[1]).toContain(JSON.stringify(realpathSync.native(file)))
    expect(prompts[1]).not.toContain(JSON.stringify(realpathSync.native(original)))
    expect(readFileSync(original, 'utf8')).toBe('original')
    expect(readFileSync(file, 'utf8')).toBe('second')
    const answers = managed.messages.filter(m => m.answerCommitted)
    expect(answers[1]?.artifactVersions).toEqual([expect.objectContaining({
      artifactId: answers[0]?.artifactVersions?.[0]?.artifactId, change: 'modified', ordinal: 2,
    })])
    expect(managed.messages.findLast(m => m.role === 'user')?.content).toBe('修订刚才的纪要')
    managed.workingDirectory = join(root, 'other')
    mkdirSync(managed.workingDirectory)
    await manager.sendMessage(managed.id, '开始新任务')
    expect(prompts[2]).not.toContain('<recent_deliverables>')
  })

  it('records ordinary chat file edits and publishes the same snapshot identity as the saved answer', async () => {
    const file = join(root, 'report.html')
    writeFileSync(file, 'before')
    managed.workingDirectory = root
    managed.messages = [{ id: 'previous', role: 'assistant', content: '[报告](report.html)', timestamp: 1 }]
    install(async function* () {
      writeFileSync(file, 'after')
      await control!.submit({ ...submission, markdown: '已调整报告颜色。\n\n[已修改报告](report.html)', artifactVersionTitle: '统一报告配色与重点标注' })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '调整报告颜色')
    const answer = loadStoredSession(root, managed.id)!.messages.find(message => message.answerCommitted)!
    const event = events.find(event => event.type === 'text_complete' && event.answerCommitted)!
    expect(event.artifactVersions).toEqual(answer.artifactVersions)
    expect(answer.artifactVersions).toHaveLength(1)
    expect(answer.artifactVersions![0]).toMatchObject({ ordinal: 2, change: 'modified' })
    expect(sameArtifactLocation(answer.artifactVersions![0]!.path, file)).toBe(true)
    const versions = new ArtifactVersions(join(root, 'artifacts', 'versions'), hostname(), managed.workspace.id)
    const record = versions.findByPath(file)!
    expect(record.versions).toHaveLength(2)
    expect(record.versions[1]).toMatchObject({ summary: '统一报告配色与重点标注', summaryOrigin: 'assistant' })
    expect(versions.versionBytes(record.id, record.versions[0]!.id).toString()).toBe('before')
    expect(prompts).toHaveLength(1)
  })

  it('persists the pending tool before awaiting artifact baseline recording', async () => {
    const trackPath = ConversationArtifactVersions.prototype.trackPath
    let checked = false
    ConversationArtifactVersions.prototype.trackPath = async function (path) {
      const checkpoint = JSON.parse(readFileSync(join(getSessionPath(root, managed.id), 'data', 'execution-checkpoint.json'), 'utf8'))
      expect(checkpoint.pendingTools['write-1']).toMatchObject({ name: 'Write', recovery: 'unknown' })
      checked = true
      await trackPath.call(this, path)
    }
    managed.workingDirectory = root
    install(async function* () {
      yield { type: 'tool_start', toolName: 'Write', toolUseId: 'write-1', input: { file_path: join(root, 'report.txt') } }
      yield { type: 'tool_result', toolUseId: 'write-1', toolName: 'Write', result: 'done', isError: false }
      await control!.submit(submission)
      yield { type: 'complete' }
    })
    try {
      await manager.sendMessage(managed.id, 'Create report')
      expect(checked).toBe(true)
    } finally { ConversationArtifactVersions.prototype.trackPath = trackPath }
  })

  it('still delivers a created artifact card when Write creates the file before tool_start is processed', async () => {
    const docsDir = join(root, 'docs')
    mkdirSync(docsDir, { recursive: true })
    const file = join(docsDir, 'misaka-architecture.html')
    managed.workingDirectory = root
    install(async function* () {
      // Simulate Pi subprocess writing the new file to disk before SessionManager consumes tool_start.
      writeFileSync(file, '<!doctype html><html><body>MISAKA Diagram</body></html>')
      yield { type: 'tool_start', toolName: 'Write', toolUseId: 'write-race-1', input: { file_path: './docs/misaka-architecture.html' } }
      yield { type: 'tool_result', toolName: 'Write', toolUseId: 'write-race-1', result: 'Successfully wrote to ./docs/misaka-architecture.html', isError: false }
      await control!.submit({
        ...submission,
        markdown: `[查看 MISAKA 项目架构图](${file})\n\n架构图已完成绘制并通过视觉复核。`,
      })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '画出这个项目的架构图')
    const answer = loadStoredSession(root, managed.id)!.messages.find(message => message.answerCommitted)!
    const event = events.find(event => event.type === 'text_complete' && event.answerCommitted)!
    expect(event.artifactVersions).toEqual(answer.artifactVersions)
    expect(answer.artifactVersions).toHaveLength(1)
    expect(answer.artifactVersions![0]).toMatchObject({ ordinal: 1, sessionOrdinal: 1, change: 'created' })
    expect(sameArtifactLocation(answer.artifactVersions![0]!.path, file)).toBe(true)
    const versions = new ArtifactVersions(join(root, 'artifacts', 'versions'), hostname(), managed.workspace.id)
    const record = versions.findByPath(file)!
    expect(record.versions).toHaveLength(1)
    expect(record.versions[0]).toMatchObject({
      ordinal: 1,
      summary: '架构图已完成绘制并通过视觉复核。',
      summaryOrigin: 'assistant',
    })
    expect(record.versions[0]!.sourceRunId).toStartWith(`${managed.id}/`)
  })

  it('captures pre-edit baseline in PreToolUse before Write overwrites an existing untracked file', async () => {
    const file = join(root, 'existing-diagram.html')
    writeFileSync(file, '<!doctype html><html><body>v1 before edit</body></html>')
    managed.workingDirectory = root
    install(async function* () {
      // Simulate PreToolUse onToolExecutionAllowed running before the subprocess writes to disk,
      // followed by disk write and then delayed tool_start consumption.
      await managed.conversationArtifactVersions?.trackPath('./existing-diagram.html')
      writeFileSync(file, '<!doctype html><html><body>v2 after edit</body></html>')
      yield { type: 'tool_start', toolName: 'Write', toolUseId: 'write-edit-1', input: { file_path: './existing-diagram.html' } }
      yield { type: 'tool_result', toolName: 'Write', toolUseId: 'write-edit-1', result: 'Successfully wrote to ./existing-diagram.html', isError: false }
      await control!.submit({
        ...submission,
        markdown: `[查看更新后的图](${file})\n\n已更新架构图内容。`,
      })
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '更新现有架构图')
    const answer = loadStoredSession(root, managed.id)!.messages.find(message => message.answerCommitted)!
    expect(answer.artifactVersions).toHaveLength(1)
    expect(answer.artifactVersions![0]).toMatchObject({ ordinal: 2, sessionOrdinal: 1, change: 'modified' })
    const versions = new ArtifactVersions(join(root, 'artifacts', 'versions'), hostname(), managed.workspace.id)
    const record = versions.findByPath(file)!
    expect(record.versions).toHaveLength(2)
    expect(versions.versionBytes(record.id, record.versions[0]!.id).toString()).toBe('<!doctype html><html><body>v1 before edit</body></html>')
    expect(versions.versionBytes(record.id, record.versions[1]!.id).toString()).toBe('<!doctype html><html><body>v2 after edit</body></html>')
  })

  it('context admission failure preserves input and preview without starting answer recovery or promoting a draft', async () => {
    install(async function* () {
      yield { type: 'text_complete', text: 'Incomplete work preview' }
      yield { type: 'typed_error', error: createTypedError('context_limit') }
      yield { type: 'complete' }
    })
    const input = '原始输入\r\n' + '文'.repeat(100_000)
    await manager.sendMessage(managed.id, input)
    await manager.flushSession(managed.id)
    expect(prompts).toEqual([input])
    const stored = loadStoredSession(root, managed.id)!
    const user = stored.messages.find(message => message.type === 'user')!
    expect(user.content).toBe(input)
    expect(user.answerRecoveryAttempted).not.toBe(true)
    expect(stored.messages.filter(message => message.errorCode === 'context_limit')).toHaveLength(1)
    expect(stored.messages.find(message => message.errorCode === 'context_limit')!.errorCanRetry).toBe(false)
    expect(stored.messages.some(message => message.answerCommitted)).toBe(false)
    expect(stored.messages.some(message => message.content === 'Incomplete work preview')).toBe(true)
    expect(events.some(event => event.type === 'text_complete' && event.answerCommitted)).toBe(false)
    expect(managed.isProcessing).toBe(false)
  })

  for (const failure of ['error', 'cancel', 'missing'] as const) {
    it(`persists a feedback terminal status without pretending it was delivered (${failure})`, async () => {
      const options = feedbackOptions()
      install(async function* () {
        if (failure === 'error') yield { type: 'error', message: 'provider unavailable' }
        if (failure === 'cancel') managed.stopRequested = true
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, 'Revise', undefined, undefined, options)
      const source = loadStoredSession(root, managed.id)!.messages.find(message => message.id === 'original')!
      const followUp = source.annotations![0]!.meta!.followUp as Record<string, unknown>
      expect(followUp.status).toBe(failure === 'cancel' ? 'interrupted' : 'failed')
      expect(followUp.resultMessageId).toBeUndefined()
      expect(source.annotations![0]!.status).not.toBe('resolved')
      const statusEvents = events.filter(event => event.type === 'message_annotations_updated')
        .map(event => event.annotations[0].meta.followUp.status)
      expect(statusEvents).toContain('running')
      expect(statusEvents.at(-1)).toBe(followUp.status)
    })
  }

  it('cancellation during feedback terminal persistence retains cancellation ownership', async () => {
    const options = feedbackOptions()
    const flush = manager.flushSession.bind(manager)
    let cancelledDuringFlush = false
    manager.flushSession = async id => {
      if ((managed.messages[0]?.annotations?.[0]?.meta?.followUp as any)?.status === 'failed') {
        managed.stopRequested = true
        cancelledDuringFlush = true
      }
      await flush(id)
    }
    install(async function* () { yield { type: 'error', message: 'provider unavailable' }; yield { type: 'complete' } })
    const completed: any[] = []
    manager.onSessionComplete(event => completed.push(event))
    await manager.sendMessage(managed.id, 'Revise', undefined, undefined, options)
    expect(cancelledDuringFlush).toBe(true)
    expect(completed.at(-1)?.reason).toBe('interrupted')
    const source = loadStoredSession(root, managed.id)!.messages.find(message => message.id === 'original')!
    expect(source.annotations![0]!.meta?.followUp).toMatchObject({ status: 'interrupted' })
    expect(managed.isProcessing).toBe(false)
  })

  for (const salvaged of [false, true]) {
    it(`persists annotation feedback result before publication and reloads its source (salvaged=${salvaged})`, async () => {
      const original = 'Original paragraph to revise'
      managed.messages = [{
        id: 'original', role: 'assistant', content: original, timestamp: 1,
        annotations: [{ id: 'note', schemaVersion: 1, createdAt: 1,
          body: [{ type: 'note', text: 'Explain more clearly' }],
          target: { source: { sessionId: managed.id, messageId: 'original' }, selectors: [] },
        }],
      }]
      let resultPersistedBeforeEvent = false
      manager.setEventSink((_channel, _target, event: any) => {
        events.push(event)
        if (event.type === 'message_annotations_updated' && event.annotations[0]?.meta?.followUp?.resultMessageId) {
          const stored = loadStoredSession(root, managed.id)!
          const source = stored.messages.find(message => message.id === 'original')!
          const resultId = event.annotations[0].meta.followUp.resultMessageId
          resultPersistedBeforeEvent = (source.annotations![0]!.meta?.followUp as any).resultMessageId === resultId
            && stored.messages.some(message => message.id === resultId && message.answerCommitted)
        }
      })
      install(async function* (index) {
        // natural: the final message commits. salvaged: only a note, then an empty recovery.
        if (index === 1) yield { type: 'text_complete', text: markdown, isIntermediate: salvaged }
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, 'Revise the paragraph', undefined, undefined, {
        annotationFollowUps: [{ messageId: 'original', annotationId: 'note', text: 'Explain more clearly', updatedAt: 1 }],
      })
      const reloaded = loadStoredSession(root, managed.id)!.messages.map(storedToMessage)
      const source = reloaded.find(message => message.id === 'original')!
      const followUp = source.annotations![0]!.meta!.followUp as Record<string, unknown>
      const result = reloaded.find(message => message.id === followUp.resultMessageId)!
      expect(source.content).toBe(original)
      expect(followUp.status).toBe('delivered')
      expect(followUp.resultSalvaged).toBe(salvaged)
      expect(followUp.resultAnswerRunId).toBe(result.answerRunId)
      expect(result.answerCommitted).toBe(true)
      expect(result.content).toBe(markdown)
      expect(resultPersistedBeforeEvent).toBe(true)
      expect(events.filter(event => event.type === 'text_complete' && event.answerCommitted)).toHaveLength(1)
    })
  }

  it('persists complete Markdown before publication and survives rehydration plus late events', async () => {
    let persistedBeforeEvent = false
    manager.setEventSink((_channel, _target, event: any) => {
      events.push(event)
      if (event.answerCommitted) {
        persistedBeforeEvent = !!loadStoredSession(root, managed.id)?.messages.find(m => m.id === event.messageId && m.content === markdown)
      }
    })
    install(async function* () {
      yield { type: 'text_complete', text: explanation, phase: 'final' }
      yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'simulation', input: { command: 'simulate' } }
      yield { type: 'tool_result', toolUseId: 'simulation', result: '0.6667', isError: false }
      yield { type: 'text_complete', text: '模拟证实了结果。' }
      yield { type: 'tool_start', toolName: 'submit_answer', toolUseId: submission.toolCallId, input: { markdown } }
      await control!.submit(submission)
      yield { type: 'tool_result', toolName: 'submit_answer', toolUseId: submission.toolCallId, result: 'Answer delivered.', isError: false }
      yield { type: 'pi_turn_anchor', sdkMessageId: submission.sdkMessageId, sdkTurnAnchor: 'sdk-tool-result-entry' }
      yield { type: 'text_complete', text: '已完成。' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释蒙提霍尔问题并验证')
    expect(persistedBeforeEvent).toBe(true)
    expect(prompts).toHaveLength(1)
    expect(managed.messages.filter(m => m.answerCommitted)).toHaveLength(1)
    expect(managed.messages.find(m => m.toolUseId === submission.toolCallId)?.toolInput).toEqual({})
    const stored = loadStoredSession(root, managed.id)!
    const delivered = stored.messages.map(storedToMessage).filter(m => m.answerCommitted)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.content).toBe(markdown)
    expect(delivered[0]?.answerRoutingVersion).toBe(1)
    expect(stored.messages.find(m => m.type === 'user')?.answerRoutingVersion).toBe(1)
    expect(stored.messages.find(m => m.toolUseId === submission.toolCallId)?.toolPurpose).toBe('answer-delivery')
    expect(events.find(e => e.type === 'tool_result' && e.toolUseId === 'simulation')?.toolPurpose).toBe('work')
    expect(events.find(e => e.answerCommitted)?.answerRoutingVersion).toBe(1)
    const answer = managed.messages.find(m => m.answerCommitted)!
    expect((await loadPiTurnAnchors(getSessionPath(root, managed.id))).anchors[answer.id]).toBe('sdk-tool-result-entry')
    expect(events.filter(e => e.answerCommitted)).toHaveLength(1)
    expect(managed.isProcessing).toBe(false)
  })
  it('classifies existing aliases exactly and keeps purpose from the start event', async () => {
    const names = ['submit_answer', 'session__submit_answer', 'mcp__session__submit_answer', 'SUBMIT_ANSWER', 'mcp__other__submit_answer', 'submit_answer_extra']
    install(async function* () {
      for (const [i, toolName] of names.entries()) {
        yield { type: 'tool_start', toolName, toolUseId: `alias-${i}`, input: { toolPurpose: 'answer-delivery' } }
        yield { type: 'tool_result', toolUseId: `alias-${i}`, result: 'done', isError: false }
      }
      await control!.submit(submission)
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '别名测试')
    for (const [i] of names.entries()) {
      const purpose = i < 3 ? 'answer-delivery' : 'work'
      expect(managed.messages.find(m => m.toolUseId === `alias-${i}`)?.toolPurpose).toBe(purpose)
      expect(events.find(e => e.type === 'tool_result' && e.toolUseId === `alias-${i}`)?.toolPurpose).toBe(purpose)
    }
    expect(events.find(e => e.type === 'complete')).toMatchObject({ answerRoutingVersion: 1 })
  })
  for (const version of [undefined, 1] as const) {
    it(`inherits routing version on auth continuation (${version ?? 'legacy'})`, async () => {
      managed.messages = [{ id: 'owner', role: 'user', content: '问题', timestamp: 1,
        answerProtocol: 'explicit-v1', answerRunId: 'retained', answerRoutingVersion: version }]
      install(async function* () { await control!.submit(submission); yield { type: 'complete' } })
      await manager.sendMessage(managed.id, '继续', undefined, undefined, undefined, 'owner', true)
      const answer = managed.messages.find(m => m.answerCommitted)
      expect(answer?.answerRunId).toBe('retained')
      expect(answer?.answerRoutingVersion).toBe(version)
      expect(events.find(e => e.answerCommitted)?.answerRoutingVersion).toBe(version)
    })
  }
  it('recovers once in the retained task and persists the recovery attempt', async () => {
    install(async function* (index) {
      if (index === 1) {
        yield { type: 'tool_start', toolUseId: 'sim', toolName: 'Bash', input: {} }
        yield { type: 'tool_result', toolUseId: 'sim', toolName: 'Bash', result: '0.667', isError: false }
      } else {
        expect(control?.recovery).toBe(true)
        yield { type: 'text_complete', text: markdown, isIntermediate: false, phase: 'final' }
      }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释并验证')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Tools are unavailable')
    expect(prompts[1]).toContain('plain text')
    expect(managed.messages.find(m => m.answerCommitted)?.answerSalvaged).toBeFalsy()
    expect(managed.messages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(loadStoredSession(root, managed.id)?.messages.find(m => m.type === 'user')?.answerRecoveryAttempted).toBe(true)
    expect(managed.messages.find(m => m.answerCommitted)?.content).toBe(markdown)
  })
  it('promotes the latest draft when recovery also omits delivery (#403)', async () => {
    install(async function* () { yield { type: 'text_complete', text: '一句补充', isIntermediate: true }; yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '解释并验证')
    expect(prompts).toHaveLength(2)
    const committed = managed.messages.filter(m => m.answerCommitted)
    expect(committed).toHaveLength(1)
    expect(committed[0]?.content).toBe('一句补充')
    expect(committed[0]?.answerSalvaged).toBe(true)
    expect(events.find(e => e.answerCommitted)).toMatchObject({ answerSalvaged: true, answerRoutingVersion: 1 })
    expect(managed.messages.some(m => m.role === 'error')).toBe(false)
    expect(managed.isProcessing).toBe(false)
    const stored = loadStoredSession(root, managed.id)!
    const storedCommitted = stored.messages.filter(m => m.answerCommitted)
    expect(storedCommitted).toHaveLength(1)
    expect(storedCommitted[0]?.answerSalvaged).toBe(true)
    expect(stored.messages.some(m => m.isIntermediate && m.content === '一句补充')).toBe(true)
    expect(events.filter(e => e.answerCommitted)).toHaveLength(1)
  })
  it('recovers the screenshot sequence after four invalid searches without losing the answer', async () => {
    install(async function* (index) {
      if (index === 1) {
        for (let n = 0; n < 4; n++) {
          yield { type: 'tool_start', toolName: 'WebSearch', toolUseId: `search-${n}`, input: {} }
          yield { type: 'tool_result', toolUseId: `search-${n}`, result: 'query is required', isError: true }
        }
        yield { type: 'text_complete', text: explanation, sdkMessageId: 'draft-sdk' }
        yield { type: 'pi_turn_anchor', sdkMessageId: 'draft-sdk', sdkTurnAnchor: 'draft-anchor' }
      } else {
        yield { type: 'text_complete', text: markdown, sdkMessageId: 'recovery-sdk' }
        yield { type: 'pi_turn_anchor', sdkMessageId: 'recovery-sdk', sdkTurnAnchor: 'recovery-anchor' }
      }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释并验证')
    // The explanation after the failed searches is the final tool-free message.
    expect(prompts).toHaveLength(1)
    const answer = managed.messages.find(m => m.answerCommitted)!
    expect(answer.content).toBe(explanation)
    expect(answer.answerSalvaged).toBeFalsy()
    expect(managed.messages.filter(m => m.role === 'tool' && m.isError)).toHaveLength(4)
    expect(managed.messages.some(m => m.role === 'error')).toBe(false)
    expect((await loadPiTurnAnchors(getSessionPath(root, managed.id))).anchors[answer.id]).toBe('draft-anchor')
    expect(loadStoredSession(root, managed.id)?.messages.find(m => m.id === answer.id)?.content).toBe(explanation)
  })
  it('durably recovers a regenerated draft with its SDK anchor before publication', async () => {
    managed.messages = [
      { id: 'user', role: 'user', content: '解释', timestamp: 1 },
      { id: 'old', role: 'assistant', content: '旧答案', timestamp: 2 },
    ]
    managed.sdkSessionId = 'old-sdk'
    managed.regenerateTransaction = { runId: 'regenerate', keepThroughMessageId: 'user', rendererTruncated: false,
      originalMessages: structuredClone(managed.messages), originalSdkSessionId: 'old-sdk' }
    manager.setEventSink((_channel, _target, event: any) => {
      events.push(event)
      if (event.answerCommitted) {
        expect(managed.regenerateTransaction).toBeUndefined()
        expect(loadStoredSession(root, managed.id)?.messages.find(m => m.id === event.messageId)?.content).toBe(explanation)
      }
    })
    install(async function* (index) {
      managed.sdkSessionId = 'new-sdk'
      yield { type: 'text_complete', text: index === 1 ? explanation : markdown, sdkMessageId: `sdk-${index}` }
      yield { type: 'pi_turn_anchor', sdkMessageId: `sdk-${index}`, sdkTurnAnchor: `anchor-${index}` }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释', undefined, undefined, undefined, 'user')
    expect(prompts).toHaveLength(1)
    const answer = managed.messages.find(m => m.answerCommitted)!
    expect(answer.content).toBe(explanation)
    expect(answer.answerSalvaged).toBeFalsy()
    expect((await loadPiTurnAnchors(getSessionPath(root, managed.id))).anchors[answer.id]).toBe('anchor-1')
    expect(managed.messages.some(m => m.id === 'old')).toBe(false)
    expect(loadStoredSession(root, managed.id)?.sdkSessionId).toBe('new-sdk')
    expect(events.filter(e => e.answerCommitted)).toHaveLength(1)
  })
  for (const waitingFor of ['tool', 'worker', 'aggregation'] as const) {
    it(`does not salvage around an unfinished ${waitingFor} during recovery`, async () => {
      install(async function* (index) {
        yield { type: 'text_complete', text: markdown, isIntermediate: index === 1 }
        if (index === 2) {
          if (waitingFor === 'tool') yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'pending', input: {} }
          else if (waitingFor === 'worker') (manager as any).pendingSwarmChildren.set(managed.id, 1)
          else {
            managed.orchestrationStatus = 'running'
            managed.orchestrationId = 'swarm'
            managed.orchestrationAggregation = { phase: 'waiting-workers', orchestrationId: 'swarm' } as any
          }
        }
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, '解释')
      expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
      expect(events.some(e => e.answerCommitted)).toBe(false)
    })
  }
  for (const failure of ['cancel', 'storage'] as const) {
    it(`does not publish a recovered answer after ${failure} during its flush`, async () => {
      const flush = manager.flushSession.bind(manager)
      install(async function* () {
        yield { type: 'text_complete', text: markdown }
        yield { type: 'complete' }
      })
      manager.flushSession = async id => {
        if (managed.messages.some(m => m.answerCommitted)) {
          if (failure === 'cancel') managed.stopRequested = true
          else throw new Error('disk unavailable')
        }
        await flush(id)
      }
      await manager.sendMessage(managed.id, '解释')
      expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
      expect(events.some(e => e.answerCommitted)).toBe(false)
      expect(loadStoredSession(root, managed.id)?.messages.some(m => m.answerCommitted)).toBe(false)
      const errors = managed.messages.filter(m => m.role === 'error')
      if (failure === 'storage') expect(errors.some(m => m.errorCode === 'answer_persistence_failed')).toBe(true)
      else expect(errors.some(m => m.errorCode === 'answer_delivery_missing')).toBe(false)
    })
  }
  it('ends with an explicit error when recovery omits delivery and no draft can be salvaged', async () => {
    install(async function* () { yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '解释并验证')
    expect(prompts).toHaveLength(2)
    expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
    expect(managed.messages.find(m => m.role === 'error')?.content).toContain('未完成答案交付')
  })
  it('rejects duplicate submissions without replacing the committed answer', async () => {
    install(async function* () {
      await control!.submit(submission)
      await expect(control!.submit({ ...submission, markdown: '短句' })).rejects.toThrow('already')
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(managed.messages.filter(m => m.answerCommitted).map(m => m.content)).toEqual([markdown])
  })
  it('accepts at most one concurrent submission', async () => {
    install(async function* () {
      const first = control!.submit(submission)
      await expect(control!.submit({ ...submission, toolCallId: 'second', markdown: '重复正文' })).rejects.toThrow('already')
      await first
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(managed.messages.filter(m => m.answerCommitted)).toHaveLength(1)
  })
  it('does not publish when the durable flush fails', async () => {
    install(async function* () {
      const flush = manager.flushSession.bind(manager)
      manager.flushSession = async () => { throw new Error('disk unavailable') }
      try { await expect(control!.submit(submission)).rejects.toThrow('disk unavailable') }
      finally { manager.flushSession = flush }
      yield { type: 'error', message: 'disk unavailable' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(events.some(e => e.answerCommitted)).toBe(false)
    expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
    expect(prompts).toHaveLength(1)
  })
  it('rejects outstanding tools before accepting an answer', async () => {
    install(async function* () {
      yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'running', input: {} }
      await expect(control!.submit(submission)).rejects.toThrow('foreground')
      yield { type: 'tool_result', toolUseId: 'running', result: 'done', isError: false }
      await control!.submit(submission)
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(managed.messages.filter(m => m.answerCommitted)).toHaveLength(1)
  })
  it('does not recover an errored turn', async () => {
    install(async function* () { yield { type: 'error', message: 'provider unavailable' }; yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '解释')
    expect(prompts).toHaveLength(1)
  })
  it('recovers a legacy tool receipt instead of committing text the renderer rejects', async () => {
    install(async function* (index) {
      yield { type: 'text_complete', text: index === 1 ? 'Answer delivered. Stop here.' : '真实的最终正文。',
        isIntermediate: false, phase: 'final', turnId: `receipt-${index}` }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '说明结果')
    expect(prompts).toHaveLength(2)
    expect(events.filter(event => event.type === 'text_complete' && event.answerCommitted).map(event => event.text)).toEqual(['真实的最终正文。'])
    expect(loadStoredSession(root, managed.id)?.messages.filter(message => message.answerCommitted).map(message => message.content)).toEqual(['真实的最终正文。'])
  })
  it('commits a successful continuation without treating retained errors as new failures', async () => {
    install(async function* (index) {
      if (index === 1) yield { type: 'error', message: 'prior connection failure' }
      else yield { type: 'text_complete', text: '恢复后得到的完整结果。', isIntermediate: false, phase: 'final', turnId: 'resumed' }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '执行任务')
    expect(managed.messages.some(message => message.role === 'error')).toBe(true)
    await manager.sendMessage(managed.id, '从保留结果继续', undefined, undefined, { hidden: true }, undefined, true)
    expect(prompts).toHaveLength(2)
    expect(managed.messages.filter(message => message.answerCommitted).map(message => message.content)).toEqual(['恢复后得到的完整结果。'])
    expect(events.filter(event => event.type === 'text_complete' && event.answerCommitted).map(event => event.text)).toEqual(['恢复后得到的完整结果。'])
  })
  it('does not recover a stopped turn or accept an obsolete submission', async () => {
    install(async function* () { managed.stopRequested = true; await expect(control!.submit(submission)).rejects.toThrow('no longer'); yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '解释')
    expect(prompts).toHaveLength(1)
    expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
  })
  it('keeps worker and task output sessions on their existing protocol', async () => {
    managed.parentSessionId = 'parent'
    install(async function* () { expect(control).toBeUndefined(); yield { type: 'text_complete', text: 'worker result' }; yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '执行子任务')
    expect(prompts).toHaveLength(1)
    expect(managed.messages.find(m => m.role === 'assistant')?.isIntermediate).toBeFalsy()
  })
  it('does not recover during plan/auth handoff', async () => {
    install(async function* () { managed.isProcessing = false; yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '先制定计划')
    expect(prompts).toHaveLength(1)
  })
  it('does not retry or accept delivery while waiting for Swarm workers', async () => {
    install(async function* () {
      managed.orchestrationStatus = 'running'
      managed.orchestrationAggregation = { phase: 'waiting-workers', orchestrationId: 'swarm' } as any
      managed.orchestrationId = 'swarm'
      await expect(control!.submit(submission)).rejects.toThrow('Swarm')
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '并行执行')
    expect(prompts).toHaveLength(1)
    expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
  })
  it('does not start recovery after cancellation during its durable checkpoint', async () => {
    install(async function* () {
      const flush = manager.flushSession.bind(manager)
      manager.flushSession = async id => { await flush(id); managed.stopRequested = true }
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(prompts).toHaveLength(1)
  })
  it('does not publish an answer cancelled during persistence', async () => {
    install(async function* () {
      const flush = manager.flushSession.bind(manager)
      manager.flushSession = async id => { await flush(id); managed.stopRequested = true }
      await expect(control!.submit(submission)).rejects.toThrow('interrupted')
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(events.some(e => e.answerCommitted)).toBe(false)
    expect(managed.messages.some(m => m.answerCommitted)).toBe(false)
  })

  for (const recovery of [false, true]) {
    it(`commits a regenerated answer durably before publishing (recovery=${recovery})`, async () => {
      managed.messages = [
        { id: 'user', role: 'user', content: '解释', timestamp: 1 },
        { id: 'old', role: 'assistant', content: '旧答案', timestamp: 2 },
      ]
      managed.sdkSessionId = 'old-sdk'
      const originalMessages = structuredClone(managed.messages)
      managed.regenerateTransaction = { runId: 'regenerate', keepThroughMessageId: 'user', rendererTruncated: false, originalMessages, originalSdkSessionId: 'old-sdk' }
      let publishedSnapshot: ReturnType<typeof loadStoredSession> | undefined
      let transactionAtPublication: typeof managed.regenerateTransaction | undefined = managed.regenerateTransaction
      manager.setEventSink((_channel, _target, event: any) => {
        events.push(event)
        if (event.answerCommitted) {
          publishedSnapshot = loadStoredSession(root, managed.id)
          transactionAtPublication = managed.regenerateTransaction
        }
      })
      install(async function* (index) {
        managed.sdkSessionId = 'new-sdk'
        if (recovery && index === 1) yield { type: 'text_complete', text: '草稿' }
        else await control!.submit(submission)
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, '解释', undefined, undefined, undefined, 'user')
      expect(events.filter(e => e.answerCommitted)).toHaveLength(1)
      const published = events.find(e => e.answerCommitted)
      expect(publishedSnapshot?.messages.some(m => m.id === published.messageId && m.content === markdown)).toBe(true)
      expect(publishedSnapshot?.messages.some(m => m.id === 'old')).toBe(false)
      expect(publishedSnapshot?.sdkSessionId).toBe('new-sdk')
      expect(transactionAtPublication).toBeUndefined()
      expect(managed.messages.some(m => m.id === 'old')).toBe(false)
      expect(managed.messages.filter(m => m.answerCommitted)).toHaveLength(1)
      expect(originalMessages[0]?.answerRunId).toBeUndefined()
      expect(prompts).toHaveLength(recovery ? 2 : 1)
    })
  }
  it('reports a storage failure without asking the model to recover or retry submission', async () => {
    install(async function* () {
      const flush = manager.flushSession.bind(manager)
      manager.flushSession = async () => { throw new Error('disk unavailable') }
      try { await expect(control!.submit(submission)).rejects.toThrow('disk unavailable') }
      finally { manager.flushSession = flush }
      await expect(control!.submit(submission)).rejects.toThrow('persistence')
      yield { type: 'complete' }
    })
    await manager.sendMessage(managed.id, '解释')
    expect(prompts).toHaveLength(1)
    expect(managed.messages.filter(m => m.role === 'error').map(m => m.content).join()).toContain('保存失败')
    expect(managed.messages.some(m => m.content.includes('模型未提交完整正文'))).toBe(false)
  })

  for (const failure of ['cancel', 'readback'] as const) {
    it(`restores the original transcript and SDK identity after regenerate ${failure}`, async () => {
      managed.messages = [
        { id: 'user', role: 'user', content: '解释', timestamp: 1, answerRunId: 'old-run' },
        { id: 'old', role: 'assistant', content: '旧答案', timestamp: 2 },
      ]
      managed.sdkSessionId = 'old-sdk'
      install(async function* () {
        managed.sdkSessionId = 'new-sdk'
        const flush = manager.flushSession.bind(manager)
        let injected = false
        manager.flushSession = async id => {
          if (injected) return flush(id)
          injected = true
          if (failure === 'cancel') { await flush(id); managed.stopRequested = true }
          // Skip the candidate write to exercise the actual durable readback gate.
        }
        try { await expect(control!.submit(submission)).rejects.toThrow(failure === 'cancel' ? 'interrupted' : 'persisted') }
        finally { manager.flushSession = flush }
        yield { type: 'complete' }
      })
      await manager.regenerateLastResponse(managed.id)
      for (let i = 0; i < 200 && managed.isProcessing; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(managed.isProcessing).toBe(false)
      await manager.flushSession(managed.id)
      const stored = loadStoredSession(root, managed.id)!
      expect(stored.sdkSessionId).toBe('old-sdk')
      expect(stored.messages.find(m => m.id === 'old')?.content).toBe('旧答案')
      expect(stored.messages.find(m => m.id === 'user')?.answerRunId).toBe('old-run')
      expect(stored.messages.some(m => m.answerCommitted)).toBe(false)
      expect(events.some(e => e.answerCommitted)).toBe(false)
      expect(prompts).toHaveLength(1)
    })
  }
  it('retains a durable answer when event publication fails', async () => {
    manager.setEventSink((_channel, _target, event: any) => {
      if (event.answerCommitted) throw new Error('window disconnected')
    })
    install(async function* () { await control!.submit(submission); yield { type: 'complete' } })
    await manager.sendMessage(managed.id, '解释')
    expect(loadStoredSession(root, managed.id)?.messages.filter(m => m.answerCommitted)).toHaveLength(1)
    expect(managed.messages.some(m => m.role === 'error')).toBe(false)
  })

  it('supports consecutive real regenerate entry calls and keeps committed output after a late stop', async () => {
    managed.messages = [
      { id: 'user', role: 'user', content: '解释', timestamp: 1 },
      { id: 'old', role: 'assistant', content: '旧答案', timestamp: 2 },
    ]
    const runIds: string[] = []
    install(async function* (index) {
      managed.sdkSessionId = `sdk-${index}`
      runIds.push(control!.runId)
      await control!.submit({ ...submission, markdown: `新答案 ${index}` })
      if (index === 2) managed.stopRequested = true
      yield { type: 'complete' }
    })
    for (let index = 1; index <= 2; index++) {
      await manager.regenerateLastResponse(managed.id)
      for (let i = 0; i < 200 && managed.isProcessing; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(managed.isProcessing).toBe(false)
      await manager.flushSession(managed.id)
      const stored = loadStoredSession(root, managed.id)!
      expect(stored.messages.filter(m => m.answerCommitted).map(m => m.content)).toEqual([`新答案 ${index}`])
      expect(stored.sdkSessionId).toBe(`sdk-${index}`)
      const answer = managed.messages.find(m => m.answerCommitted)!
      expect((await loadPiTurnAnchors(getSessionPath(root, managed.id))).anchors[answer.id]).toBe(submission.sdkTurnAnchor)
    }
    expect(new Set(runIds).size).toBe(2)
    expect(events.filter(e => e.answerCommitted)).toHaveLength(2)
    expect(events.some(e => e.type === 'messages_restored')).toBe(false)
  })

  it('clears answerDelivery on regenerate rollback and clears stale explicit-v1 metadata when regenerating on streaming (261130-bright-bobcat)', async () => {
    let activeConnection: config.LlmConnection = {
      slug: 'deepseek-explicit',
      name: 'DeepSeek',
      providerType: 'pi',
      authType: 'api_key',
      createdAt: 1,
    } as config.LlmConnection
    const getConn = spyOn(config, 'getLlmConnection').mockImplementation(() => activeConnection)
    try {
      managed.llmConnection = 'deepseek-explicit'
      managed.messages = [
        { id: 'u-prev', role: 'user', content: '你知道herdr和Orca么？', timestamp: 1 },
        { id: 'a-prev', role: 'assistant', content: '知道，两者定位不同。', timestamp: 2, isIntermediate: false, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m5' },
        { id: 'u-target', role: 'user', content: 'orca的star数似乎比herdr高很多', timestamp: 3 },
        { id: 'err-prev', role: 'error', content: 'Connection error.', timestamp: 4 },
      ]

      // 1) Retry on explicit-v1 connection fails and rolls back
      install(async function* () {
        yield { type: 'error', message: '550 status code (no body)' }
        yield { type: 'complete' }
      })
      await manager.regenerateLastResponse(managed.id)
      for (let i = 0; i < 200 && managed.isProcessing; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(managed.isProcessing).toBe(false)
      expect(managed.answerDelivery).toBeUndefined()

      const restoredIdx = events.findIndex(e => e.type === 'messages_restored')
      expect(restoredIdx).toBeGreaterThan(-1)
      const rollbackComplete = events.slice(restoredIdx + 1).find(e => e.type === 'complete')
      expect(rollbackComplete).toBeDefined()
      expect(rollbackComplete.answerRunId).toBeUndefined()
      expect(rollbackComplete.answerRoutingVersion).toBeUndefined()

      // 2) Switch to streaming connection (e.g., ORDER / Opus) and retry
      activeConnection = {
        slug: 'order-streaming',
        name: 'ORDER',
        providerType: 'pi_compat',
        authType: 'api_key_with_endpoint',
        answerDelivery: 'streaming',
        createdAt: 1,
      } as config.LlmConnection
      managed.llmConnection = 'order-streaming'
      events.length = 0

      const finalBody = '你说得对，我查了实时数据确认了这一点 —— **Orca 的 star 数差不多是 Herdr 的 2.7 倍**。'
      install(async function* () {
        yield { type: 'text_delta', text: 'Let me check GitHub.', phase: 'intermediate', streamKind: 'thinking', presentationProtocol: 'legacy', turnId: 'pi-turn-1__think0' }
        yield { type: 'text_complete', text: 'Let me check GitHub.', isIntermediate: true, phase: 'intermediate', streamKind: 'thinking', presentationProtocol: 'legacy', turnId: 'pi-turn-1__think0' }
        yield { type: 'tool_start', toolName: 'Bash', toolUseId: 'call_00_orca', input: { command: 'curl https://api.github.com/repos/stablyai/orca' }, turnId: 'pi-turn-1' }
        yield { type: 'tool_result', toolUseId: 'call_00_orca', toolName: 'Bash', result: '{"stargazers_count":147459}', isError: false, turnId: 'pi-turn-1' }
        yield { type: 'text_delta', text: finalBody, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m4' }
        yield { type: 'text_complete', text: finalBody, isIntermediate: false, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m4' }
        yield { type: 'complete' }
      })

      await manager.regenerateLastResponse(managed.id)
      for (let i = 0; i < 200 && managed.isProcessing; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(managed.isProcessing).toBe(false)
      await manager.flushSession(managed.id)

      const stored = loadStoredSession(root, managed.id)!
      const storedUser = stored.messages.find(m => m.id === 'u-target')
      expect(storedUser?.answerProtocol).toBeUndefined()
      expect(storedUser?.answerRunId).toBeUndefined()
      expect(storedUser?.answerRoutingVersion).toBeUndefined()
      const storedFinal = stored.messages.at(-1)
      expect(storedFinal).toMatchObject({ type: 'assistant', content: finalBody, isIntermediate: false })
      expect(events.find(e => e.type === 'complete')?.answerRunId).toBeUndefined()
    } finally {
      getConn.mockRestore()
    }
  })

  it('strips persisted explicit-v1 routing fields from a user message when regenerated on a streaming connection', async () => {
    let activeConnection: config.LlmConnection = {
      slug: 'deepseek-explicit',
      name: 'DeepSeek',
      providerType: 'pi',
      authType: 'api_key',
      createdAt: 1,
    } as config.LlmConnection
    const getConn = spyOn(config, 'getLlmConnection').mockImplementation(() => activeConnection)
    try {
      managed.llmConnection = 'deepseek-explicit'
      // Initial turn on explicit-v1 stamps answerProtocol / answerRunId / answerRoutingVersion onto user message
      install(async function* () {
        yield { type: 'error', message: '550 status code (no body)' }
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, 'orca的star数似乎比herdr高很多')
      await manager.flushSession(managed.id)
      expect(managed.answerDelivery).toBeUndefined()
      const initialUser = loadStoredSession(root, managed.id)?.messages.find(m => m.type === 'user')
      expect(initialUser?.answerProtocol).toBe('explicit-v1')
      expect(initialUser?.answerRunId).toBeTruthy()
      expect(initialUser?.answerRoutingVersion).toBe(1)

      // Switch to streaming connection and regenerate the same user message
      activeConnection = {
        slug: 'order-streaming',
        name: 'ORDER',
        providerType: 'pi_compat',
        authType: 'api_key_with_endpoint',
        answerDelivery: 'streaming',
        createdAt: 1,
      } as config.LlmConnection
      managed.llmConnection = 'order-streaming'
      events.length = 0

      const streamingReply = 'Orca 的 star 数差不多是 Herdr 的 2.7 倍。'
      install(async function* () {
        yield { type: 'text_delta', text: streamingReply, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m0' }
        yield { type: 'text_complete', text: streamingReply, isIntermediate: false, phase: 'unclassified', presentationProtocol: 'legacy', turnId: 'pi-turn-1__m0' }
        yield { type: 'complete' }
      })
      await manager.regenerateLastResponse(managed.id)
      for (let i = 0; i < 200 && !events.some(e => e.type === 'complete'); i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(managed.isProcessing).toBe(false)
      await manager.flushSession(managed.id)

      const stored = loadStoredSession(root, managed.id)!
      const storedUser = stored.messages.find(m => m.type === 'user')
      expect(storedUser?.answerProtocol).toBeUndefined()
      expect(storedUser?.answerRunId).toBeUndefined()
      expect(storedUser?.answerRoutingVersion).toBeUndefined()
      expect(storedUser?.answerRecoveryAttempted).toBeUndefined()
      expect(stored.messages.at(-1)).toMatchObject({ type: 'assistant', content: streamingReply, isIntermediate: false })
    } finally {
      getConn.mockRestore()
    }
  })

  it('does not leak prior explicit-v1 answerDelivery onto complete when a subsequent streaming turn fails early', async () => {
    let activeConnection: config.LlmConnection = {
      slug: 'deepseek-explicit',
      name: 'DeepSeek',
      providerType: 'pi',
      authType: 'api_key',
      createdAt: 1,
    } as config.LlmConnection
    const getConn = spyOn(config, 'getLlmConnection').mockImplementation(() => activeConnection)
    try {
      managed.llmConnection = 'deepseek-explicit'
      install(async function* () {
        await control!.submit(submission)
        yield { type: 'complete' }
      })
      await manager.sendMessage(managed.id, '第一轮')
      expect(managed.answerDelivery).toBeUndefined()

      // Switch to streaming and fail inside getOrCreateAgent before answerDelivery setup
      activeConnection = {
        slug: 'order-streaming',
        name: 'ORDER',
        providerType: 'pi_compat',
        authType: 'api_key_with_endpoint',
        answerDelivery: 'streaming',
        createdAt: 1,
      } as config.LlmConnection
      managed.llmConnection = 'order-streaming'
      events.length = 0
      ;(manager as any).getOrCreateAgent = async () => { throw new Error('agent bootstrap failed') }

      await manager.sendMessage(managed.id, '第二轮')
      const completeEvent = events.find(e => e.type === 'complete')
      expect(completeEvent).toBeDefined()
      expect(completeEvent.answerRunId).toBeUndefined()
      expect(completeEvent.answerRoutingVersion).toBeUndefined()
    } finally {
      getConn.mockRestore()
    }
  })

})
