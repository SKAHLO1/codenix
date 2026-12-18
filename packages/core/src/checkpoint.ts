import type { CheckpointPayload } from '@codenix/contracts'
import { digestOf } from './canonical'

export type CheckpointInput = Omit<CheckpointPayload, 'v' | 'digest'>

/** Adds the schema version and the digest over everything else. Stable: same input, same bytes. */
export function finalizeCheckpoint(input: CheckpointInput): CheckpointPayload {
  const unsigned = { v: 1 as const, ...input }
  return { ...unsigned, digest: digestOf(unsigned as unknown as Record<string, unknown>) }
}

/** True when the digest still matches the payload. Detects corruption, not authorship. */
export function verifyCheckpoint(payload: CheckpointPayload): boolean {
  return digestOf(payload as unknown as Record<string, unknown>) === payload.digest
}

const bullet = (text: string) => `- ${text}`
const short = (hash: string | null) => (hash ? hash.slice(0, 12) : 'missing')

/** Markdown rendered from the same payload that is hashed, so the two can never disagree. */
export function renderCheckpointMarkdown(p: CheckpointPayload): string {
  const lines: string[] = [
    `# Checkpoint ${p.seq} (${p.trigger})`,
    '',
    `- Task: ${p.taskId}`,
    `- Objective: ${p.objective}`,
    `- Baseline: ${p.baseSha}`,
    `- Repository: ${p.repoId}`,
    `- Saved: ${p.createdAt}`,
    `- Digest: ${p.digest}`,
    '',
    '## Criteria',
    ...p.criteria.map((c) => bullet(`[${c.status}] ${c.id}: ${c.text}`)),
    '',
    '## Observed facts',
    '',
    '### Decisions',
    ...(p.observed.decisions.length ? p.observed.decisions.map((d) => bullet(d.text)) : ['- None recorded.']),
    '',
    '### Completed work',
    ...(p.observed.completed.length ? p.observed.completed.map((c) => bullet(c.text)) : ['- None recorded.']),
    '',
    '### Failed attempts',
    ...(p.observed.failedAttempts.length
      ? p.observed.failedAttempts.map(
          (f) => bullet(`${f.operation} — ${f.error} (${f.count}x${f.incidentId ? `, incident ${f.incidentId}` : ''}; events ${f.eventIds.join(', ')})`),
        )
      : ['- None recorded.']),
    '',
    `### Files (${p.observed.paths.length})`,
    ...p.observed.paths.slice(0, 200).map((f) => bullet(`${f.path}  sha256:${short(f.sha256)}`)),
    ...(p.observed.paths.length > 200 ? [`- …and ${p.observed.paths.length - 200} more`] : []),
    '',
    '### Last test evidence',
    ...(p.observed.lastTest
      ? [bullet(`${p.observed.lastTest.passed} passed, ${p.observed.lastTest.failed} failed of ${p.observed.lastTest.total} (event ${p.observed.lastTest.eventId} at ${p.observed.lastTest.at})`)]
      : ['- No test output was observed.']),
    '',
    '### Open risks',
    ...(p.observed.openRisks.length ? p.observed.openRisks.map((r) => bullet(r)) : ['- None recorded.']),
    '',
    '## Proposed next step (not observed)',
    '',
    p.proposed.nextAction,
    ...(p.proposed.nextCheck ? ['', `Next check: ${p.proposed.nextCheck}`] : []),
    '',
  ]
  return lines.join('\n')
}
