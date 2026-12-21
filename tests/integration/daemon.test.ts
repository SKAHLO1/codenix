import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EventV1, Task, TaskDetail, Workspace } from '@codenix/contracts'
import { startDaemon, type Daemon } from '@codenix/daemon'

const BRIDGE = resolve('apps/cli/dist/codenix-hook.mjs')
let dir: string
let home: string
let repo: string
let daemon: Daemon

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'codenix-'))
  home = join(dir, 'home')
  repo = join(dir, 'my repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src/cart.ts'), 'export {}\n')
  writeFileSync(join(repo, '.env'), 'X=1\n')
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'base')
  daemon = await startDaemon({ home, port: 0 })
})
afterEach(async () => {
  await daemon.close().catch(() => {})
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

const apiToken = () => readFileSync(join(home, 'api.token'), 'utf8')

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(daemon.url + path, {
    method,
    headers: { authorization: `Bearer ${apiToken()}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T }
}

async function newTask(objective = 'Fix the cart') {
  const { body: ws } = await call<Workspace>('POST', '/v1/workspaces', { path: join(repo, 'src') })
  const { body: task } = await call<Task>('POST', '/v1/tasks', {
    workspaceId: ws.id, objective, criteria: ['Total is zero', 'Badge is zero'],
  })
  return { ws, task }
}

/** Runs the shipped bridge exactly as an agent would. */
function hook(input: unknown): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BRIDGE, 'claude', '--home', home])
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('close', (code) => done({ stdout, stderr, code }))
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
  })
}
const raw = (event: string, extra: object = {}, session = 's1') => ({ session_id: session, cwd: repo, hook_event_name: event, ...extra })
const events = async (task: Task, query = '') =>
  (await call<{ events: EventV1[] }>('GET', `/v1/tasks/${task.id}/history${query}`)).body.events

/** Collects activity until `count` rows arrive, then drops the connection. */
async function stream(task: Task, count: number, headers: Record<string, string> = {}) {
  const abort = new AbortController()
  const res = await fetch(`${daemon.url}/v1/tasks/${task.id}/events`, {
    headers: { authorization: `Bearer ${apiToken()}`, ...headers },
    signal: abort.signal,
  })
  const rows: { id: number; type: string }[] = []
  const reader = res.body!.getReader()
  let buffer = ''
  while (rows.length < count) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += Buffer.from(value).toString()
    const frames = buffer.split('\n\n')
    buffer = frames.pop()!
    for (const frame of frames) {
      const type = /^event: (.+)$/m.exec(frame)![1]!
      if (type === 'activity' || type === 'reset') rows.push({ type, id: Number(/^id: (\d+)$/m.exec(frame)?.[1]) })
    }
  }
  abort.abort()
  return rows
}

describe('hook bridge to daemon', () => {
  it('records a real process delivery silently, with workspace-relative paths', async () => {
    const { task } = await newTask()
    expect(await hook(raw('SessionStart', { source: 'startup' }))).toEqual({ stdout: '', stderr: '', code: 0 })
    const tool = (name: string, id: string, path: string) =>
      hook(raw('PostToolUse', { tool_name: name, tool_use_id: id, tool_input: { file_path: path } }))
    await tool('Edit', 't1', join(repo, 'src', 'cart.ts'))
    await tool('Read', 't2', join(dir, 'elsewhere.txt'))
    expect((await events(task)).map((e) => [e.seq, e.kind, e.paths])).toEqual([
      [1, 'start', []],
      [2, 'file.change', ['src/cart.ts']],
      [3, 'tool.end', ['(outside workspace)']],
    ])
  })
  it('counts one tool result once when it is delivered twice', async () => {
    const { task } = await newTask()
    await hook(raw('SessionStart'))
    const same = raw('PostToolUse', { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'ls' }, tool_response: { stdout: '' } })
    await hook(same)
    await hook(same)
    expect(await events(task)).toHaveLength(2)
  })
  it('keeps two sessions apart', async () => {
    const { task } = await newTask()
    await Promise.all(['a', 'b'].map((s) => hook(raw('SessionStart', {}, s))))
    await hook(raw('Stop', {}, 'b'))
    const { body } = await call<TaskDetail>('GET', `/v1/tasks/${task.id}`)
    expect(body.sessions).toHaveLength(2)
    for (const s of body.sessions) {
      const rows = await events(task, `?session=${s.id}`)
      expect(rows.every((e) => e.sessionId === s.id)).toBe(true)
      expect(rows).toHaveLength(s.hostSessionId === 'b' ? 2 : 1)
    }
  })
  it('shows missed events after the daemon was down', async () => {
    const { task } = await newTask()
    await hook(raw('SessionStart'))
    const { port } = daemon
    await daemon.close()
    const down = [await hook(raw('Stop')), await hook(raw('Stop'))]
    expect(down.every((r) => r.code === 0 && r.stdout === '')).toBe(true)
    expect(readdirSync(join(home, 'gaps'))).toHaveLength(2)
    daemon = await startDaemon({ home, port })
    expect((await events(task)).at(-1)).toMatchObject({
      kind: 'gap',
      note: '2 hook events not recorded: the Codenix daemon was not running',
    })
    expect(readdirSync(join(home, 'gaps'))).toHaveLength(0)
  })
  it('marks oversized input as a gap and survives garbage', async () => {
    const { task } = await newTask()
    await hook(raw('SessionStart'))
    await hook(raw('PostToolUse', { tool_name: 'Write', tool_input: { content: 'x'.repeat(1024 * 1024) } }))
    expect(await hook('not json')).toMatchObject({ code: 0, stdout: '' })
    await hook(raw('Stop'))
    expect((await events(task)).map((e) => e.kind)).toEqual(['start', 'gap', 'stop'])
  })
  it('ignores agents working outside registered repositories', async () => {
    const { task } = await newTask()
    await hook({ ...raw('SessionStart'), cwd: dir })
    expect(await events(task)).toHaveLength(0)
  })
  it('asks for a task when the choice is ambiguous, then attaches', async () => {
    const { ws, task } = await newTask()
    await newTask('Another task')
    await hook(raw('SessionStart'))
    await hook(raw('Stop'))
    const { body } = await call<TaskDetail>('GET', `/v1/tasks/${task.id}`)
    expect(body.pending).toMatchObject([{ workspaceId: ws.id, skipped: 2 }])
    expect((await call('POST', '/v1/sessions/bind', { pendingId: body.pending[0]!.id, taskId: task.id })).status).toBe(200)
    await hook(raw('Stop'))
    expect((await events(task)).map((e) => e.kind)).toEqual(['gap', 'stop'])
  })
  it('keeps seeded secrets out of storage, responses and gap files', async () => {
    const { task } = await newTask()
    const secret = 'sk-' + 'Zz9'.repeat(10)
    await hook(raw('SessionStart'))
    await hook(
      raw('PostToolUseFailure', {
        tool_name: 'Bash', tool_use_id: 't',
        tool_input: { command: `curl -H "Authorization: Bearer ${secret}" x` },
        error: `Exit code 1\n${secret}`,
      }),
    )
    const stored = JSON.stringify(await events(task))
    expect(stored).toContain('[redacted]')
    expect(stored).not.toContain(secret)
    await daemon.close()
    await hook(raw('PostToolUse', { tool_name: 'Bash', tool_input: { command: `echo ${secret}` } }))
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    expect(files.length).toBeGreaterThan(3)
    for (const f of files) expect(readFileSync(join(f.parentPath, f.name)).includes(secret)).toBe(false)
  })
})

describe('live stream', () => {
  it('resumes after the last event seen, in order and without repeats', async () => {
    const { task } = await newTask()
    for (let i = 0; i < 3; i++) await hook(raw('Stop'))
    // The first delivery also records that Codenix attached mid-session.
    const first = await stream(task, 4)
    const resumed = stream(task, 2, { 'last-event-id': '4' })
    await hook(raw('Stop'))
    await hook(raw('Stop'))
    expect([...first, ...(await resumed)].map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6])
  })
  it('tells the client to reload when its position is gone', async () => {
    const { task } = await newTask()
    await hook(raw('SessionStart'))
    await hook(raw('Stop'))
    daemon.store.prune('2999-01-01T00:00:00Z')
    expect(await stream(task, 1)).toEqual([{ type: 'reset', id: 2 }])
  })
})

describe('access control', () => {
  it('requires a credential and limits the bridge to hooks', async () => {
    expect((await fetch(daemon.url + '/v1/tasks')).status).toBe(401)
    const bridge = { authorization: `Bearer ${readFileSync(join(home, 'bridge.token'), 'utf8')}` }
    expect((await call('GET', '/v1/tasks', undefined, bridge)).status).toBe(403)
    expect((await call('POST', '/v1/hooks/claude', {})).status).toBe(403)
  })
  it('rejects foreign origins and rebinding hosts', async () => {
    expect((await call('GET', '/v1/health', undefined, { origin: 'http://evil.example' })).status).toBe(403)
    const status = await new Promise((done) => {
      request({ host: '127.0.0.1', port: daemon.port, path: '/v1/health', headers: { host: 'evil.example' } }, (r) => {
        r.resume()
        done(r.statusCode)
      }).end()
    })
    expect(status).toBe(403)
  })
  it('signs a browser in once per code and requires CSRF protection', async () => {
    const { body } = await call<{ code: string }>('POST', '/v1/pairing')
    const login = () =>
      fetch(daemon.url + '/v1/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: daemon.url },
        body: JSON.stringify(body),
      })
    const ok = await login()
    const setCookie = ok.headers.get('set-cookie')!
    expect(setCookie).toMatch(/HttpOnly; SameSite=Strict/)
    expect((await login()).status).toBe(401)
    const { csrf } = (await ok.json()) as { csrf: string }
    const cookie = setCookie.split(';')[0]!
    const replay = (headers: Record<string, string>) =>
      fetch(daemon.url + '/v1/replays', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', ...headers },
        body: '{"intervalMs":0}',
      }).then((r) => r.status)
    expect(await replay({ origin: daemon.url })).toBe(403)
    expect(await replay({ 'x-codenix-csrf': csrf })).toBe(403)
    expect(await replay({ origin: daemon.url, 'x-codenix-csrf': csrf })).toBe(201)
  })
  it('requires a fresh sign-in code after the daemon restarts', async () => {
    const { body } = await call<{ code: string }>('POST', '/v1/pairing')
    const ok = await fetch(daemon.url + '/v1/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify(body),
    })
    expect(ok.status).toBe(200)
    const cookie = ok.headers.get('set-cookie')!.split(';')[0]!
    expect((await fetch(daemon.url + '/v1/me', { headers: { cookie } })).status).toBe(200)

    await daemon.close()
    daemon = await startDaemon({ home, port: 0 })

    // The former cookie is rejected and dropped, on normal routes and on the event stream alike.
    const rejected = await fetch(daemon.url + '/v1/me', { headers: { cookie } })
    expect(rejected.status).toBe(401)
    expect(rejected.headers.get('set-cookie')).toMatch(/codenix_session=;.*Max-Age=0/)
    expect((await fetch(daemon.url + '/v1/tasks', { headers: { cookie } })).status).toBe(401)
    expect((await fetch(`${daemon.url}/v1/tasks/${crypto.randomUUID()}/events`, { headers: { cookie } })).status).toBe(401)

    const fresh = (await call<{ code: string }>('POST', '/v1/pairing')).body
    const again = await fetch(daemon.url + '/v1/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: daemon.url },
      body: JSON.stringify(fresh),
    })
    expect(again.status).toBe(200)
    const newCookie = again.headers.get('set-cookie')!.split(';')[0]!
    expect((await fetch(daemon.url + '/v1/me', { headers: { cookie: newCookie } })).status).toBe(200)
  })
  it('stops accepting guesses after five wrong codes', async () => {
    const { body } = await call<{ code: string }>('POST', '/v1/pairing')
    for (let i = 0; i < 5; i++) expect((await call('POST', '/v1/session', { code: 'AAAA-AAAA' })).status).toBe(401)
    expect((await call('POST', '/v1/session', { code: body.code })).status).toBe(401)
  })
})

describe('tasks', () => {
  it('pins the baseline and hides credential files from the preview', async () => {
    const { ws, task } = await newTask()
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    expect(task).toMatchObject({ baseSha: head, branch: 'main', mode: 'assisted' })
    const preview = await call('POST', `/v1/workspaces/${ws.id}/preview`, { scope: [] })
    expect(preview.body).toEqual({ count: 1, files: ['src/cart.ts'], withheld: 1 })
  })
  it('rejects unsafe or unsupported input with a useful code', async () => {
    const { ws } = await newTask()
    const cases: [object, string][] = [
      [{ scope: ['../x'] }, 'bad_scope'],
      [{ scope: [':!x'] }, 'bad_scope'],
      [{ scope: ['none/**'] }, 'empty_scope'],
      [{ base: '--all' }, 'unknown_base'],
      [{ mode: 'automatic' }, 'invalid_input'],
      [{ criteria: [] }, 'invalid_input'],
    ]
    for (const [extra, code] of cases) {
      const res = await call<{ error: { code: string } }>('POST', '/v1/tasks', {
        workspaceId: ws.id, objective: 'Goal', criteria: ['One thing'], ...extra,
      })
      expect([res.status, res.body.error.code]).toEqual([422, code])
    }
    expect((await call('POST', '/v1/workspaces', { path: dir })).status).toBe(422)
  })
  it('plays the sample without touching real tasks', async () => {
    const { task } = await newTask()
    const { body } = await call<{ taskId: string }>('POST', '/v1/replays', { intervalMs: 0 })
    const detail = (await call<TaskDetail>('GET', `/v1/tasks/${body.taskId}`)).body
    expect(detail.task.replay).toBe(true)
    expect(detail.sessions[0]).toMatchObject({
      agent: 'replay',
      stats: { toolCalls: 7, failed: 4, lastTests: { passed: 11, failed: 1, total: 12 } },
    })
    expect(await events(task)).toHaveLength(0)
  })
  it('allows one daemon per data directory', async () => {
    await expect(startDaemon({ home, port: 0 })).rejects.toThrow('already running')
  })
})
