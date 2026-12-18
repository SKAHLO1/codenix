// T11: detection quality on the labeled sample trace and the sanitized real capture.
// The replay trace is synthetic and always labeled as such; the CLI traces are real captures.
import { describe, expect, it } from 'vitest'
import { adapters } from '@codenix/adapters'
import replayTrace from '../../../apps/daemon/src/replay-cart.json' with { type: 'json' }
import claudeTrace from '../../../tests/traces/claude-2.1.336-basic.json' with { type: 'json' }
import codexTrace from '../../../tests/traces/codex-0.179.0-basic.json' with { type: 'json' }
import { emptyDetectorState, reduce, type DetectorState } from '../src'

const SESSION = '00000000-0000-4000-8000-000000000000'
const FILE = 'a'.repeat(64)

function countIncidents(steps: unknown[], agent: 'claude' | 'codex') {
  let state: DetectorState = emptyDetectorState()
  let incidents = 0
  let clock = Date.parse('2026-12-18T10:00:00.000Z')
  let id = 0
  for (const step of steps as Record<string, unknown>[]) {
    const parsed = adapters[agent].parse({ session_id: 'trace', cwd: '/trace', ...step })
    if (!parsed.ok || parsed.observation.kind !== 'tool.end') continue
    clock += 1000
    const result = reduce(
      state,
      {
        event: {
          id: `00000000-0000-4000-9000-${String(++id).padStart(12, '0')}`,
          sessionId: SESSION,
          taskId: '00000000-0000-4000-a000-000000000000',
          ...parsed.observation,
          paths: [],
          receivedAt: new Date(clock).toISOString(),
        },
        digest: FILE,
        paths: [],
        confidence: 'high',
      },
      { now: () => new Date(clock), newId: () => `00000000-0000-4000-b000-${String(id).padStart(12, '0')}` },
    )
    state = result.state
    if (result.effects.some((e) => e.type === 'incident' && e.action === 'open')) incidents += 1
  }
  return incidents
}

describe('detection quality on labeled traces (T11)', () => {
  it('opens exactly one incident for the labeled synthetic stall of four identical failures', () => {
    // The sample is made up and always labeled; it is the labeled stall fixture for T11.
    expect(countIncidents(replayTrace.steps, 'claude')).toBe(1)
  })
  it('does not alert on the sanitized normal captures from either CLI', () => {
    expect(countIncidents(claudeTrace as unknown as unknown[], 'claude')).toBe(0)
    expect(countIncidents(codexTrace as unknown as unknown[], 'codex')).toBe(0)
  })
})
