import type { Observation } from '@codenix/contracts'
import { isObject, readHeader, sanitizeCommand, sanitizeOutput, str, toolPaths, unrecognized, withOutput } from './shared'
import type { Adapter, ParseContext, Parsed } from './types'

const SHELLS = new Set(['Bash', 'PowerShell'])
const EDITORS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const EVENTS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop'] as const

export const claude: Adapter = {
  agent: 'claude',
  label: 'Claude Code',
  // The personal, per-project file: our entries contain machine-specific paths.
  configPath: '.claude/settings.local.json',
  events: EVENTS,
  capabilities: () => ({
    observe: [...EVENTS],
    failureDetail: 'exit-code',
    startupContext: true,
    stopContinuation: true,
    evidence: 'live-capture',
    setupNote: 'Claude Code normally picks up hook changes on its own. The project folder must be trusted.',
  }),
  // Exec form: no shell, so spaces in paths are safe on every platform.
  handler: (node, bridge, args) => ({ type: 'command', command: node, args: [bridge, 'claude', ...args], timeout: 5 }),
  parse,
  // Documented SessionStart contract: stdout JSON with hookSpecificOutput.additionalContext.
  startupResponse: (brief) => ({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: clampBrief(brief) } }),
}

const BRIEF_CONTEXT_LIMIT = 60_000

function clampBrief(brief: string): string {
  if (brief.length <= BRIEF_CONTEXT_LIMIT) return brief
  const rest = brief.length - BRIEF_CONTEXT_LIMIT
  return `${brief.slice(0, BRIEF_CONTEXT_LIMIT)}\n[handoff brief truncated: ${rest} more characters are on the Handoff page and in handoff.md]`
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
  // One prompt can stop more than once when a hook continues it, so Stop has no stable key.
  // The host sets stop_hook_active once a hook already continued the turn: never block again then.
  if (event === 'Stop') return done({ kind: 'stop', paths: [], ...(raw.stop_hook_active === true ? { note: 'stop_hook_active: this stop was already continued once.' } : {}) })
  if (event !== 'PreToolUse' && event !== 'PostToolUse' && event !== 'PostToolUseFailure') return unrecognized(event)

  const tool = str(raw.tool_name)
  if (!tool) return { ok: false, diagnostic: `${event} arrived without tool_name.` }
  const toolInput = isObject(raw.tool_input) ? raw.tool_input : {}
  const useId = str(raw.tool_use_id)
  const phase = event === 'PreToolUse' ? 'start' : 'end'
  const key = useId ? `${useId}:${phase}` : undefined
  const isShell = SHELLS.has(tool)
  const command = isShell ? (str(toolInput.command) ?? '') : ''
  const base: Observation = {
    kind: phase === 'start' ? 'tool.start' : 'tool.end',
    tool: tool.slice(0, 200),
    operation: isShell ? sanitizeCommand(command, ctx) : tool.slice(0, 200),
    paths: toolPaths(toolInput),
  }
  if (event === 'PreToolUse') return done(base, key)

  if (event === 'PostToolUseFailure') {
    const error = str(raw.error) ?? ''
    if (raw.is_interrupt === true) return done({ ...base, outcome: 'cancelled' }, key)
    // Only shells report an exit status, always as the first line.
    const exit = isShell ? /^Exit code (\d+)/.exec(error) : null
    const failed: Observation = { ...base, outcome: 'failed', ...(exit ? { exitCode: Number(exit[1]) } : {}) }
    return done(withOutput(failed, sanitizeOutput(command || base.paths.join(' '), error, ctx), true), key)
  }

  if (EDITORS.has(tool)) return done({ ...base, kind: 'file.change', outcome: 'ok' }, key)
  if (!isShell) return done({ ...base, outcome: 'ok' }, key)

  const response = isObject(raw.tool_response) ? raw.tool_response : {}
  if (response.interrupted === true) return done({ ...base, outcome: 'cancelled' }, key)
  // A background launch succeeds immediately and says nothing about the command's result.
  if (toolInput.run_in_background === true || str(response.backgroundTaskId)) {
    return done({ ...base, outcome: 'unknown', note: 'Started in the background. Its result is not observed.' }, key)
  }
  const output = [str(response.stdout), str(response.stderr)].filter(Boolean).join('\n')
  return done(withOutput({ ...base, outcome: 'ok' }, sanitizeOutput(command, output, ctx), false), key)
}
