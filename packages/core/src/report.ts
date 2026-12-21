import type { RunSummary, Verdict, VerificationCase, VerificationReport } from '@codenix/contracts'

export type VerdictInput = {
  cases: VerificationCase[]
  suiteBaseline: RunSummary | null
  suiteCandidate: RunSummary | null
  /** False when the runner was unavailable or errored before any comparison. */
  runsAvailable: boolean
}

export type VerdictResult = { verdict: Verdict; limitations: string[]; nextAction: string }

/**
 * PRD F07 verdicts. A reproducible candidate assertion failure overrides partial success;
 * a test passing on both versions proves nothing; pre-existing suite failures block full
 * verification; and a broken harness is never counted as a reproduced defect.
 */
export function computeVerdict(input: VerdictInput): VerdictResult {
  const limitations: string[] = []
  const { cases, suiteBaseline, suiteCandidate } = input
  const failed = cases.filter((c) => c.status === 'failed')
  const verified = cases.filter((c) => c.status === 'verified')
  const unproven = cases.filter((c) => c.status === 'unproven')
  const skipped = cases.filter((c) => c.status === 'skipped')
  const errored = cases.filter((c) => c.status === 'error')

  if (!input.runsAvailable || errored.length === cases.length) {
    return {
      verdict: 'inconclusive',
      limitations: [...limitations, input.runsAvailable ? 'No criterion produced a comparable run.' : 'The isolated runner was unavailable, so nothing was verified.'],
      nextAction: 'Check Docker and the runner image, then run the verification again.',
    }
  }
  if (errored.length) limitations.push(`${errored.length} criterion run(s) could not be read as a structured result.`)

  const suiteCandidateFailed = suiteCandidate !== null && suiteCandidate.status === 'failed'
  const suiteBaselineFailed = suiteBaseline !== null && suiteBaseline.status === 'failed'
  const preExisting = suiteBaselineFailed && suiteCandidateFailed

  if (failed.length || suiteCandidateFailed) {
    if (failed.length) limitations.push(`The candidate violates ${failed.length} criterion: ${failed.map((c) => c.criterionId).join(', ')}.`)
    const bothFailed = failed.filter((c) => c.before.status === 'failed' && c.after.status === 'failed')
    if (bothFailed.length) limitations.push(`Criterion ${bothFailed.map((c) => c.criterionId).join(', ')} failed on both snapshots, so the candidate does not meet it; if the two failure messages differ, review the generated test source before changing code.`)
    if (suiteCandidateFailed) limitations.push(preExisting ? 'The existing suite already failed on the baseline; those failures are pre-existing.' : 'The existing suite fails on the candidate.')
    return {
      verdict: 'failed',
      limitations,
      nextAction: failed.length
        ? `Fix the candidate so criterion ${failed[0]!.criterionId} holds, then verify again.`
        : 'Fix the failing suite tests on the candidate, then verify again.',
    }
  }

  if (suiteBaselineFailed) limitations.push('The existing suite failed on the baseline. Those failures are pre-existing and are listed separately.')
  if (skipped.length) limitations.push(`Skipped criteria prevent full verification: ${skipped.map((c) => c.criterionId).join(', ')}.`)
  if (unproven.length) {
    const reasons = unproven.map((c) => `${c.criterionId}${c.reason ? ` (${c.reason})` : ''}`).join(', ')
    limitations.push(`Not proven by these runs: ${reasons}.`)
  }
  limitations.push('Verification covers only the listed criteria on the tested snapshot. It does not prove the whole application correct.')

  const allVerified = verified.length === cases.length && cases.length > 0
  if (allVerified && !skipped.length) {
    return { verdict: 'verified', limitations, nextAction: 'Every listed criterion failed on the baseline and passed on the candidate, with the same test. Review the report, then close or extend the task.' }
  }
  if (verified.length) return { verdict: 'partial', limitations, nextAction: `Confirm the remaining criteria, starting with ${(unproven[0] ?? skipped[0])?.criterionId ?? 'the next one'}.` }
  return {
    verdict: 'inconclusive',
    limitations: [...limitations, 'No criterion was both failing on the baseline and passing on the candidate, so nothing was demonstrated.'],
    nextAction: 'A test that already passes on the baseline cannot prove a fix. Refine the criteria or the test vectors.',
  }
}

export function renderReportMarkdown(r: VerificationReport): string {
  const cell = (run: { status: string; failure?: string }) => (run.status === 'passed' ? 'passed' : run.status === 'not-run' ? 'not run' : `${run.status}${run.failure ? `: ${oneLine(run.failure)}` : ''}`)
  const suite = (s: RunSummary | null) => (s ? `${s.status} (${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped of ${s.total})` : 'not run')
  const lines: string[] = [
    `# Verification ${r.id.slice(0, 8)} — ${r.verdict ?? r.state}`,
    '',
    `- Task: ${r.taskId}`,
    `- Claim: ${r.objective}`,
    `- Verdict: ${r.verdict ?? 'not finished'}${r.stale ? ' (STALE: the workspace changed after this run)' : ''}`,
    `- Baseline: ${r.snapshots.baseSha}`,
    `- Candidate digest: ${r.snapshots.candidateDigest}`,
    `- Test hash: ${r.snapshots.testHash}`,
    `- Runner image: ${r.snapshots.imageId ?? 'n/a'}`,
    `- Started: ${r.createdAt}${r.finishedAt ? `, finished ${r.finishedAt}` : ''}`,
    '',
    '## Criteria',
    '',
    '| Criterion | Status | Baseline | Candidate | Reason |',
    '|---|---|---|---|---|',
    ...r.criteria.map((c) => `| ${c.id}: ${escapeCell(c.text)} | ${c.status} | ${cell(c.before)} | ${cell(c.after)} | ${c.reason ? escapeCell(c.reason) : ''} |`),
    '',
    '## Existing suite',
    `- Baseline: ${suite(r.suite.baseline)}`,
    `- Candidate: ${suite(r.suite.candidate)}`,
    ...(r.suite.preExistingFailures.length ? ['', 'Pre-existing failures on the baseline:', ...r.suite.preExistingFailures.map((f) => `- ${f}`)] : []),
    '',
    '## Test source (identical bytes on both runs)',
    '',
    '```ts',
    r.testSource.trimEnd(),
    '```',
    '',
    '## Limitations',
    ...r.limitations.map((l) => `- ${l}`),
    '',
    '## Next action',
    '',
    r.nextAction,
    '',
  ]
  if (r.error) lines.push('## Error', '', r.error, '')
  return lines.join('\n')
}

const oneLine = (text: string) => text.split('\n').find((l) => l.trim())?.slice(0, 120) ?? 'failure'
const escapeCell = (text: string) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
