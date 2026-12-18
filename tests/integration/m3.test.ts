// T06/T07: verification through the daemon and the isolated runner. Needs Docker and the
// image from "pnpm runner:image"; otherwise every case is skipped and says why.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task, VerificationReport, Workspace } from '@codenix/contracts'
import { runnerStatus } from '@codenix/runner'
import { startDaemon, type Daemon } from '@codenix/daemon'

const ready = await runnerStatus()
const cart = new URL('../../fixtures/cart/', import.meta.url)
let dir: string
let home: string
let repo: string
let daemon: Daemon
let hadKey: string | undefined

beforeEach(async () => {
  // Keep these tests on the labeled fixture provider, never on a real key.
  hadKey = process.env.FIREWORKS_API_KEY
  delete process.env.FIREWORKS_API_KEY
  dir = mkdtempSync(join(tmpdir(), 'codenix-m3-'))
  home = join(dir, 'home')
  repo = join(dir, 'cart repo')
  mkdirSync(repo)
  cpSync(new URL('src', cart), join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'test'))
  cpSync(new URL('test/cart.test.ts', cart), join(repo, 'test/cart.test.ts'))
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'base'], { cwd: repo, stdio: 'ignore' })
  daemon = await startDaemon({ home, port: 0 })
})
afterAll(() => {
  if (hadKey !== undefined) process.env.FIREWORKS_API_KEY = hadKey
})

const token = () => readFileSync(join(home, 'api.token'), 'utf8')
async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
  const res = await fetch(daemon.url + path, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T }
}

async function newTask() {
  const { body: ws } = await call<Workspace>('POST', '/v1/workspaces', { path: repo })
  const { body: task } = await call<Task>('POST', '/v1/tasks', {
    workspaceId: ws.id,
    objective: 'Clear the cart total and badge',
    criteria: ['Total is zero', 'Badge is zero'],
    scope: ['src', 'test'],
  })
  return task
}

const VECTOR = (criterionId: string, field: string) => ({
  criterionId,
  module: 'src/cart.ts',
  input: { op: 'createCart', args: [[{ id: 'mug', name: 'Mug', priceCents: 1200, quantity: 1 }]] },
  op: 'removeItem',
  args: ['mug'],
  expect: { field, value: 0 },
})

async function verify(taskId: string, body: object = {}): Promise<VerificationReport> {
  const started = await call<VerificationReport>('POST', `/v1/tasks/${taskId}/verifications`, body)
  expect(started.status).toBe(202)
  expect(started.body.state).toBe('running')
  const deadline = Date.now() + 150_000
  let report = started.body
  while (report.state === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700))
    report = (await call<VerificationReport>('GET', `/v1/verifications/${report.id}`)).body
  }
  expect(report.state).not.toBe('running')
  return report
}

const revision = (name: 'partial' | 'fixed') => cpSync(new URL(`revisions/${name}.ts`, cart), join(repo, 'src/cart.ts'))

describe.skipIf(!ready.ok)(`verification${ready.ok ? '' : ` (skipped: ${ready.reason})`}`, () => {
  it('marks the original defect as failed on both criteria while the suite passes', async () => {
    const task = await newTask()
    const report = await verify(task.id, { vectors: [VECTOR('c1', 'totalCents'), VECTOR('c2', 'badge')] })
    expect(report.verdict).toBe('failed')
    expect(report.criteria.map((c) => [c.id, c.status])).toEqual([
      ['c1', 'failed'],
      ['c2', 'failed'],
    ])
    expect(report.criteria[0]!.before).toMatchObject({ status: 'failed' })
    expect(report.criteria[0]!.before.failure).toContain('expected 1200 to deeply equal +0')
    expect(report.suite.baseline).toMatchObject({ status: 'passed' })
    expect(report.suite.candidate).toMatchObject({ status: 'passed' })
    expect(report.snapshots.testHash).toMatch(/^[0-9a-f]{64}$/)
  }, 180_000)

  it('proves one criterion on the partial fix and fails the other', async () => {
    const task = await newTask()
    revision('partial')
    const report = await verify(task.id)
    expect(report.verdict).toBe('failed')
    expect(report.criteria.map((c) => [c.id, c.status])).toEqual([
      ['c1', 'verified'],
      ['c2', 'failed'],
    ])
  }, 180_000)

  it('verifies the fixed revision, and marks the report stale after a post-run edit', async () => {
    const task = await newTask()
    revision('fixed')
    const report = await verify(task.id)
    expect(report.verdict).toBe('verified')
    expect(report.criteria.every((c) => c.status === 'verified')).toBe(true)
    expect(report.suite.candidate).toMatchObject({ status: 'passed' })
    expect(report.stale).toBe(false)

    // The same test bytes ran on both snapshots: identical hash, baseline from Git objects.
    const fresh = (await call<VerificationReport>('GET', `/v1/verifications/${report.id}`)).body
    expect(fresh.snapshots.testHash).toBe(report.snapshots.testHash)

    writeFileSync(join(repo, 'src/cart.ts'), 'export const total = 2\n')
    const stale = (await call<VerificationReport>('GET', `/v1/verifications/${report.id}`)).body
    expect(stale.stale).toBe(true)
    expect(stale.staleReason).toContain('changed after this run')

    const md = await fetch(`${daemon.url}/v1/verifications/${report.id}/export?format=md`, { headers: { authorization: `Bearer ${token()}` } })
    expect(await md.text()).toContain('STALE')
  }, 180_000)

  it('never counts a test that already passes on the baseline as proof', async () => {
    const { body: ws } = await call<Workspace>('POST', '/v1/workspaces', { path: repo })
    const { body: task } = await call<Task>('POST', '/v1/tasks', {
      workspaceId: ws.id,
      objective: 'Cart starts empty',
      criteria: ['Cart starts empty'],
      scope: ['src', 'test'],
    })
    const report = await verify(task.id, {
      vectors: [{ criterionId: 'c1', module: 'src/cart.ts', op: 'createCart', args: [[]], expect: { field: 'totalCents', value: 0 } }],
    })
    expect(report.verdict).toBe('inconclusive')
    expect(report.criteria[0]!.status).toBe('unproven')
    expect(report.limitations.join(' ')).toContain('already passed on the baseline')
  }, 180_000)

  it('a failing existing suite on the candidate fails verification without a false green', async () => {
    const task = await newTask()
    revision('fixed')
    // The generated criteria tests pass, but the candidate breaks one existing suite test.
    writeFileSync(
      join(repo, 'test/cart.test.ts'),
      readFileSync(new URL('test/cart.test.ts', cart), 'utf8').replace('toBe(1800)', 'toBe(999)'),
    )
    const report = await verify(task.id)
    expect(report.criteria.every((c) => c.status === 'verified')).toBe(true)
    expect(report.verdict).toBe('failed')
    expect(report.suite.baseline).toMatchObject({ status: 'passed' })
    expect(report.suite.candidate).toMatchObject({ status: 'failed', failed: 1 })
  }, 180_000)

  it('rejects unsafe or unvalidatable vectors before running anything', async () => {
    const task = await newTask()
    for (const vectors of [
      [{ ...VECTOR('c1', 'totalCents'), criterionId: 'c9' }],
      [{ ...VECTOR('c1', 'totalCents'), module: '../outside.ts' }],
      [{ ...VECTOR('c1', 'totalCents'), op: 'process.exit' }],
      [],
    ]) {
      const res = await call<{ error: { code: string } }>('POST', `/v1/tasks/${task.id}/verifications`, { vectors })
      expect(res.status).toBe(422)
      expect(['bad_vectors', 'invalid_input']).toContain(res.body.error.code)
    }
  })
})

afterEach(async () => {
  await daemon.close().catch(() => {})
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})
