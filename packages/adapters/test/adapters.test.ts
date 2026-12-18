import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Observation } from '@codenix/contracts'
import { adapters, type Parsed } from '../src'

const trace = JSON.parse(
  readFileSync(new URL('../../../tests/traces/claude-2.1.336-basic.json', import.meta.url), 'utf8'),
) as unknown[]
const seen = (p: Parsed) => {
  if (!p.ok) throw new Error(p.diagnostic)
  return p
}
const base = { session_id: 's', cwd: '/w' }

describe('Claude Code, from a captured 2.1.336 session', () => {
  const events = trace.map((raw) => seen(adapters.claude.parse(raw)))
  it('maps the whole session', () => {
    expect(events.map((e) => [e.observation.kind, e.observation.tool, e.observation.outcome])).toEqual([
      ['start', undefined, undefined],
      ['tool.start', 'Bash', undefined],
      ['tool.end', 'Bash', 'ok'],
      ['tool.start', 'Bash', undefined],
      ['tool.end', 'Bash', 'failed'],
      ['tool.start', 'Read', undefined],
      ['tool.end', 'Read', 'ok'],
      ['tool.start', 'Edit', undefined],
      ['file.change', 'Edit', 'ok'],
      ['stop', undefined, undefined],
    ])
  })
  it('reads the failed command and its exit status', () => {
    expect(events[4]!.observation).toMatchObject({
      operation: 'node fail.cjs',
      exitCode: 1,
      errorExcerpt: expect.stringContaining('expected 1 to be 0'),
    })
  })
  it('never forwards file contents, messages or the transcript path', () => {
    const sent = JSON.stringify(events)
    for (const text of ['goodbye', 'hello', 'session.jsonl', 'Step 1']) expect(sent).not.toContain(text)
  })
  it('gives each phase of a tool call its own stable key', () => {
    const keys = events.flatMap((e) => e.sourceKey ?? [])
    expect(keys).toHaveLength(8)
    expect(new Set(keys).size).toBe(8)
  })
  it('produces observations the daemon accepts', () => events.forEach((e) => Observation.parse(e.observation)))
})

describe('Claude Code edge cases', () => {
  const end = (extra: object) =>
    seen(adapters.claude.parse({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't', ...extra })).observation
  it('does not call a background launch a success', () =>
    expect(end({ tool_input: { command: 'pnpm dev', run_in_background: true }, tool_response: { stdout: '' } }).outcome).toBe('unknown'))
  it('treats an interruption as cancelled', () => {
    expect(end({ tool_input: { command: 'x' }, tool_response: { interrupted: true } }).outcome).toBe('cancelled')
    expect(
      end({ hook_event_name: 'PostToolUseFailure', tool_input: { command: 'x' }, error: 'Exit code 130', is_interrupt: true }).outcome,
    ).toBe('cancelled')
  })
  it('withholds output from commands that read credential files', () => {
    const o = end({ tool_input: { command: 'cat .env' }, tool_response: { stdout: 'DB_HOST=internal-name' } })
    expect(JSON.stringify(o)).not.toContain('internal-name')
  })
  it('ignores unknown events without repeating their content', () => {
    const p = adapters.claude.parse({ ...base, hook_event_name: 'Brand<New>', private: 'value' })
    expect(p).toEqual({ ok: false, diagnostic: 'Unrecognized hook event "Brand?New?" was ignored.' })
  })
  it.each([null, [], 'x', {}, { session_id: 1, cwd: 2 }])('rejects malformed input %j', (raw) =>
    expect(adapters.claude.parse(raw).ok).toBe(false),
  )
})

const codexTrace = JSON.parse(
  readFileSync(new URL('../../../tests/traces/codex-0.179.0-basic.json', import.meta.url), 'utf8'),
) as unknown[]

describe('Codex CLI, from a captured 0.179.0 session', () => {
  const events = codexTrace.map((raw) => seen(adapters.codex.parse(raw)))
  it('maps the whole session', () => {
    expect(events.map((e) => [e.observation.kind, e.observation.tool, e.observation.outcome])).toEqual([
      ['start', undefined, undefined],
      ['tool.start', 'Bash', undefined],
      ['tool.end', 'Bash', 'unknown'],
      ['tool.start', 'Bash', undefined],
      ['tool.end', 'Bash', 'unknown'],
      ['tool.start', 'apply_patch', undefined],
      ['file.change', 'apply_patch', 'ok'],
      ['stop', undefined, undefined],
    ])
  })
  it('does not call the failed command a success, because Codex sends no exit status for shell calls', () => {
    expect(events[4]!.observation).toMatchObject({ outcome: 'unknown', outputExcerpt: 'boom' })
    expect(events[4]!.observation.exitCode).toBeUndefined()
  })
  it('lists the patched file without its contents', () => {
    expect(events[6]!.observation.paths).toEqual(['notes.txt'])
    expect(JSON.stringify(events)).not.toContain('captured')
  })
  it('never forwards the transcript path or the last message', () => {
    const sent = JSON.stringify(events)
    for (const text of ['session.jsonl', 'last_assistant_message']) expect(sent).not.toContain(text)
  })
  it('gives each phase of a tool call its own stable key', () => {
    const keys = events.flatMap((e) => e.sourceKey ?? [])
    expect(keys).toHaveLength(6)
    expect(new Set(keys).size).toBe(6)
  })
  it('produces observations the daemon accepts', () => events.forEach((e) => Observation.parse(e.observation)))
})

// Documentation-derived edge cases. These do not count as native integration evidence.
describe('Codex CLI, from documentation', () => {
  const end = (response: unknown, command = 'pnpm test') =>
    seen(
      adapters.codex.parse({
        ...base, turn_id: 'u', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't',
        tool_input: { command }, tool_response: response,
      }),
    )
  it('reports unknown when no exit status is recognizable', () => {
    expect(end('all good').observation.outcome).toBe('unknown')
    expect(end({ output: 'error: broken' }).observation).toMatchObject({ outcome: 'unknown', outputExcerpt: 'error: broken' })
  })
  it('uses an explicit exit status when present', () => {
    expect(end({ exit_code: 1, stderr: 'boom' }).observation).toMatchObject({ outcome: 'failed', exitCode: 1, errorExcerpt: 'boom' })
    expect(end('Exit code: 0\nfine').observation.outcome).toBe('ok')
  })
  it('keys by turn and tool call', () => expect(end('').sourceKey).toBe('u:t:end'))
  it('lists patched files without the patch body', () => {
    const patch = '*** Begin Patch\n*** Update File: src/cart.ts\n-private line\n*** Add File: src/b.ts\n*** End Patch'
    const o = end({ exit_code: 0 }, patch).observation
    expect(o).toMatchObject({ kind: 'file.change', paths: ['src/cart.ts', 'src/b.ts'] })
    expect(JSON.stringify(o)).not.toContain('private line')
  })
})

describe('SessionStart startup context', () => {
  it('shapes the Claude Code startup response with the brief as additionalContext', () => {
    expect(adapters.claude.capabilities().startupContext).toBe(true)
    expect(adapters.claude.startupResponse?.('# Codenix handoff brief\nDo the thing')).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '# Codenix handoff brief\nDo the thing' },
    })
  })
  it('clamps an oversized brief with a visible marker', () => {
    const brief = 'x'.repeat(64 * 1024)
    const out = adapters.claude.startupResponse?.(brief) as { hookSpecificOutput: { additionalContext: string } }
    const text = out.hookSpecificOutput.additionalContext
    expect(text.length).toBeLessThan(61_000)
    expect(text).toContain('handoff brief truncated')
  })
  it('leaves Codex without a startup response until its SessionStart contract is verified', () => {
    expect(adapters.codex.capabilities().startupContext).toBe(false)
    expect(adapters.codex.startupResponse).toBeUndefined()
  })
})
