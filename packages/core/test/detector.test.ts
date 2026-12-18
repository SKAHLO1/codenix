import { describe, expect, it } from 'vitest'
import {
  DETECT_THRESHOLD,
  DETECT_WINDOW_MS,
  emptyDetectorState,
  incidentKey,
  normalizeError,
  normalizeOperation,
  reduce,
  type DetectorEffect,
  type DetectorEvent,
  type DetectorState,
  type IncidentEffect,
  type ResolveEffect,
} from '../src'

const FILE_A = 'a'.repeat(64)
const FILE_B = 'b'.repeat(64)
const T0 = Date.parse('2026-12-18T10:00:00.000Z')

/** Deterministic harness: the clock and IDs are injected, nothing reads the real time. */
function harness() {
  let clock = T0
  let id = 0
  let seq = 0
  let state: DetectorState = emptyDetectorState()
  const deps = () => ({
    now: () => new Date(clock),
    newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`,
  })
  const event = (over: Partial<DetectorEvent> = {}): DetectorEvent => ({
    id: `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`,
    sessionId: 'session-1',
    taskId: 'task-1',
    kind: 'tool.end',
    outcome: 'failed',
    tool: 'Bash',
    operation: 'pnpm vitest run test/cart.test.ts',
    errorExcerpt: 'Exit code 1\nAssertionError: expected 1200 to be +0\n at test/cart.test.ts:12:5',
    paths: ['test/cart.test.ts'],
    receivedAt: new Date(clock).toISOString(),
    ...over,
  })
  const step = (input: Partial<DetectorEvent> = {}, opts: { digest?: string | null; advanceMs?: number; ev?: DetectorEvent } = {}) => {
    clock += opts.advanceMs ?? 1000
    const ev = opts.ev ?? event(input)
    const digest = opts.digest === undefined ? FILE_A : (opts.digest ?? undefined)
    const result = reduce(state, { event: ev, digest, paths: ev.paths, confidence: 'high' }, deps())
    state = result.state
    return { effects: result.effects, event: ev }
  }
  return {
    step,
    get state() {
      return state
    },
    set state(next: DetectorState) {
      state = next
    },
    advance: (ms: number) => (clock += ms),
    at: () => clock,
    incidents: (effects: DetectorEffect[]) => effects.filter((e): e is IncidentEffect => e.type === 'incident'),
    resolves: (effects: DetectorEffect[]) => effects.filter((e): e is ResolveEffect => e.type === 'resolve'),
  }
}

describe('F02 detector: T02', () => {
  it('opens exactly one incident on the third identical failure and updates it on the fourth', () => {
    const h = harness()
    expect(h.incidents(h.step().effects)).toHaveLength(0)
    expect(h.incidents(h.step().effects)).toHaveLength(0)
    const third = h.incidents(h.step().effects)
    expect(third).toHaveLength(1)
    const opened = third[0]!
    expect(opened.action).toBe('open')
    expect(opened.incident).toMatchObject({ operation: 'vitest run test/cart.test.ts', digest: FILE_A, count: 3 })
    expect(opened.incident.evidenceIds).toHaveLength(3)
    expect(opened.why).toContain('3 matching failures')
    expect(opened.confidence).toBe('high')

    const fourth = h.incidents(h.step().effects)
    expect(fourth).toHaveLength(1)
    expect(fourth[0]!.action).toBe('update')
    expect(fourth[0]!.incident.id).toBe(opened.incident.id)
    expect(fourth[0]!.incident.count).toBe(4)
    expect(fourth[0]!.incident.evidenceIds).toHaveLength(4)
    expect(h.state.open).toHaveLength(1)
  })

  it('counts a duplicate delivery of the same event once', () => {
    const h = harness()
    const first = h.step()
    h.step({}, { ev: first.event })
    h.step({}, { ev: first.event })
    const again = h.step()
    expect(h.incidents(again.effects)).toHaveLength(0)
    // Three *distinct* events are still needed.
    expect(h.incidents(h.step().effects)).toHaveLength(1)
  })

  it('resets the streak when the target file changes, without claiming the bug is fixed', () => {
    const h = harness()
    h.step()
    h.step()
    // A relevant edit lands between the second and third failure.
    const changed = h.step({}, { digest: FILE_B })
    expect(h.incidents(changed.effects)).toHaveLength(0)
    expect(h.incidents(h.step({}, { digest: FILE_B }).effects)).toHaveLength(0)
    const opened = h.incidents(h.step({}, { digest: FILE_B }).effects)
    expect(opened).toHaveLength(1)
    expect(opened[0]!.incident).toMatchObject({ digest: FILE_B, count: 3 })
    expect(h.state.open).toHaveLength(1)
  })

  it('clears the streak and resolves the incident when an equivalent operation succeeds', () => {
    const h = harness()
    h.step()
    h.step()
    // Same action written differently: a different runner and a noise flag.
    const ok = h.step({ operation: 'npx vitest run --reporter=dot --color test/cart.test.ts', outcome: 'ok', errorExcerpt: undefined })
    expect(h.resolves(ok.effects)).toHaveLength(0)
    expect(h.incidents(h.step().effects)).toHaveLength(0)
    expect(h.incidents(h.step().effects)).toHaveLength(0)

    const h2 = harness()
    h2.step()
    h2.step()
    expect(h2.incidents(h2.step().effects)).toHaveLength(1)
    const resolved = h2.step({ outcome: 'ok', errorExcerpt: undefined })
    expect(h2.resolves(resolved.effects)).toEqual([{ type: 'resolve', sessionId: 'session-1', operation: 'vitest run test/cart.test.ts' }])
    expect(h2.state.open).toHaveLength(0)
  })

  it('ignores polling, read-only tools, cancellations and unknown outcomes', () => {
    const h = harness()
    for (let i = 0; i < 5; i++) {
      expect(h.incidents(h.step({ operation: 'git status', errorExcerpt: 'Exit code 1\nfatal: not a git repository' }).effects)).toHaveLength(0)
      expect(h.incidents(h.step({ operation: 'ls -la', errorExcerpt: 'Exit code 2\nls: cannot access' }).effects)).toHaveLength(0)
      expect(h.incidents(h.step({ operation: 'Read', tool: 'Read', paths: ['src/cart.ts'], errorExcerpt: 'File does not exist' }).effects)).toHaveLength(0)
      expect(h.incidents(h.step({ outcome: 'cancelled' }).effects)).toHaveLength(0)
      expect(h.incidents(h.step({ outcome: 'unknown' }).effects)).toHaveLength(0)
    }
    expect(h.state.attempts).toHaveLength(0)
    expect(h.state.open).toHaveLength(0)
  })

  it('expires attempts outside the 120 second window', () => {
    const h = harness()
    h.step({}, { advanceMs: 1000 })
    h.step({}, { advanceMs: 60_000 })
    // 121 seconds after the first failure: the first attempt is gone, only two remain.
    const late = h.step({}, { advanceMs: 60_500 })
    expect(h.incidents(late.effects)).toHaveLength(0)
    expect(h.state.attempts).toHaveLength(2)
    const third = h.step({}, { advanceMs: 1000 })
    expect(h.incidents(third.effects)).toHaveLength(1)
    expect(h.state.attempts).toHaveLength(3)
    expect(DETECT_WINDOW_MS).toBe(120_000)
    expect(DETECT_THRESHOLD).toBe(3)
  })

  it('counts a different error separately', () => {
    const h = harness()
    const other = 'Exit code 1\nAssertionError: expected 1 to be +0\n at test/cart.test.ts:20:5'
    h.step()
    h.step({ errorExcerpt: other })
    h.step()
    expect(h.incidents(h.step({ errorExcerpt: other }).effects)).toHaveLength(0)
    const opened = h.incidents(h.step({ errorExcerpt: other }).effects)
    expect(opened).toHaveLength(1)
    expect(opened[0]!.incident.count).toBe(3)
    expect(opened[0]!.error).toContain('expected 1 to be +0')
  })

  it('keeps sessions apart', () => {
    const h = harness()
    h.step()
    h.step()
    expect(h.incidents(h.step({ sessionId: 'session-2' }).effects)).toHaveLength(0)
    expect(h.incidents(h.step({ sessionId: 'session-2' }).effects)).toHaveLength(0)
    expect(h.incidents(h.step({ sessionId: 'session-2' }).effects)).toHaveLength(1)
    expect(h.state.open).toHaveLength(1)
  })

  it('never opens a muted signature in that session', () => {
    const h = harness()
    h.step()
    h.step()
    const third = h.step()
    const incident = h.incidents(third.effects)[0]!.incident
    h.state = { ...h.state, mutes: [incidentKey('session-1', incident.signature)] }
    expect(h.incidents(h.step().effects)).toHaveLength(0)
    // The same signature in another session is not muted.
    h.step({ sessionId: 'session-2' })
    h.step({ sessionId: 'session-2' })
    expect(h.incidents(h.step({ sessionId: 'session-2' }).effects)).toHaveLength(1)
  })

  it('keeps a dismissed incident closed for the rest of its streak, then allows a new one after the window', () => {
    const h = harness()
    h.step()
    h.step()
    const opened = h.incidents(h.step().effects)[0]!.incident
    h.state = { ...h.state, open: [], dismissed: [{ id: opened.id, sessionId: opened.sessionId, signature: opened.signature, operation: opened.operation }] }
    expect(h.incidents(h.step().effects)).toHaveLength(0)
    // Let the streak expire: a fresh streak may open a new incident.
    h.advance(DETECT_WINDOW_MS + 1000)
    h.step()
    h.step()
    expect(h.incidents(h.step().effects)).toHaveLength(1)
  })

  it('treats the same failure with different timings, colors and line numbers as identical', () => {
    const a = 'Exit code 1\n\u001b[31mFAIL\u001b[0m test/cart.test.ts\nAssertionError: expected 1200 to be +0\n at test/cart.test.ts:12:5\nDuration 1.23s'
    const b = 'Exit code 1\nFAIL test/cart.test.ts\nAssertionError: expected 1200 to be +0\n at test/cart.test.ts:40:9\n[10:01:02] Duration 812ms'
    expect(normalizeError(a)).toBe(normalizeError(b))
    const h = harness()
    h.step({ errorExcerpt: a })
    h.step({ errorExcerpt: b })
    expect(h.incidents(h.step({ errorExcerpt: a }).effects)).toHaveLength(1)
  })

  it('treats a different assertion value as a different error', () => {
    expect(normalizeError('AssertionError: expected 1200 to be +0')).not.toBe(normalizeError('AssertionError: expected 1 to be +0'))
  })

  it('does not guess when no file digest is available', () => {
    const h = harness()
    for (let i = 0; i < 4; i++) expect(h.incidents(h.step({}, { digest: null }).effects)).toHaveLength(0)
    expect(h.state.open).toHaveLength(0)
  })
})

describe('operation and error normalization', () => {
  it('reduces a command to executable, subcommand, targets and meaningful flags', () => {
    expect(normalizeOperation('pnpm vitest run --reporter=verbose --color test/cart.test.ts').text).toBe('vitest run test/cart.test.ts')
    expect(normalizeOperation('npx vitest run test/cart.test.ts').text).toBe('vitest run test/cart.test.ts')
    expect(normalizeOperation('FOO=1 ./node_modules/.bin/vitest run ./test/cart.test.ts').text).toBe('vitest run test/cart.test.ts')
    expect(normalizeOperation('pnpm vitest run -t "last item" test/cart.test.ts').text).toBe('vitest run test/cart.test.ts -t last item')
    expect(normalizeOperation('pnpm vitest run -t "badge" test/cart.test.ts').text).not.toBe(
      normalizeOperation('pnpm vitest run -t "last item" test/cart.test.ts').text,
    )
    expect(normalizeOperation('git commit -m "first"').text).toBe(normalizeOperation('git commit -m "second"').text)
    expect(normalizeOperation('git status').ignored).toBe(true)
    expect(normalizeOperation('git diff HEAD~1').ignored).toBe(true)
    expect(normalizeOperation('ls -la').ignored).toBe(true)
    expect(normalizeOperation('pnpm vitest run').ignored).toBe(false)
    expect(normalizeOperation('pnpm -v').ignored).toBe(true)
  })

  it('keeps assertion values and target files but drops volatile details', () => {
    const normalized = normalizeError('Exit code 1\nAssertionError: expected 1200 to be +0\n at C:\\Users\\dev\\AppData\\Local\\Temp\\x.test.ts:4:2\nDuration 42ms\n2026-12-18T10:00:00.000Z')
    expect(normalized).toContain('expected 1200 to be +0')
    expect(normalized).toContain('assertionerror')
    expect(normalized).not.toContain('42ms')
    expect(normalized).not.toContain('2026-12-18t10')
    expect(normalized).not.toContain(':4:2')
  })
})
