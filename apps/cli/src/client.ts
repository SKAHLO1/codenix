import { readFileSync } from 'node:fs'
import type { ApiError } from '@codenix/contracts'
import { dataDir, homePaths, type DaemonInfo } from '@codenix/storage/home'

/** Stable exit codes: 0 ok, 1 failed or bad usage, 2 inconclusive, 3 unavailable. */
export class CliError extends Error {
  constructor(message: string, readonly exitCode = 1, readonly code = 'failed') {
    super(message)
  }
}

const notRunning = () => new CliError('Codenix is not running. Start it with "codenix daemon" in another terminal.', 3, 'daemon_unavailable')

export function daemonInfo(): DaemonInfo | undefined {
  try {
    return JSON.parse(readFileSync(homePaths(dataDir()).daemon, 'utf8')) as DaemonInfo
  } catch {
    return undefined
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const info = daemonInfo()
  if (!info) throw notRunning()
  const token = readFileSync(homePaths(dataDir()).apiToken, 'utf8').trim()
  let res: Response
  try {
    res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw notRunning()
  }
  if (res.status === 204) return undefined as T
  const data = await res.json()
  if (!res.ok) {
    const { error } = data as ApiError
    throw new CliError(error.message, res.status === 503 ? 3 : 1, error.code)
  }
  return data as T
}
