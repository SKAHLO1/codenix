import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Suggestion } from '@codenix/contracts'
import { FixtureProvider, FireworksProvider, PROMPT_VERSION, extractJson, inputDigest, suggestionDigest, validateSuggestion, type IncidentFacts } from '../src'

const EVENT_A = '11111111-1111-4111-8111-111111111111'
const EVENT_B = '22222222-2222-4222-8222-222222222222'
const INCIDENT = '33333333-3333-4333-8333-333333333333'

function facts(over: Partial<IncidentFacts> = {}): IncidentFacts {
  return {
    incident: {
      id: INCIDENT,
      operation: 'vitest run test/cart.test.ts',
      error: 'Exit code 1 — AssertionError: expected 1200 to be +0',
      digest: 'a'.repeat(64),
      count: 3,
      evidenceIds: [EVENT_A, EVENT_B],
      paths: ['test/cart.test.ts'],
      confidence: 'high',
    },
    objective: 'Clear the cart total and badge',
    criteria: [
      { id: 'c1', text: 'Total is zero' },
      { id: 'c2', text: 'Badge is zero' },
    ],
    scope: ['src', 'test'],
    ...over,
  }
}

const valid: Suggestion = {
  hypothesis: 'The empty branch leaves the derived badge unchanged.',
  evidenceIds: [EVENT_A],
  nextAction: 'Derive the badge from the remaining items in src/cart.ts.',
  checkId: 'c2',
  affectedPaths: ['src/cart.ts'],
}

describe('F03 suggestion validation (T03)', () => {
  it('accepts a suggestion that cites real evidence, a real criterion and an in-scope path', () => {
    const checked = validateSuggestion(valid, facts())
    expect(checked.ok).toBe(true)
  })
  it('rejects a fake citation that is not in the incident', () => {
    const checked = validateSuggestion({ ...valid, evidenceIds: ['99999999-9999-4999-8999-999999999999'] }, facts())
    expect(checked).toMatchObject({ ok: false })
    if (!checked.ok) expect(checked.message).toContain('not in this incident')
  })
  it('rejects a check that is not a criterion', () => {
    expect(validateSuggestion({ ...valid, checkId: 'c9' }, facts())).toMatchObject({ ok: false })
  })
  it('rejects paths outside the approved scope or outside the workspace', () => {
    expect(validateSuggestion({ ...valid, affectedPaths: ['docs/readme.md'] }, facts())).toMatchObject({ ok: false })
    expect(validateSuggestion({ ...valid, affectedPaths: ['../other.ts'] }, facts())).toMatchObject({ ok: false })
    expect(validateSuggestion({ ...valid, affectedPaths: ['C:/Windows/system.ini'] }, facts())).toMatchObject({ ok: false })
    expect(validateSuggestion({ ...valid, affectedPaths: [] }, facts())).toMatchObject({ ok: false })
    const pathless = facts()
    pathless.incident.paths = []
    expect(validateSuggestion({ ...valid, affectedPaths: [] }, pathless)).toMatchObject({ ok: true })
  })
  it('rejects control characters and malformed shapes', () => {
    expect(validateSuggestion({ ...valid, nextAction: 'do it\u001b[31m now' }, facts())).toMatchObject({ ok: false })
    expect(validateSuggestion({ hypothesis: 1 }, facts())).toMatchObject({ ok: false })
    expect(validateSuggestion(null, facts())).toMatchObject({ ok: false })
  })
  it('digests the approved input stably and changes with the incident digest', () => {
    expect(inputDigest(facts())).toBe(inputDigest(facts()))
    const moved = facts({ incident: { ...facts().incident, digest: 'b'.repeat(64) } })
    expect(inputDigest(facts())).not.toBe(inputDigest(moved))
    expect(suggestionDigest(valid)).toBe(suggestionDigest({ ...valid }))
    expect(PROMPT_VERSION).toBe('v2')
  })
  it('extracts JSON from fenced model text and rejects prose', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(extractJson('no json here')).toBeNull()
  })
})

describe('labeled fixture provider', () => {
  const provider = new FixtureProvider()
  it('is labeled, not live, and returns a valid suggestion from observed facts', async () => {
    expect(provider.source).toBe('fixture')
    expect(provider.live).toBe(false)
    const out = await provider.suggest(facts())
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.suggestion.evidenceIds.every((id) => [EVENT_A, EVENT_B].includes(id))).toBe(true)
    expect(out.suggestion.checkId).toBe('c1')
  })
  it('generates the cart vector for the cart interface and refuses anything else', async () => {
    const total = await provider.generateCase({ id: 'c1', text: 'Total is zero' }, { module: 'src/cart.ts', exports: ['createCart', 'removeItem'] })
    expect(total).toMatchObject({ ok: true, vector: { criterionId: 'c1', module: 'src/cart.ts', op: 'removeItem', expect: { field: 'totalCents', value: 0 } } })
    const badge = await provider.generateCase({ id: 'c2', text: 'Badge is zero' }, { module: 'src/cart.ts', exports: ['createCart', 'removeItem'] })
    expect(badge).toMatchObject({ ok: true, vector: { expect: { field: 'badge', value: 0 } } })
    const other = await provider.generateCase({ id: 'c1', text: 'Whatever' }, { module: 'src/other.ts', exports: ['doThing'] })
    expect(other).toMatchObject({ ok: false, code: 'unsupported' })
  })
})

type Reply = (url: string, body: string) => { status?: number; body: string } | 'hang'
const servers: Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r))
})

async function fakeProvider(reply: Reply, opts: { timeoutMs?: number } = {}) {
  let attempts = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const out = reply(req.url ?? '', body)
      if (out === 'hang') return // never answers: the deadline must fire
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
      res.end(out.body)
    })
  })
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  const provider = new FireworksProvider({
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: opts.timeoutMs ?? 2000,
    onAttempt: () => (attempts += 1),
  })
  return { provider, attempts: () => attempts }
}

const chat = (content: string, status = 200) => ({ status, body: JSON.stringify(status === 200 ? { choices: [{ message: { content } }] } : { error: { message: 'nope' } }) })

describe('Fireworks provider (model auto) with a local stand-in', () => {
  it('returns a validated suggestion from structured JSON and sends only the approved summary', async () => {
    const { provider } = await fakeProvider(() => chat(JSON.stringify(valid)))
    const out = await provider.suggest(facts())
    expect(out).toMatchObject({ ok: true })
    if (out.ok) expect(out.suggestion.checkId).toBe('c2')
    expect(provider.label).toBe('Fireworks Nexus (auto)')
  })
  it('rejects invalid JSON, a fake citation and a recycled attempt', async () => {
    const bad = await fakeProvider(() => chat('not json at all'))
    expect(await bad.provider.suggest(facts())).toMatchObject({ ok: false, code: 'invalid_response' })

    const fake = await fakeProvider(() => chat(JSON.stringify({ ...valid, evidenceIds: ['99999999-9999-4999-8999-999999999999'] })))
    expect(await fake.provider.suggest(facts())).toMatchObject({ ok: false, code: 'invalid_response' })

    const recycled = await fakeProvider(() => chat(JSON.stringify({ ...valid, checkId: 'c9' })))
    expect(await recycled.provider.suggest(facts())).toMatchObject({ ok: false, code: 'invalid_response' })
  })
  it('reads content parts and reasoning-model replies instead of failing on null content', async () => {
    const parts = await fakeProvider(() => ({
      body: JSON.stringify({ choices: [{ message: { content: [{ type: 'text', text: JSON.stringify(valid) }] }, finish_reason: 'stop' }] }),
    }))
    expect(await parts.provider.suggest(facts())).toMatchObject({ ok: true })

    const reasoning = await fakeProvider(() => ({
      body: JSON.stringify({ choices: [{ message: { content: null, reasoning_content: JSON.stringify(valid) }, finish_reason: 'stop' }] }),
    }))
    expect(await reasoning.provider.suggest(facts())).toMatchObject({ ok: true })
  })
  it('names the finish reason when a reply has no content at all', async () => {
    const empty = await fakeProvider(() => ({
      body: JSON.stringify({ choices: [{ message: { content: null }, finish_reason: 'length' }] }),
    }))
    const out = await empty.provider.suggest(facts())
    expect(out).toMatchObject({ ok: false, code: 'provider_error' })
    if (!out.ok) expect(out.message).toContain('finish_reason: length')
  })
  it('times out after the deadline, retries once, and counts both attempts', async () => {
    const { provider, attempts } = await fakeProvider(() => 'hang', { timeoutMs: 150 })
    const out = await provider.suggest(facts())
    expect(out).toMatchObject({ ok: false, code: 'timeout' })
    expect(attempts()).toBe(2)
  })
  it('refuses to start when the task budget is exhausted', async () => {
    const budgeted = new FireworksProvider({ apiKey: 'test-key', baseUrl: 'http://127.0.0.1:1', remainingCalls: () => 0 })
    expect(await budgeted.suggest(facts())).toMatchObject({ ok: false, code: 'budget_exhausted' })
  })
  it('reports a missing key instead of pretending to answer', async () => {
    const provider = new FireworksProvider({})
    const out = await provider.suggest(facts())
    expect(out).toMatchObject({ ok: false, code: 'provider_error' })
    if (!out.ok) expect(out.message).toContain('FIREWORKS_API_KEY')
  })
})
