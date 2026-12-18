import { beforeEach, describe, expect, it } from 'vitest'
import type { Observation } from '@codenix/contracts'
import { Store } from '../src'

let clock: Date
let store: Store
let taskId: string
const add = (session: string, sourceKey: string, o: Partial<Observation> = {}) =>
  store.appendEvent(session, { sourceKey, weakKey: false, observation: { kind: 'tool.end', paths: [], ...o } })

beforeEach(() => {
  clock = new Date('2026-12-17T10:00:00Z')
  store = new Store(':memory:', { now: () => clock })
  const ws = store.upsertWorkspace({ root: '/w', name: 'w', repoId: 'r' })
  taskId = store.createTask({
    workspaceId: ws.id, objective: 'o', criteria: ['a', 'b'], baseSha: 'f', branch: null, scope: [], mode: 'assisted', replay: false,
  }).id
})

describe('events', () => {
  it('numbers events per task across sessions', () => {
    const a = store.createSession(taskId, 'claude', 'a')
    const b = store.createSession(taskId, 'codex', 'b')
    expect([add(a, '1'), add(b, '1'), add(a, '2')].map((e) => e?.seq)).toEqual([1, 2, 3])
    expect(store.eventsBefore(taskId, 99, 10, a).map((e) => e.seq)).toEqual([1, 3])
  })
  it('ignores a repeated delivery without using a sequence number', () => {
    const s = store.createSession(taskId, 'claude', 'a')
    add(s, 'same')
    expect(add(s, 'same')).toBeUndefined()
    expect(add(s, 'next')?.seq).toBe(2)
  })
  it('summarizes each session separately', () => {
    const a = store.createSession(taskId, 'claude', 'a')
    const b = store.createSession(taskId, 'claude', 'b')
    add(a, '1', { outcome: 'failed', tests: { passed: 1, failed: 1, total: 2 } })
    add(a, '2', { kind: 'tool.start' })
    add(b, '1', { kind: 'gap' })
    expect(store.sessions(taskId).map((s) => s.stats)).toEqual([
      { toolCalls: 1, failed: 1, gaps: 0, lastTests: { passed: 1, failed: 1, total: 2 } },
      { toolCalls: 0, failed: 0, gaps: 1, lastTests: null },
    ])
  })
})

it('flags a cursor whose events were pruned and never reuses numbers', () => {
  const s = store.createSession(taskId, 'claude', 'a')
  add(s, '1')
  add(s, '2')
  clock = new Date('2026-12-27T10:00:00Z')
  add(s, '3')
  expect(store.cursorExpired(store.task(taskId)!, 0)).toBe(false)
  expect(store.prune('2026-12-20T00:00:00Z')).toBe(2)
  const task = store.task(taskId)!
  expect(store.cursorExpired(task, 0)).toBe(true)
  expect(store.cursorExpired(task, 2)).toBe(false)
  expect(store.cursorExpired(task, 3)).toBe(false)
  expect(add(s, '4')?.seq).toBe(4)
})

it('removes everything a task owned', () => {
  add(store.createSession(taskId, 'claude', 'a'), '1')
  store.deleteTask(taskId)
  expect(store.sessions(taskId)).toEqual([])
  expect(store.eventsAfter(taskId, 0, 10)).toEqual([])
})

it('rolls back a failed transaction', () => {
  expect(() =>
    store.tx(() => {
      store.closeTask(taskId)
      throw new Error('stop')
    }),
  ).toThrow('stop')
  expect(store.task(taskId)!.status).toBe('active')
})
