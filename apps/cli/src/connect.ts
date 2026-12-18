import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { adapters, BRIDGE_FILE, ConfigError, diffLines, installConfig, isInstalled, removeConfig } from '@codenix/adapters'
import { HostAgent } from '@codenix/contracts'
import { dataDir, homePaths } from '@codenix/storage/home'
import { CliError } from './client'

export function repoRoot(path: string): string {
  try {
    return resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: path, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim())
  } catch {
    throw new CliError(`${path} is not inside a local Git repository.`)
  }
}

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.codenix-tmp', text)
  renameSync(file + '.codenix-tmp', file)
}

function backup(file: string, text: string): string {
  const dir = homePaths(dataDir()).backups
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const copy = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${file.split(/[\\/]/).slice(-3).join('_')}`)
  writeFileSync(copy, text, { mode: 0o600 })
  return copy
}

/** True when committing is possible, which would share this machine's paths. */
function wouldBeCommitted(root: string, file: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: root, stdio: 'ignore', windowsHide: true })
    return false
  } catch {
    return true
  }
}

function target(name: string | undefined, repo: string) {
  const agent = HostAgent.safeParse(name)
  if (!agent.success) throw new CliError('Choose an agent: claude or codex.')
  const adapter = adapters[agent.data]
  const root = repoRoot(repo)
  return { adapter, root, file: join(root, adapter.configPath) }
}

function guard<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    throw error instanceof ConfigError ? new CliError(error.message) : error
  }
}

export function connect(name: string | undefined, repo: string, apply: boolean) {
  const { adapter, root, file } = target(name, repo)
  const bridge = join(dirname(fileURLToPath(import.meta.url)), BRIDGE_FILE)
  if (!existsSync(bridge)) throw new CliError('The hook bridge is missing from this install. Reinstall codenix, or run "pnpm build" in the repository.', 3)
  const before = read(file)
  // Pin a custom data directory, because the agent may not inherit this shell's environment.
  const args = process.env.CODENIX_HOME ? ['--home', resolve(process.env.CODENIX_HOME)] : []
  const after = guard(() => installConfig(adapter, before, process.execPath, bridge, args))
  const changed = before !== after
  const saved = apply && changed && before !== null ? backup(file, before) : null
  if (apply && changed) write(file, after)
  return {
    agent: adapter.agent, file, changed, applied: apply && changed, backup: saved,
    diff: changed ? diffLines(before ?? '', after) : '',
    note: adapter.capabilities().setupNote,
    unverified: adapter.capabilities().evidence === 'documentation',
    commitWarning: wouldBeCommitted(root, adapter.configPath),
  }
}

export function disconnect(name: string | undefined, repo: string) {
  const { adapter, file } = target(name, repo)
  const before = read(file)
  if (before === null || !guard(() => isInstalled(before))) return { agent: adapter.agent, file, removed: false, backup: null }
  const saved = backup(file, before)
  const after = removeConfig(before)
  if (after === null) rmSync(file)
  else write(file, after)
  return { agent: adapter.agent, file, removed: true, backup: saved }
}

export function connectionState(root: string) {
  return Object.values(adapters).map((a) => {
    const text = read(join(root, a.configPath))
    try {
      return { agent: a.agent, label: a.label, installed: text !== null && isInstalled(text) }
    } catch {
      return { agent: a.agent, label: a.label, installed: false }
    }
  })
}
