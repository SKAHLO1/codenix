import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { homePaths, type Store } from '@codenix/storage'

const sha = (s: string) => createHash('sha256').update(s).digest()
export const same = (a: string, b: string) => timingSafeEqual(sha(a), sha(b))

/** Creates the data directory readable only by this user. */
export function secureHome(home: string) {
  const fresh = !existsSync(home)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (fresh && process.platform === 'win32') {
    // POSIX modes do nothing on NTFS: drop inherited access and grant the current user only.
    execFileSync('icacls', [home, '/inheritance:r', '/grant:r', `${userInfo().username}:(OI)(CI)F`], { stdio: 'ignore', windowsHide: true })
  }
  const paths = homePaths(home)
  mkdirSync(paths.gaps, { recursive: true, mode: 0o700 })
  return { api: token(paths.apiToken), bridge: token(paths.bridgeToken) }
}

function token(path: string): string {
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  const value = randomBytes(32).toString('hex')
  writeFileSync(path, value, { mode: 0o600, flag: 'wx' })
  return value
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const CODE_TTL = 5 * 60_000
const SESSION_TTL = 7 * 24 * 3600_000
const MAX_ATTEMPTS = 5

/** Browser sign-in: a one-time code typed by the developer, so no credential ever sits in a URL. */
export class Pairing {
  private current: { code: string; expires: number; attempts: number } | undefined
  constructor(private readonly store: Store) {}

  issue() {
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
    const expires = Date.now() + CODE_TTL
    this.current = { code, expires, attempts: 0 }
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: new Date(expires).toISOString() }
  }

  /** Returns a new browser session token, or undefined for a wrong, used or expired code. */
  redeem(input: string): { token: string; maxAge: number } | undefined {
    const pending = this.current
    if (!pending || pending.expires < Date.now() || pending.attempts >= MAX_ATTEMPTS) return undefined
    pending.attempts++
    if (!same(input.toUpperCase().replace(/[^A-Z0-9]/g, ''), pending.code)) return undefined
    this.current = undefined
    const token = randomBytes(32).toString('hex')
    this.store.addBrowserSession(hashToken(token), new Date(Date.now() + SESSION_TTL).toISOString())
    return { token, maxAge: SESSION_TTL / 1000 }
  }
}

export const hashToken = (token: string) => sha(token).toString('hex')
export const csrfFor = (token: string) => sha('csrf:' + token).toString('hex')
