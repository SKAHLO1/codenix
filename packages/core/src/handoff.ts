import { HANDOFF_KIND, HANDOFF_MAX_BYTES, HandoffBundleSchema, type HandoffBundle } from '@codenix/contracts'
import { digestOf } from './canonical'

export type HandoffInput = Omit<HandoffBundle, 'v' | 'kind' | 'brief' | 'digest'>

/** Renders the human-readable brief from the same facts the JSON carries. */
export function renderHandoffMarkdown(b: HandoffInput): string {
  const lines: string[] = [
    '# Codenix handoff brief',
    '',
    `- To: ${b.to}`,
    `- From: ${b.from.agent} session ${b.from.hostSessionId}`,
    `- Task: ${b.task.id}`,
    `- Objective: ${b.task.objective}`,
    `- Baseline: ${b.task.baseSha}${b.task.branch ? ` on ${b.task.branch}` : ''}`,
    `- Repository: ${b.repo.repoId}`,
    `- Checkpoint: #${b.checkpoint.seq} (digest ${b.checkpoint.digest})`,
    `- Exported: ${b.createdAt}`,
    `- Mode: assisted. Automatic recovery is not inherited from a handoff.`,
    '',
    '## Remaining criteria',
    ...(b.remainingCriteria.length ? b.remainingCriteria.map((c) => `- [ ] ${c.id}: ${c.text}`) : ['- None.']),
    '',
    '## Prior failed attempts',
    ...(b.failedAttempts.length
      ? b.failedAttempts.map((f) => `- ${f.operation} — ${f.error} (${f.count}x; events ${f.eventIds.join(', ')})`)
      : ['- None recorded.']),
    '',
    '## Files recorded at the checkpoint',
    ...(b.checkpoint.payload.observed.paths.length
      ? b.checkpoint.payload.observed.paths.slice(0, 200).map((f) => `- ${f.path}  sha256:${f.sha256 ? f.sha256.slice(0, 12) : 'missing'}`)
      : ['- None recorded.']),
    ...(b.checkpoint.payload.observed.paths.length > 200 ? [`- …and ${b.checkpoint.payload.observed.paths.length - 200} more`] : []),
    '',
    `## Differences from the recorded files (${b.drift.drift ? 'drift detected' : 'none'})`,
    ...(b.drift.entries.length
      ? b.drift.entries.map((e) => `- ${e.status}: ${e.path}`)
      : ['- No file differences.']),
    '',
    '## Proposed next step (not observed)',
    '',
    b.checkpoint.payload.proposed.nextAction,
    ...(b.checkpoint.payload.proposed.nextCheck ? ['', `Next check: ${b.checkpoint.payload.proposed.nextCheck}`] : []),
    '',
    'This brief is a summary of recorded facts, not a transcript and not source code. Review the listed files before continuing.',
    '',
  ]
  return lines.join('\n')
}

export function finalizeHandoff(input: HandoffInput): HandoffBundle {
  const brief = renderHandoffMarkdown(input)
  const unsigned = { v: 1 as const, kind: HANDOFF_KIND, ...input, brief }
  return { ...unsigned, digest: digestOf(unsigned as unknown as Record<string, unknown>) }
}

/** True when the digest still matches the bundle. Detects corruption, not authorship. */
export function verifyHandoff(bundle: HandoffBundle): boolean {
  return digestOf(bundle as unknown as Record<string, unknown>) === bundle.digest
}

export type ParsedHandoff = { ok: true; bundle: HandoffBundle } | { ok: false; code: 'too_large' | 'bad_json' | 'bad_schema' | 'bad_digest'; message: string }

/**
 * Untrusted input: bounded in size, parsed as data, schema-checked, then digest-checked.
 * Nothing in the text is executed or trusted beyond the schema.
 */
export function parseHandoff(text: string): ParsedHandoff {
  if (Buffer.byteLength(text, 'utf8') > HANDOFF_MAX_BYTES) {
    return { ok: false, code: 'too_large', message: `The handoff file is larger than ${Math.round(HANDOFF_MAX_BYTES / 1024)} KB.` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, code: 'bad_json', message: 'The handoff file is not valid JSON.' }
  }
  const parsed = HandoffBundleSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, code: 'bad_schema', message: `The handoff file does not match schema version 1${issue ? ` (${issue.path.join('.') || 'root'}: ${issue.message})` : ''}.` }
  }
  if (!verifyHandoff(parsed.data)) {
    return { ok: false, code: 'bad_digest', message: 'The handoff file was altered or corrupted: its digest does not match its contents.' }
  }
  return { ok: true, bundle: parsed.data }
}
