import { describe, expect, it } from 'vitest'
import type { Criterion, RunSummary, TestVector, VerificationCase, VerificationReport } from '@codenix/contracts'
import { computeVerdict, renderReportMarkdown, renderTestFile, testHash, validateVectors } from '../src'

const criteria: Criterion[] = [
  { id: 'c1', text: 'Total is zero' },
  { id: 'c2', text: 'Badge is zero' },
]

const vector = (criterionId: string): TestVector => ({
  criterionId,
  module: 'src/cart.ts',
  op: 'removeItem',
  args: [{ items: [{ id: 'mug', name: 'Mug', priceCents: 1200, quantity: 1 }] }, 'mug'],
  expect: { field: criterionId === 'c1' ? 'totalCents' : 'badge', value: 0 },
})

describe('F06 declarative test vectors', () => {
  it('accepts one vector per real criterion and rejects everything else', () => {
    expect(validateVectors([vector('c1'), vector('c2')], criteria)).toMatchObject({ ok: true })
    expect(validateVectors([vector('c9')], criteria)).toMatchObject({ ok: false })
    expect(validateVectors([vector('c1'), vector('c1')], criteria)).toMatchObject({ ok: false })
    expect(validateVectors([], criteria)).toMatchObject({ ok: false })
    expect(validateVectors([{ ...vector('c1'), module: '../outside/cart.ts' }], criteria)).toMatchObject({ ok: false })
    expect(validateVectors([{ ...vector('c1'), module: 'C:/evil.ts' }], criteria)).toMatchObject({ ok: false })
    expect(validateVectors([{ ...vector('c1'), op: 'process; rm -rf' }], criteria)).toMatchObject({ ok: false })
  })
  it('renders deterministic test bytes from data only', () => {
    const source = renderTestFile([vector('c1'), vector('c2')])
    expect(source).toContain("import { expect, it } from 'vitest'")
    expect(source).toContain("import * as codenix_module_0 from '../src/cart.ts'")
    expect(source).toContain('expect(result.totalCents).toEqual(0)')
    expect(source).not.toContain('exec')
    expect(source).toBe(renderTestFile([vector('c1'), vector('c2')]))
    expect(testHash([vector('c1')])).not.toBe(testHash([vector('c1'), vector('c2')]))
  })
})

const suite = (status: RunSummary['status'], failed = 0): RunSummary => ({ status, passed: 6 - failed, failed, skipped: 0, total: 6, durationMs: 1000 })
const caseOf = (criterionId: string, status: VerificationCase['status']): VerificationCase => ({
  criterionId,
  status,
  before: { status: status === 'unproven' ? 'passed' : 'failed' },
  after: { status: status === 'verified' || status === 'unproven' ? 'passed' : 'failed' },
})

describe('F07 verdict engine', () => {
  it('is verified only when every criterion is verified, both suites pass and nothing is skipped', () => {
    const out = computeVerdict({ cases: [caseOf('c1', 'verified'), caseOf('c2', 'verified')], suiteBaseline: suite('passed'), suiteCandidate: suite('passed'), runsAvailable: true })
    expect(out.verdict).toBe('verified')
  })
  it('is partial when some criteria are verified, the rest unproven, and nothing failed', () => {
    const out = computeVerdict({ cases: [caseOf('c1', 'verified'), caseOf('c2', 'unproven')], suiteBaseline: suite('passed'), suiteCandidate: suite('passed'), runsAvailable: true })
    expect(out.verdict).toBe('partial')
    expect(out.limitations.join(' ')).toContain('Not proven')
  })
  it('a reproducible candidate failure overrides partial success', () => {
    const out = computeVerdict({ cases: [caseOf('c1', 'verified'), caseOf('c2', 'failed')], suiteBaseline: suite('passed'), suiteCandidate: suite('passed'), runsAvailable: true })
    expect(out.verdict).toBe('failed')
    expect(out.nextAction).toContain('c2')
    expect(out.limitations.join(' ')).toContain('failed on both snapshots')
  })
  it('an existing suite failure on the candidate is a failure; on both it is pre-existing', () => {
    const candidate = computeVerdict({ cases: [caseOf('c1', 'verified')], suiteBaseline: suite('passed'), suiteCandidate: suite('failed', 1), runsAvailable: true })
    expect(candidate.verdict).toBe('failed')
    const preExisting = computeVerdict({ cases: [caseOf('c1', 'verified')], suiteBaseline: suite('failed', 1), suiteCandidate: suite('failed', 1), runsAvailable: true })
    expect(preExisting.verdict).toBe('failed')
    expect(preExisting.limitations.join(' ')).toContain('pre-existing')
  })
  it('a test passing on both versions proves nothing, and a skipped criterion blocks full verification', () => {
    expect(computeVerdict({ cases: [caseOf('c1', 'unproven')], suiteBaseline: suite('passed'), suiteCandidate: suite('passed'), runsAvailable: true }).verdict).toBe('inconclusive')
    expect(computeVerdict({ cases: [caseOf('c1', 'verified'), caseOf('c2', 'skipped')], suiteBaseline: suite('passed'), suiteCandidate: suite('passed'), runsAvailable: true }).verdict).toBe('partial')
  })
  it('a broken harness or an unavailable runner is never a reproduced defect', () => {
    const out = computeVerdict({ cases: [caseOf('c1', 'error'), caseOf('c2', 'error')], suiteBaseline: null, suiteCandidate: null, runsAvailable: false })
    expect(out.verdict).toBe('inconclusive')
    expect(out.limitations.join(' ')).toContain('runner was unavailable')
  })

  it('renders the report with every criterion, both runs, the test source and a stale label', () => {
    const report: VerificationReport = {
      id: '44444444-4444-4444-8444-444444444444',
      taskId: '55555555-5555-4555-8555-555555555555',
      state: 'done',
      verdict: 'partial',
      objective: 'Clear the cart total and badge',
      criteria: [
        { id: 'c1', text: 'Total is zero', status: 'verified', before: { status: 'failed' }, after: { status: 'passed' } },
        { id: 'c2', text: 'Badge is zero', status: 'failed', reason: 'expected 1 to be +0', before: { status: 'failed', failure: 'expected 1 to be +0' }, after: { status: 'failed', failure: 'expected 1 to be +0' } },
      ],
      suite: { baseline: suite('passed'), candidate: suite('passed'), preExistingFailures: [] },
      snapshots: { baseSha: '1'.repeat(40), candidateDigest: 'ab'.repeat(32), testHash: 'cd'.repeat(32), imageId: 'sha256:xyz' },
      vectors: [vector('c1'), vector('c2')],
      testSource: renderTestFile([vector('c1'), vector('c2')]),
      limitations: ['Not proven by these runs: none.'],
      nextAction: 'Confirm the remaining criteria.',
      stale: true,
      staleReason: 'Files changed after this run.',
      error: null,
      createdAt: '2026-12-18T12:00:00.000Z',
      finishedAt: '2026-12-18T12:00:20.000Z',
    }
    const md = renderReportMarkdown(report)
    expect(md).toContain('# Verification 44444444 — partial')
    expect(md).toContain('(STALE: the workspace changed after this run)')
    expect(md).toContain('| c1: Total is zero | verified | failed | passed |  |')
    expect(md).toContain('| c2: Badge is zero | failed | failed: expected 1 to be +0 | failed: expected 1 to be +0 | expected 1 to be +0 |')
    expect(md).toContain('## Test source (identical bytes on both runs)')
    expect(md).toContain('## Limitations')
    expect(md).toContain('Confirm the remaining criteria.')
  })
})
