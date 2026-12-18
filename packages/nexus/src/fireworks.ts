import type { Criterion, TestVector } from '@codenix/contracts'
import { canonicalJson, redact } from '@codenix/core'
import type { CaseOutcome, CaseProvider, IncidentFacts, PublicInterface, SuggestOutcome, SuggestionProvider } from './provider'
import { extractJson, inputDigest, MAX_MODEL_CALLS_PER_TASK, PROMPT_VERSION, validateSuggestion } from './provider'

export const FIREWORKS_BASE_URL = 'https://api.fireworks.ai/inference/v1'
export const FIREWORKS_MODEL = 'auto'
export const REQUEST_DEADLINE_MS = 15_000
/** Room for a reasoning model's thinking plus the short JSON answer; 400 was often spent before any content. */
export const MAX_TOKENS = 1600

export type FireworksOptions = {
  /** Server-only key. Read from the environment by the caller, never from the browser. */
  apiKey?: string
  baseUrl?: string
  model?: string
  timeoutMs?: number
  /** Called before every HTTP attempt, including the retry, so retries count against the budget. */
  onAttempt?: () => void
  /** Remaining model calls for this task; the provider refuses to start when it is zero. */
  remainingCalls?: () => number
}

type ChatMessage = { content?: unknown; reasoning_content?: unknown }
type ChatResponse = { choices?: { message?: ChatMessage; finish_reason?: string }[]; error?: { message?: string } }

/** Text of a reply: string content, content parts, or (for reasoning models) the reasoning text. */
function messageText(message: ChatMessage | undefined): string | null {
  const { content, reasoning_content: reasoning } = message ?? {}
  if (typeof content === 'string' && content.trim()) return content
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (typeof part === 'string' ? part : typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('')
    if (joined.trim()) return joined
  }
  if (typeof reasoning === 'string' && reasoning.trim()) return reasoning
  return null
}

const SYSTEM = [
  'You help a developer whose coding agent is stuck in a loop.',
  'Reply with one JSON object and nothing else, using exactly these keys:',
  '{"hypothesis": string, "evidenceIds": string[], "nextAction": string, "checkId": string, "affectedPaths": string[]}',
  'hypothesis is a short diagnosis explicitly labelled as a hypothesis.',
  'evidenceIds must be chosen only from the evidenceIds given to you.',
  'checkId must be one of the criterion ids given to you.',
  'affectedPaths must be workspace-relative paths chosen only from the given paths.',
  'Do not include shell commands, secrets or file contents.',
  `Prompt version ${PROMPT_VERSION}.`,
].join(' ')

/**
 * Fireworks Nexus client (model "auto"). Structured JSON is validated locally before use:
 * model output is advisory and never executed or forwarded as instructions.
 */
export class FireworksProvider implements SuggestionProvider, CaseProvider {
  readonly source = 'fireworks' as const
  readonly label: string
  readonly live = true
  private readonly baseUrl: string
  private readonly model: string
  private readonly timeoutMs: number

  constructor(private readonly options: FireworksOptions = {}) {
    this.baseUrl = options.baseUrl ?? FIREWORKS_BASE_URL
    this.model = options.model ?? FIREWORKS_MODEL
    this.timeoutMs = options.timeoutMs ?? REQUEST_DEADLINE_MS
    this.label = `Fireworks Nexus (${this.model})`
  }

  get configured() {
    return Boolean(this.options.apiKey)
  }

  async suggest(facts: IncidentFacts, signal?: AbortSignal): Promise<SuggestOutcome> {
    if (!this.options.apiKey) {
      return { ok: false, code: 'provider_error', message: 'FIREWORKS_API_KEY is not set, so no live suggestion can be requested.', note: 'Set FIREWORKS_API_KEY as a user environment variable, or use the labeled fixture provider.' }
    }
    if (this.options.remainingCalls && this.options.remainingCalls() <= 0) {
      return { ok: false, code: 'budget_exhausted', message: `The task reached its limit of ${MAX_MODEL_LIMIT} model calls.`, note: 'Manual recovery is still available.' }
    }
    // Only the approved summary leaves the machine. Text is redacted again here as a second guard.
    const payload = redact(
      canonicalJson({
        objective: facts.objective,
        criteria: facts.criteria,
        operation: facts.incident.operation,
        error: facts.incident.error,
        count: facts.incident.count,
        evidenceIds: facts.incident.evidenceIds,
        paths: facts.incident.paths,
        approvedScope: facts.scope,
      }),
    )
    const raw = await this.chat(SYSTEM, payload, signal)
    if (!raw.ok) return { ok: false, code: raw.code, message: raw.message, note: 'The observed failure and manual options are still shown.' }
    const json = extractJson(raw.text)
    if (json === null) return { ok: false, code: 'invalid_response', message: 'The model did not return a JSON object.', note: 'Nothing from the response was used.' }
    const validated = validateSuggestion(json, facts)
    if (!validated.ok) return { ok: false, code: 'invalid_response', message: validated.message, note: 'Nothing from the response was used.' }
    return { ok: true, suggestion: validated.suggestion, cached: false }
  }

  async generateCase(criterion: Criterion, api: PublicInterface, signal?: AbortSignal): Promise<CaseOutcome> {
    if (!this.options.apiKey) {
      return { ok: false, code: 'provider_error', message: 'FIREWORKS_API_KEY is not set, so no live test vector can be generated.', note: 'Provide test vectors explicitly or use the fixture provider.' }
    }
    if (this.options.remainingCalls && this.options.remainingCalls() <= 0) {
      return { ok: false, code: 'budget_exhausted', message: `The task reached its limit of ${MAX_MODEL_CALLS_PER_TASK} model calls.`, note: null }
    }
    const system = [
      'Write one declarative test vector as JSON and nothing else.',
      'Shape: {"criterionId": string, "module": string, "input": {"op": string, "args": unknown[]}, "op": string, "args": unknown[], "expect": {"field": string, "value": unknown}}',
      'input is optional. When the module exports a factory or builder, use it as input (its result becomes the first argument of op) and pass only the remaining arguments in args. Omit input entirely when unused; never send null.',
      'op must be one of the exported function names given; module must be the module path given.',
      'Do not invent object literals with guessed field names. Build inputs through the exported functions so the real shape is used.',
      'expect.field must be a property name the returned value actually has.',
      'args are plain JSON values. No code, no shell.',
      `Prompt version ${PROMPT_VERSION}.`,
    ].join(' ')
    const user = redact(canonicalJson({ criterion: { id: criterion.id, text: criterion.text }, module: api.module, exports: api.exports }))
    const raw = await this.chat(system, user, signal)
    if (!raw.ok) return { ok: false, code: raw.code, message: raw.message, note: 'No test vector was generated.' }
    const json = extractJson(raw.text)
    if (json === null || typeof json !== 'object') return { ok: false, code: 'invalid_response', message: 'The model did not return a JSON object.', note: null }
    return { ok: true, vector: { ...(json as TestVector), criterionId: criterion.id, module: api.module }, cached: false }
  }

  private async chat(system: string, user: string, signal?: AbortSignal): Promise<{ ok: true; text: string } | { ok: false; code: 'timeout' | 'provider_error'; message: string }> {
    let lastError = 'The provider request failed.'
    let timedOut = false
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        if (this.options.remainingCalls && this.options.remainingCalls() <= 0) break
        await new Promise((r) => setTimeout(r, 300))
      }
      this.options.onAttempt?.()
      const deadline = AbortSignal.timeout(this.timeoutMs)
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: MAX_TOKENS, temperature: 0 }),
          signal: combined,
        })
        if (res.status === 429 || res.status >= 500) {
          lastError = `The provider answered ${res.status}.`
          continue // transient: retry once
        }
        const body = (await res.json().catch(() => null)) as ChatResponse | null
        if (!res.ok) return { ok: false, code: 'provider_error', message: body?.error?.message?.slice(0, 200) ?? `The provider answered ${res.status}.` }
        const choice = body?.choices?.[0]
        const text = messageText(choice?.message)
        if (text === null) {
          const finish = choice?.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : ''
          return { ok: false, code: 'provider_error', message: `The provider returned no message content${finish}.` }
        }
        return { ok: true, text }
      } catch {
        if (signal?.aborted) return { ok: false, code: 'provider_error', message: 'The request was cancelled.' }
        if (deadline.aborted) {
          // A slow provider is transient: retry once inside the request budget, counting both attempts.
          timedOut = true
          lastError = `The provider did not answer within ${this.timeoutMs / 1000} seconds.`
          continue
        }
        lastError = 'The provider could not be reached.'
      }
    }
    return { ok: false, code: timedOut ? 'timeout' : 'provider_error', message: lastError }
  }
}

const MAX_MODEL_LIMIT = MAX_MODEL_CALLS_PER_TASK

export { inputDigest }
