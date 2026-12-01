import { expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { draftComposerAtomFamily, workModeViewAtom } from '../atoms/work-mode'
import { draftSessionOptionsId } from './draft-session'
import { executionChildrenByRoot, isOrdinaryConversationRoot, isUnownedExecution, isWorkModeRoot, sessionWorkModeView, shouldAdoptFocusedWorkMode } from './work-mode-navigation'
import type { SessionMeta } from '../atoms/sessions'

test('only roots appear as peers; hidden execution children keep their real root', () => {
  const sessions: SessionMeta[] = [
    { id: 'norm', workspaceId: 'w', workMode: 'NORM' },
    { id: 'pro', workspaceId: 'w', workMode: 'PRO', executionRootSessionId: 'pro' },
    { id: 'worker', workspaceId: 'w', workMode: 'PRO', parentSessionId: 'pro', executionRootSessionId: 'pro', hidden: true, hasUnread: true, isProcessing: true },
    { id: 'reviewer', workspaceId: 'w', workMode: 'PRO', parentSessionId: 'worker', executionRootSessionId: 'pro', orchestrationRole: 'reviewer' },
    { id: 'unowned-node', workspaceId: 'w', workMode: 'NORM', taskNodeId: 'a', executionRootSessionId: 'unowned-node', workModeNeedsReview: true },
    { id: 'orphan', workspaceId: 'w', parentSessionId: 'missing', workModeNeedsReview: true },
  ]
  expect(sessions.filter(isOrdinaryConversationRoot).map(s => s.id).sort()).toEqual(['norm', 'pro'])
  expect(sessions.filter(session => isWorkModeRoot(session, 'NORM')).map(s => s.id).sort()).toEqual(['norm', 'pro'])
  expect(sessions.filter(session => isWorkModeRoot(session, 'PRO')).map(s => s.id).sort()).toEqual(['norm', 'pro'])
  expect(executionChildrenByRoot(sessions).get('pro')?.map(s => s.id)).toEqual(['worker', 'reviewer'])
  const byId = new Map(sessions.map(session => [session.id, session]))
  expect(sessions.filter(session => isUnownedExecution(session, byId)).map(s => s.id)).toEqual(['unowned-node', 'orphan'])
  expect(sessionWorkModeView(byId.get('reviewer'), byId)).toBe('PRO')
})

test('any focused conversation including legacy PPT adopts its work mode in the unified list', () => {
  expect(shouldAdoptFocusedWorkMode(undefined)).toBe(false)
  expect(shouldAdoptFocusedWorkMode({ id: 'deck', workspaceId: 'w', workMode: 'PRO', ppt: { templateId: 'briefing' } })).toBe(true)
  expect(shouldAdoptFocusedWorkMode({ id: 'norm', workspaceId: 'w', workMode: 'NORM' })).toBe(true)
  expect(shouldAdoptFocusedWorkMode({ id: 'pro', workspaceId: 'w', workMode: 'PRO' })).toBe(true)
})

test('list identity is not split by the current NORM/PRO default strategy', () => {
  const sessions: SessionMeta[] = [
    { id: 'switched', workspaceId: 'w', workMode: 'PRO' },
    { id: 'still-norm', workspaceId: 'w', workMode: 'NORM' },
  ]
  expect(sessions.filter(isOrdinaryConversationRoot).map(s => s.id)).toEqual(['switched', 'still-norm'])
})

test('switching the view preserves independent composer choices and never changes actors', () => {
  const store = createStore()
  const norm = draftComposerAtomFamily(draftSessionOptionsId('w', undefined, 'NORM'))
  const pro = draftComposerAtomFamily(draftSessionOptionsId('w', undefined, 'PRO'))
  store.set(norm, { initialized: true, hydrated: true, model: 'original-model', sourceSlugs: ['files'], workingDirectory: '/project', swarmEnabled: false })
  store.set(pro, { initialized: true, hydrated: true, model: 'original-model', sourceSlugs: ['search'], swarmEnabled: false })
  store.set(workModeViewAtom, 'PRO'); store.set(workModeViewAtom, 'NORM')
  expect(store.get(norm)).toMatchObject({ model: 'original-model', sourceSlugs: ['files'], workingDirectory: '/project' })
  expect(store.get(pro)).toMatchObject({ model: 'original-model', sourceSlugs: ['search'], swarmEnabled: false })
})
