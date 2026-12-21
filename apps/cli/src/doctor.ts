import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { RUNNER_IMAGE } from '@codenix/runner'
import { dataDir } from '@codenix/storage/home'
import { daemonInfo } from './client'
import { connectionState, repoRoot } from './connect'

const run = promisify(execFile)
export type Check = { name: string; state: 'ok' | 'missing' | 'off'; detail: string; neededFor: string }

async function version(command: string, args: string[]): Promise<string | undefined> {
  try {
    // npm-installed CLIs are .cmd shims on Windows, which need a shell. Arguments are constants.
    const { stdout } = await run(command, args, { shell: process.platform === 'win32', timeout: 15_000, windowsHide: true })
    return stdout.trim().split('\n')[0]
  } catch {
    return undefined
  }
}

export async function doctor(repo: string): Promise<Check[]> {
  const [git, claude, codex, docker, engine] = await Promise.all([
    version('git', ['--version']),
    version('claude', ['--version']),
    version('codex', ['--version']),
    version('docker', ['--version']),
    version('docker', ['version', '--format', '{{.Server.Version}}']),
  ])
  const image = engine ? await version('docker', ['image', 'inspect', RUNNER_IMAGE, '--format', '{{.Id}}']) : undefined
  const tool = (name: string, found: string | undefined, neededFor: string): Check => ({
    name, state: found ? 'ok' : 'missing', detail: found ?? 'not found', neededFor,
  })
  const checks: Check[] = [
    { name: 'Node.js', state: 'ok', detail: process.version, neededFor: 'everything' },
    tool('Git', git, 'everything'),
    tool('Claude Code', claude, 'observing Claude Code'),
    tool('Codex CLI', codex, 'observing Codex'),
    docker && !engine
      ? { name: 'Docker', state: 'off', detail: 'installed, but the engine is not running', neededFor: 'verification and the runner image' }
      : tool('Docker', docker, 'verification and the runner image'),
    {
      name: 'Runner image',
      state: image ? 'ok' : engine ? 'missing' : 'off',
      detail: image ? `${RUNNER_IMAGE} (${image.slice(0, 12)})` : engine ? `not built; run "codenix runner build"` : 'needs the Docker engine',
      neededFor: 'verification',
    },
    {
      name: 'Fireworks key', neededFor: 'live suggestions (the labeled fixture provider is used when unset)',
      ...(process.env.FIREWORKS_API_KEY ? { state: 'ok', detail: 'set, not tested' } : { state: 'missing', detail: 'FIREWORKS_API_KEY is not set' }),
    },
  ]
  const info = daemonInfo()
  const alive = info && (await fetch(`http://127.0.0.1:${info.port}/v1/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false))
  checks.push({
    name: 'Daemon',
    state: alive ? 'ok' : 'off',
    detail: alive
      ? `port ${info.port}, started ${info.startedAt}, data ${dataDir()}`
      : info ? `recorded port ${info.port} is not answering (data ${dataDir()})` : `not running (data ${dataDir()})`,
    neededFor: 'everything',
  })
  try {
    for (const c of connectionState(repoRoot(repo))) {
      checks.push({ name: `${c.label} hooks`, state: c.installed ? 'ok' : 'off', detail: c.installed ? 'installed here' : 'not installed here', neededFor: `observing ${c.label}` })
    }
  } catch {
    checks.push({ name: 'Repository', state: 'off', detail: 'this folder is not a Git repository', neededFor: 'starting a task' })
  }
  return checks
}
