import type { Criterion, TestVector } from '@codenix/contracts'
import type { CaseProvider, CaseOutcome, IncidentFacts, PublicInterface, SuggestOutcome, SuggestionProvider } from './provider'
import { validateSuggestion } from './provider'

const NOTE = 'Labeled fixture provider: no model was involved and this is not model output. Set FIREWORKS_API_KEY for live suggestions.'

/**
 * Deterministic, clearly labeled stand-in used when no provider key is configured. It only
 * restates observed facts and a generic next action, so nothing can be mistaken for a diagnosis.
 */
export class FixtureProvider implements SuggestionProvider, CaseProvider {
  readonly source = 'fixture' as const
  readonly label = 'Labeled fixture provider (no model calls)'
  readonly live = false

  async suggest(facts: IncidentFacts): Promise<SuggestOutcome> {
    const check = facts.criteria[0]
    if (!check) return { ok: false, code: 'invalid_facts', message: 'The task has no criteria to check against.', note: NOTE }
    const paths = facts.incident.paths.length ? facts.incident.paths.slice(0, 5) : facts.scope.slice(0, 5)
    const candidate = {
      hypothesis: `Observed only: "${facts.incident.operation}" failed ${facts.incident.count} time(s) with the same error and unchanged files.`,
      evidenceIds: facts.incident.evidenceIds.slice(0, 5),
      nextAction: `Try a different approach to make "${facts.incident.operation}" succeed, then confirm criterion ${check.id}: ${check.text}`,
      checkId: check.id,
      affectedPaths: paths.length ? paths : ['(whole workspace)'],
    }
    const validated = validateSuggestion(candidate, { ...facts, scope: [] })
    if (!validated.ok) return { ok: false, code: 'invalid_response', message: validated.message, note: NOTE }
    return { ok: true, suggestion: validated.suggestion, cached: false, note: NOTE }
  }

  async generateCase(criterion: Criterion, api: PublicInterface): Promise<CaseOutcome> {
    // The fixture knows the cart shape; anything else is unsupported rather than guessed.
    if (!api.exports.includes('removeItem') || !api.exports.includes('createCart')) {
      return { ok: false, code: 'unsupported', message: 'The fixture provider only knows the cart fixture interface.', note: NOTE }
    }
    const field = /badge/i.test(criterion.text) ? 'badge' : 'totalCents'
    const vector: TestVector = {
      criterionId: criterion.id,
      module: api.module,
      // A real cart through createCart, so derived fields exist: one item worth 1200 cents.
      input: { op: 'createCart', args: [[{ id: 'item-1', name: 'Item 1', priceCents: 1200, quantity: 1 }]] },
      op: 'removeItem',
      args: ['item-1'],
      expect: { field, value: 0 },
    }
    return { ok: true, vector, cached: false }
  }
}
