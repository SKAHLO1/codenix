import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

/** Tag built from packages/runner/image by `codenix runner build` (in the repository: `pnpm runner:image`). */
export const RUNNER_IMAGE = 'codenix-runner:0.1.0'
const MARK_BEGIN = '@@CODENIX_RESULT_BEGIN@@'
const MARK_END = '@@CODENIX_RESULT_END@@'
const MAX_OUTPUT = 4 * 1024 * 1024

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'todo'
export type TestCase = { file: string; name: string; status: TestStatus; failure?: string }

/**
 * passed / failed: Vitest ran and reported. timeout: the container was killed.
 * error: no trustworthy report (startup failure, crash, unreadable output).
 * unavailable: Docker or the image is missing. There is never an unsandboxed fallback.
 */
export type RunResult = {
  status: 'passed' | 'failed' | 'timeout' | 'error' | 'unavailable'
  reason?: string
  tests: TestCase[]
  durationMs: number
  image: string
  imageId?: string
  exitCode?: number | null
}

export type RunOptions = {
  /** Folder holding the snapshot. Mounted read-only. */
  snapshotDir: string
  /** Globs relative to the snapshot, e.g. ["test/cart.test.ts"]. */
  include?: string[]
  timeoutMs?: number
  testTimeoutMs?: number
  image?: string
  docker?: string
}

const exec = (file: string, args: string[], timeout = 15_000) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) =>
      done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }),
    )
  })

export async function runnerStatus(image = RUNNER_IMAGE, docker = 'docker'): Promise<{ ok: true; imageId: string } | { ok: false; reason: string }> {
  const engine = await exec(docker, ['version', '--format', '{{.Server.Version}}'])
  if (engine.code !== 0) return { ok: false, reason: 'Docker is not running or not installed.' }
  const found = await exec(docker, ['image', 'inspect', image, '--format', '{{.Id}}'])
  if (found.code !== 0) return { ok: false, reason: `The runner image ${image} is missing. Run "codenix runner build" (in the repository: "pnpm runner:image").` }
  return { ok: true, imageId: found.stdout.trim() }
}

/** The container settings from the implementation plan, section F06 step 4. */
export function dockerArgs(name: string, snapshotDir: string, image: string, env: Record<string, string>): string[] {
  return [
    'run', '--rm', '--name', name,
    '--network', 'none',
    '--read-only', '--tmpfs', '/tmp:rw,size=64m,mode=1777',
    '--user', '1000:1000',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '128', '--memory', '512m', '--memory-swap', '512m', '--cpus', '1',
    '-v', `${resolve(snapshotDir)}:/runner/work:ro`,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    image,
  ]
}

export async function runTests(options: RunOptions): Promise<RunResult> {
  const image = options.image ?? RUNNER_IMAGE
  const docker = options.docker ?? 'docker'
  const started = Date.now()
  const base = { tests: [], image }
  const ready = await runnerStatus(image, docker)
  if (!ready.ok) return { ...base, status: 'unavailable', reason: ready.reason, durationMs: Date.now() - started }

  const include = options.include ?? ['test/**/*.test.ts']
  if (include.some((g) => g.includes(',') || g.startsWith('/') || g.includes('..')))
    return { ...base, status: 'error', reason: 'Test paths must be relative to the snapshot.', durationMs: 0, imageId: ready.imageId }

  const name = `codenix-run-${randomUUID()}`
  const env = { CODENIX_INCLUDE: include.join(','), CODENIX_TEST_TIMEOUT_MS: String(options.testTimeoutMs ?? 10_000) }
  const child = spawn(docker, dockerArgs(name, options.snapshotDir, image, env), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (c: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += c.toString('utf8') })
  child.stderr.on('data', (c: Buffer) => { if (stderr.length < 64 * 1024) stderr += c.toString('utf8') })

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    // Killing the docker client alone can leave the container running, so remove it by name.
    void exec(docker, ['rm', '-f', name]).finally(() => child.kill())
  }, options.timeoutMs ?? 30_000)
  const exitCode = await new Promise<number | null>((done) => child.on('close', done))
  clearTimeout(timer)
  const durationMs = Date.now() - started
  const common = { image, imageId: ready.imageId, durationMs, exitCode }

  if (timedOut) {
    await exec(docker, ['rm', '-f', name])
    return { ...common, tests: [], status: 'timeout', reason: `Stopped after ${options.timeoutMs ?? 30_000} ms.` }
  }
  const report = readReport(stdout)
  if (!report.ok) return { ...common, tests: [], status: 'error', reason: lastLine(stderr) ?? report.reason }
  const tests = report.tests
  if (tests.length === 0) return { ...common, tests, status: 'error', reason: lastLine(stderr) ?? 'No tests ran.' }
  const failed = tests.some((t) => t.status === 'failed')
  // Vitest exits non-zero for a load error even when no assertion failed; that is not a pass.
  if (!failed && exitCode !== 0) return { ...common, tests, status: 'error', reason: lastLine(stderr) ?? `Vitest exited with ${exitCode}.` }
  return { ...common, tests, status: failed ? 'failed' : 'passed' }
}

const lastLine = (text: string) =>
  text.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter((l) => /error/i.test(l)).at(-1)?.slice(0, 300)

type VitestJson = {
  testResults?: { name?: string; message?: string; status?: string; assertionResults?: { fullName?: string; status?: string; failureMessages?: string[] }[] }[]
}

export function readReport(stdout: string): { ok: true; tests: TestCase[] } | { ok: false; reason: string } {
  const begin = stdout.indexOf(MARK_BEGIN)
  const end = stdout.indexOf(MARK_END, begin)
  if (begin < 0 || end < 0) return { ok: false, reason: 'The runner printed no report.' }
  let json: VitestJson & { missing?: boolean }
  try {
    json = JSON.parse(stdout.slice(begin + MARK_BEGIN.length, end))
  } catch {
    return { ok: false, reason: 'The runner report was not valid JSON.' }
  }
  if (json.missing || !Array.isArray(json.testResults)) return { ok: false, reason: 'Vitest did not start.' }
  const tests: TestCase[] = []
  for (const file of json.testResults) {
    const rel = (file.name ?? '').replace(/^\/runner\/work\//, '')
    // A file that failed to load has no assertions but is still a failure.
    if (!file.assertionResults?.length && file.status === 'failed')
      tests.push({ file: rel, name: '(file failed to load)', status: 'failed', failure: excerpt(file.message) })
    for (const a of file.assertionResults ?? []) {
      const status: TestStatus = a.status === 'passed' ? 'passed' : a.status === 'failed' ? 'failed' : a.status === 'todo' ? 'todo' : 'skipped'
      tests.push({ file: rel, name: (a.fullName ?? '').slice(0, 300), status, ...(status === 'failed' ? { failure: excerpt(a.failureMessages?.[0]) } : {}) })
    }
  }
  return { ok: true, tests }
}

const excerpt = (text?: string) => (text ?? '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 3).join('\n').slice(0, 500)
