import { stripAnsi } from './excerpt'

/** Tools that only look at state. A failed Read or a repeated `ls` is not a stuck agent. */
const READ_ONLY_TOOLS = new Set([
  'read', 'glob', 'grep', 'ls', 'notebookread', 'webfetch', 'websearch', 'todoread', 'taskget', 'listdirectory',
])

/** Commands that only observe. Polling with these is intentional, never a repeated failure. */
const READ_ONLY_EXECUTABLES = new Set([
  'ls', 'dir', 'pwd', 'cat', 'head', 'tail', 'less', 'more', 'echo', 'printf', 'sleep', 'ps', 'pgrep', 'top',
  'tasklist', 'which', 'where', 'whoami', 'date', 'env', 'printenv', 'stat', 'file', 'wc', 'du', 'df', 'true',
  'false', 'test', '[', 'find', 'grep', 'rg', 'ack', 'tree', 'realpath', 'dirname', 'basename', 'type',
])
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'describe', 'blame'])

const RUNNERS = new Set(['npx', 'pnpx', 'pnpm', 'npm', 'yarn', 'bun', 'corepack'])
const SUBCOMMAND_TOOLS = new Set(['git', 'docker', 'cargo', 'go', 'kubectl', 'gh', 'vitest', 'jest', 'pytest', 'tsc', 'eslint', 'prettier', 'prisma', 'dotnet'])

/** Flags whose value changes what is being tested, so two runs that differ are not the same action. */
const MEANINGFUL_FLAGS = new Set(['-t', '--testnamepattern', '--grep', '-k', '--filter', '--project', '--run', '-u', '--update', '--testpathpattern'])
/** Flags that carry a value we must skip, but which do not change the meaning of the action. */
const NOISE_WITH_VALUE = new Set(['--reporter', '-r', '--outputfile', '--config', '-c', '--root', '--dir', '--maxworkers', '--pool', '--environment', '-m', '--message'])
const NOISE_FLAGS = new Set(['--color', '--no-color', '--silent', '--verbose', '--ci', '--watch', '--bail', '--coverage', '--passwithnotests', '--logheapusage', '--isolate', '--no-cache', '--reporter'])

export type NormalizedOperation = {
  /** Canonical text used for signatures and display, for example `vitest run test/cart.test.ts`. */
  text: string
  executable: string
  subcommand: string | null
  targets: string[]
  flags: string[]
  /** True for reads, status checks and other intentional polling that must never count as a failure. */
  ignored: boolean
}

function tokenize(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") quote = ch
    else if (/\s/.test(ch)) {
      if (current) tokens.push(current)
      current = ''
    } else current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

const baseName = (token: string) =>
  token.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')

const cleanTarget = (token: string) => token.replace(/\\/g, '/').replace(/^\.\//, '').replace(/(\.(?:[cm]?[jt]sx?|py|rs|go)):\d+(?::\d+)?$/, '$1')

/**
 * Reduces a command line to the parts that identify the action: executable, subcommand,
 * targets and meaningful flags. Pure; it never runs anything.
 */
export function normalizeOperation(operation: string): NormalizedOperation {
  let tokens = tokenize(operation.trim())
  // Leading environment assignments (`FOO=bar cmd`) do not change the action.
  while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens = tokens.slice(1)
  if (!tokens.length) return { text: '', executable: '', subcommand: null, targets: [], flags: [], ignored: true }

  let executable = baseName(tokens[0]!)
  let rest = tokens.slice(1)

  // Unwrap package runners: `pnpm vitest run x` is the same action as `npx vitest run x`.
  let guard = 0
  while (RUNNERS.has(executable) && rest.length && guard++ < 4) {
    let i = 0
    while (i < rest.length && rest[i]!.startsWith('-')) {
      // Skip a flag and its value when the runner uses `--flag value`.
      i += rest[i]!.includes('=') ? 1 : 2
    }
    const next = rest[i]
    if (!next) return finish(executable, null, rest)
    if (next === 'run' || next === 'exec' || next === 'dlx' || next === 'x') {
      // `pnpm run test` runs a package script; `pnpm exec tsc` runs a binary.
      const after = rest[i + 1]
      if (next === 'run') return finish(executable, 'run ' + (after ? baseName(after) : ''), rest.slice(i + 2))
      if (!after) return finish(executable, next, [])
      executable = baseName(after)
      rest = rest.slice(i + 2)
      continue
    }
    if (next === 'test' || next === 'start' || next === 'build' || next === 'install') return finish(executable, next, rest.slice(i + 1))
    executable = baseName(next)
    rest = rest.slice(i + 1)
  }

  let subcommand: string | null = null
  if (SUBCOMMAND_TOOLS.has(executable)) {
    const index = rest.findIndex((t) => !t.startsWith('-'))
    if (index >= 0 && /^[a-z][\w:-]*$/i.test(rest[index]!) && !/\.\w+$/.test(rest[index]!)) {
      subcommand = rest[index]!.toLowerCase()
      rest = [...rest.slice(0, index), ...rest.slice(index + 1)]
    }
  }
  return finish(executable, subcommand, rest)
}

function finish(executable: string, subcommand: string | null, rest: string[]): NormalizedOperation {
  const flags: string[] = []
  const targets: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    if (token.startsWith('-')) {
      const eq = token.indexOf('=')
      const name = (eq > 0 ? token.slice(0, eq) : token).toLowerCase()
      const inline = eq > 0 ? token.slice(eq + 1) : undefined
      if (MEANINGFUL_FLAGS.has(name)) {
        const value = inline ?? (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith('-') ? rest[++i] : undefined)
        flags.push(value === undefined ? name : `${name} ${value}`)
      } else if (NOISE_WITH_VALUE.has(name) && inline === undefined) i++
      else if (!NOISE_FLAGS.has(name) && inline !== undefined) flags.push(`${name}=${inline}`)
      continue
    }
    targets.push(cleanTarget(token))
  }
  const sortedTargets = [...new Set(targets)].sort().slice(0, 5)
  const sortedFlags = [...new Set(flags)].sort().slice(0, 5)
  const text = [executable, subcommand, ...sortedTargets, ...sortedFlags].filter(Boolean).join(' ')
  const ignored =
    READ_ONLY_TOOLS.has(executable) ||
    READ_ONLY_EXECUTABLES.has(executable) ||
    (executable === 'git' && subcommand !== null && READ_ONLY_GIT.has(subcommand)) ||
    (rest.length === 1 && /^-[vV]$|^--version$/.test(rest[0]!))
  return { text, executable, subcommand, targets: sortedTargets, flags: sortedFlags, ignored }
}

/**
 * Normalized error text for signatures. Strips what changes between identical failures
 * (colors, timestamps, durations, temp paths, stack locations) and keeps the error category,
 * assertion values and target file names.
 */
export function normalizeError(text: string): string {
  let s = stripAnsi(text).replace(/\r\n/g, '\n')
  s = s.replace(/[A-Za-z]:\\[^\s:'"]*\\Temp\\[^\s:'"]+/gi, '<tmp>')
  s = s.replace(/[A-Za-z]:\\[^\s:'"]*\\AppData\\Local\\Temp\\[^\s:'"]+/gi, '<tmp>')
  s = s.replace(/(?:^|\s)\/tmp\/[^\s:'"]+/g, ' <tmp>')
  s = s.replace(/file:\/\/\/[^\s)]+/g, '<file>')
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<time>')
  // A bracketed clock prefix like `[10:01:02]` is pure noise; drop it whole.
  s = s.replace(/\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/g, '')
  s = s.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<time>')
  s = s.replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|secs|seconds?)\b/gi, '<dur>')
  // Stack locations move between runs; keep the file, drop the line and column.
  s = s.replace(/(\bat\s+[^\n]*?):\d+:\d+/g, '$1:<loc>')
  s = s.replace(/(\.(?:[cm]?[jt]sx?|py|rs|go)):\d+(?::\d+)?/g, '$1:<loc>')
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
  return s.toLowerCase()
}

/** Short readable error for display: the headline plus the first assertion or error line. */
export function summarizeError(text: string): string {
  const lines = stripAnsi(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  if (!lines.length) return 'No error output was recorded.'
  const first = lines[0]!
  const detail = lines.find((l, i) => i > 0 && /assertion|error|expected|received|fail/i.test(l))
  const summary = detail ? `${first} — ${detail}` : first
  return summary.length > 240 ? summary.slice(0, 239) + '…' : summary
}
