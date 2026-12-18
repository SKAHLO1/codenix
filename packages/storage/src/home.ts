import { homedir } from 'node:os'
import { join } from 'node:path'

/** Per-user data directory. Never inside a repository. */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODENIX_HOME) return env.CODENIX_HOME
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Codenix')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Codenix')
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'codenix')
}

export const homePaths = (home: string) => ({
  db: join(home, 'codenix.db'),
  apiToken: join(home, 'api.token'),
  bridgeToken: join(home, 'bridge.token'),
  daemon: join(home, 'daemon.json'),
  gaps: join(home, 'gaps'),
  backups: join(home, 'backups'),
})

export type DaemonInfo = { port: number; pid: number; startedAt: string }
/** Left by the bridge when the daemon could not be reached. Holds no command or output text. */
export type GapFile = { v: 1; agent: string; hostSessionId: string; cwd: string; at: string; reason: string }
