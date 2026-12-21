import type { Criterion, Incident, Suggestion, SuggestionSource, TestVector } from '@codenix/contracts'
import { SuggestionSchema } from '@codenix/contracts'
import { canonicalJson, sha256Hex } from '@codenix/core'

/** Bump when the prompt or the validation rules change, so caches do not serve stale advice. */
export const PROMPT_VERSION = 'v2'
/** Default budget from the plan: at most 8 model calls per task, retries counted. */
export const MAX_MODEL_CALLS_PER_TASK = 8

export type IncidentFacts = {
  /** Only these fields ever leave the machine for a suggestion. */
  incident: Pick<Incident, 'id' | 'operation' | 'error' | 'digest' | 'count' | 'evidenceIds' | 'paths' | 'confidence'>
  objective: string
  criteria: Criterion[]
  scope: string[]
}

export type SuggestOutcome =
  | { ok: true; suggestion: Suggestion; cached: boolean; note?: string | null }
  | { ok: false; code: 'invalid_response' | 'timeout' | 'provider_error' | 'budget_exhausted' | 'invalid_facts'; message: string; note: string | null }

export interface SuggestionProvider {
  readonly source: SuggestionSource
  readonly label: string
  /** True only when answers can come from a real model. A fixture is never presented as model output. */
  readonly live: boolean
  suggest(facts: IncidentFacts, signal?: AbortSignal): Promise<SuggestOutcome>
}

export type PublicInterface = { module: string; exports: string[] }

export type CaseOutcome =
  | { ok: true; vector: TestVector; cached: boolean }
  | { ok: false; code: 'invalid_response' | 'timeout' | 'provider_error' | 'budget_exhausted' | 'unsupported'; message: string; note: string | null }

export interface CaseProvider {
  generateCase(criterion: Criterion, api: PublicInterface, signal?: AbortSignal): Promise<CaseOutcome>
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/**
 * Validates a candidate suggestion against the facts it cites. Unknown evidence, a check that
 * is not a criterion, paths outside the approved scope or control characters are all rejected.
 */
export function validateSuggestion(raw: unknown, facts: IncidentFacts): { ok: true; suggestion: Suggestion } | { ok: false; message: string } {
  const parsed = SuggestionSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, message: 'The suggestion did not match the expected shape.' }
  const s = parsed.data
  if (CONTROL.test(s.hypothesis + s.nextAction)) return { ok: false, message: 'The suggestion contained control characters.' }
  const evidence = new Set(facts.incident.evidenceIds)
  const unknown = s.evidenceIds.filter((id) => !evidence.has(id))
  if (unknown.length) return { ok: false, message: `The suggestion cites evidence that is not in this incident: ${unknown.join(', ')}.` }
  if (!facts.criteria.some((c) => c.id === s.checkId)) return { ok: false, message: `The suggestion names check "${s.checkId}", which is not a criterion of this task.` }
  for (const path of s.affectedPaths) {
    if (path.split('/').includes('..') || path.startsWith('/') || /^[a-z]:/i.test(path)) {
      return { ok: false, message: `The suggestion names a path outside the workspace: "${path}".` }
    }
    if (facts.scope.length && !facts.scope.some((entry) => inScope(entry, path))) {
      return { ok: false, message: `The suggestion names a path outside the approved scope: "${path}".` }
    }
  }
  // With no known paths, naming none is the honest answer.
  if (!s.affectedPaths.length && facts.incident.paths.length) return { ok: false, message: 'The suggestion named no affected path.' }
  return { ok: true, suggestion: s }
}

/** A scope entry matches a path when it is the file itself, its folder, or a glob prefix of it. */
function inScope(entry: string, path: string): boolean {
  const e = entry.replace(/\\/g, '/').replace(/\*.*$/, '')
  return path === e || path.startsWith(e.endsWith('/') ? e : e + '/')
}

/** Digest of the approved input. Suggestions are cached per incident and prompt version. */
export const inputDigest = (facts: IncidentFacts) =>
  sha256Hex(
    canonicalJson({
      promptVersion: PROMPT_VERSION,
      incident: {
        id: facts.incident.id,
        operation: facts.incident.operation,
        error: facts.incident.error,
        digest: facts.incident.digest,
        count: facts.incident.count,
        evidenceIds: facts.incident.evidenceIds,
        paths: facts.incident.paths,
        confidence: facts.incident.confidence,
      },
      objective: facts.objective,
      criteria: facts.criteria,
      scope: facts.scope,
    }),
  )

/** Two suggestions with the same payload digest are the same attempt: never deliver both. */
export const suggestionDigest = (s: Suggestion) => sha256Hex(canonicalJson(s))

/** Extracts the first JSON object from model text, ignoring code fences and prose. */
export function extractJson(text: string): unknown | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const candidate = fenced ? fenced[1]! : text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return null
  }
}
