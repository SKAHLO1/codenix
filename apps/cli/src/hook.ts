// Runs once per agent hook. It must be quick, never print to stdout, and always exit 0:
// a Codenix fault must not change what the agent does.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { adapters } from '@codenix/adapters'
import type { HookEnvelope, HostAgent } from '@codenix/contracts'
import { dataDir, homePaths, type DaemonInfo, type GapFile } from '@codenix/storage/home'

const MAX_INPUT = 1024 * 1024
const MAX_GAP_FILES = 1000
const ATTEMPT_MS = 800

const agent = process.argv[2] as HostAgent
const homeFlag = process.argv.indexOf('--home')
const paths = homePaths(homeFlag > 0 ? process.argv[homeFlag + 1]! : dataDir())

class Oversized extends Error {}

async function readInput(): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size <= MAX_INPUT) chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (size > MAX_INPUT) throw Object.assign(new Oversized(), { head: text })
  return text
}

/** Returns the host-specific response (a Stop continuation), when the daemon sent one. */
function post(port: number, token: string, envelope: HookEnvelope): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(envelope)
    const req = request(
      {
        host: '127.0.0.1', port, path: `/v1/hooks/${agent}`, method: 'POST', agent: false, timeout: ATTEMPT_MS,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          if (text.length < 64 * 1024) text += chunk
        })
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`the daemon answered ${res.statusCode}`))
          try {
            const parsed = JSON.parse(text) as { response?: unknown }
            const response = parsed && typeof parsed.response === 'object' && parsed.response !== null ? (parsed.response as Record<string, unknown>) : undefined
            resolve(response)
          } catch {
            resolve(undefined)
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('the daemon did not answer in time')))
    req.on('error', reject)
    req.end(body)
  })
}

function leaveGap(hostSessionId: string, cwd: string, reason: string) {
  mkdirSync(paths.gaps, { recursive: true })
  if (readdirSync(paths.gaps).length >= MAX_GAP_FILES) return
  const gap: GapFile = { v: 1, agent, hostSessionId, cwd, at: new Date().toISOString(), reason }
  const file = join(paths.gaps, `${Date.now()}-${randomUUID()}.json`)
  writeFileSync(file + '.tmp', JSON.stringify(gap), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

async function main() {
  const adapter = adapters[agent]
  if (!adapter) return
  let input: string
  try {
    input = await readInput()
  } catch (error) {
    // The header fields come first, so an oversized event can still be attributed.
    const head = (error as { head?: string }).head ?? ''
    const field = (name: string) => {
      const match = new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*")`).exec(head.slice(0, 8192))
      return match ? (JSON.parse(match[1]!) as string) : undefined
    }
    const id = field('session_id')
    const cwd = field('cwd')
    if (id && cwd) leaveGap(id, cwd, 'the hook input was larger than 1 MiB')
    return
  }
  const parsed = adapter.parse(JSON.parse(input), { home: homedir() })
  if (!parsed.ok) {
    console.error(`codenix: ${parsed.diagnostic}`)
    return
  }
  // Generated once, then reused by the retry, so a slow first delivery is not counted twice.
  const envelope: HookEnvelope = {
    v: 1,
    sourceKey: parsed.sourceKey ?? randomUUID(),
    weakKey: !parsed.sourceKey,
    hostSessionId: parsed.hostSessionId,
    cwd: parsed.cwd,
    observation: parsed.observation,
  }
  let reason = 'the Codenix daemon was not running'
  try {
    const { port } = JSON.parse(readFileSync(paths.daemon, 'utf8')) as DaemonInfo
    const token = readFileSync(paths.bridgeToken, 'utf8').trim()
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await post(port, token, envelope)
        // The only thing this bridge ever prints to stdout is the host's own hook protocol.
        if (response) process.stdout.write(JSON.stringify(response) + '\n')
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') break
        reason = (error as Error).message
      }
    }
  } catch {
    // No daemon has run for this data directory.
  }
  leaveGap(parsed.hostSessionId, parsed.cwd, reason)
}

main().catch((error: Error) => console.error(`codenix: ${error.name} while handling a hook`))
