// Measures PRD section 6 targets against a running daemon with a throwaway data directory.
// Run "pnpm build" first. Prints JSON; it does not judge the result.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir, version } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'codenix-measure-'))
const env = { ...process.env, CODENIX_HOME: join(dir, 'home') }
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, stdio: 'ignore' })
writeFileSync(join(dir, 'a.txt'), 'a')
git('init'); git('add', 'a.txt'); git('commit', '-m', 'a')

const daemon = spawn(process.execPath, [resolve('apps/cli/dist/codenix.mjs'), 'daemon', '--port', '0'], { env })
const url = await new Promise((ok) => daemon.stdout.on('data', (d) => { const m = /http:\S+/.exec(d); if (m) ok(m[0]) }))
const token = (name) => readFileSync(join(env.CODENIX_HOME, name), 'utf8')
const post = (path, body, cred = 'api.token') =>
  fetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${token(cred)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())
const stats = (list) => {
  const s = [...list].sort((a, b) => a - b)
  const at = (p) => Number(s[Math.ceil(p * s.length) - 1].toFixed(1))
  return { n: s.length, p50: at(0.5), p95: at(0.95), max: at(1) }
}
const run = (args, input) => new Promise((ok) => {
  const t = performance.now()
  const c = spawn(process.execPath, args, { env })
  c.on('close', () => ok(performance.now() - t))
  c.stdin.end(input)
})

try {
  const ws = await post('/v1/workspaces', { path: dir })
  const task = await post('/v1/tasks', { workspaceId: ws.id, objective: 'Measure', criteria: ['None needed'] })
  const bridge = resolve('apps/cli/dist/codenix-hook.mjs')
  const hook = [], bare = []
  for (let i = 0; i < 100; i++) {
    const input = JSON.stringify({ session_id: 'm', cwd: dir, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: `h${i}`, tool_input: { command: 'ls' }, tool_response: { stdout: 'a.txt' } })
    hook.push(await run([bridge, 'claude'], input))
    bare.push(await run(['-e', '0'], ''))
  }

  // Receipt to delivery on the stream. Browser rendering is not included.
  const received = new Map()
  const abort = new AbortController()
  const res = await fetch(`${url}/v1/tasks/${task.id}/events?after=101`, { headers: { authorization: `Bearer ${token('api.token')}` }, signal: abort.signal })
  const reading = (async () => {
    let buffer = ''
    for await (const chunk of res.body) {
      buffer += Buffer.from(chunk)
      const frames = buffer.split('\n\n')
      buffer = frames.pop()
      for (const f of frames) if (f.includes('event: activity')) { const e = JSON.parse(/^data: (.+)$/m.exec(f)[1]); received.set(e.sourceKey, performance.now()) }
      if (received.size >= 500) return
    }
  })()
  const sent = new Map()
  for (let i = 0; i < 500; i++) {
    sent.set(`f${i}`, performance.now())
    await post('/v1/hooks/claude', { v: 1, sourceKey: `f${i}`, weakKey: false, hostSessionId: 'm', cwd: dir, observation: { kind: 'stop', paths: [] } }, 'bridge.token')
  }
  await reading
  abort.abort()
  console.log(JSON.stringify({
    platform: `${process.platform} ${version()}`, node: process.version, cpu: cpus()[0].model,
    hookProcessMs: stats(hook), bareNodeProcessMs: stats(bare),
    receiptToStreamMs: stats([...sent].map(([k, t]) => received.get(k) - t)),
  }, null, 2))
} finally {
  daemon.kill()
  await new Promise((ok) => daemon.once('close', ok))
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
