import type { Observation } from '@codenix/contracts'
import { isObject, patchPaths, readHeader, sanitizeCommand, sanitizeOutput, str, toolPaths, unrecognized, withOutput } from './shared'
import type { Adapter, ParseContext, Parsed } from './types'

const EVENTS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'] as const

/**
 * Checked against Codex CLI 0.179.0 (tests/traces/codex-0.179.0-basic.json). Shell
 * tool_response is the bare output string with no exit status, so shell results are
 * "unknown", never success or failure. apply_patch responses start with "Exit code: N".
 */
export const codex: Adapter = {
  agent: 'codex',
  label: 'Codex CLI',
  configPath: '.codex/hooks.json',
  events: EVENTS,
  capabilities: () => ({
    observe: [...EVENTS],
    failureDetail: 'unverified',
    // SessionStart output is not consumed by Codex CLI 0.179 until proven; the brief arrives via the visible start event.
    startupContext: false,
    // Untested against the real CLI: no Stop continuation is sent to Codex until it is verified.
    stopContinuation: false,
    evidence: 'live-capture',
    setupNote:
      'Codex ignores .codex/hooks.json until you trust this project, then skips new hooks until you review them. Open the project in Codex, accept the trust prompt, and run /hooks to review the Codenix entries. Shell results carry no exit code: run tests through "codenix wrap" so failures are observed.',
  }),
  // Codex takes one command string and does not document which shell runs it on Windows.
  // A bare "node" followed by quoted arguments is valid in cmd, PowerShell and POSIX shells.
  handler: (_node, bridge, args) => ({
    type: 'command',
    command: ['node', ...[bridge, 'codex', ...args].map((a) => `"${a}"`)].join(' '),
    timeout: 5,
  }),
  parse,
}

function parse(input: unknown, ctx: ParseContext = {}): Parsed {
  const header = readHeader(input)
  if ('diagnostic' in header) return { ok: false, ...header }
  const { raw, event, sessionId, cwd } = header
  const done = (observation: Observation, sourceKey?: string): Parsed => ({
    ok: true,
    hostSessionId: sessionId,
    cwd,
    ...(sourceKey ? { sourceKey } : {}),
    observation,
  })

  if (event === 'SessionStart') return done({ kind: 'start', paths: [], note: (str(raw.source) ?? 'startup').slice(0, 100) })
  if (event === 'Stop') return done({ kind: 'stop', paths: [] })
  if (event !== 'PreToolUse' && event !== 'PostToolUse') return unrecognized(event)

  const tool = str(raw.tool_name)
  if (!tool) return { ok: false, diagnostic: `${event} arrived without tool_name.` }
  const toolInput = isObject(raw.tool_input) ? raw.tool_input : {}
  const useId = str(raw.tool_use_id)
  const phase = event === 'PreToolUse' ? 'start' : 'end'
  const key = useId ? `${str(raw.turn_id) ?? '-'}:${useId}:${phase}` : undefined
  const command = str(toolInput.command) ?? ''
  const isPatch = tool === 'apply_patch' || command.startsWith('*** Begin Patch')
  const isShell = !isPatch && command !== ''
  const base: Observation = {
    kind: phase === 'start' ? 'tool.start' : 'tool.end',
    tool: tool.slice(0, 200),
    operation: isShell ? sanitizeCommand(command, ctx) : tool.slice(0, 200),
    paths: isPatch ? patchPaths(command) : toolPaths(toolInput),
  }
  if (event === 'PreToolUse') return done(base, key)

  const { exitCode, output } = readResponse(raw.tool_response)
  const outcome = exitCode === undefined ? 'unknown' : exitCode === 0 ? 'ok' : 'failed'
  const ended: Observation = {
    ...base,
    kind: isPatch && outcome === 'ok' ? 'file.change' : base.kind,
    outcome,
    ...(exitCode === undefined ? {} : { exitCode }),
  }
  // Non-shell output can be file contents, so only shell output is ever excerpted.
  if (!isShell) return done(ended, key)
  return done(withOutput(ended, sanitizeOutput(command, output, ctx), outcome === 'failed'), key)
}

function readResponse(response: unknown): { exitCode?: number; output: string } {
  if (typeof response === 'string') {
    const exit = /^(?:Exit code:|Process exited with code) (-?\d+)/m.exec(response.slice(0, 500))
    return { ...(exit ? { exitCode: Number(exit[1]) } : {}), output: response }
  }
  if (!isObject(response)) return { output: '' }
  const meta = isObject(response.metadata) ? response.metadata : {}
  const code = [response.exit_code, meta.exit_code].find((v) => Number.isInteger(v)) as number | undefined
  const output = str(response.output) ?? [str(response.stdout), str(response.stderr)].filter(Boolean).join('\n')
  return { ...(code === undefined ? {} : { exitCode: code }), output }
}
