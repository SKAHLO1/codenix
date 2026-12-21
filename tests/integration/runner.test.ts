// Runs real containers. Needs Docker and the image from "pnpm runner:image"; otherwise every case is skipped and says why.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runnerStatus, runTests } from '@codenix/runner'

const ready = await runnerStatus()
const cart = new URL('../../fixtures/cart/', import.meta.url)
const dirs: string[] = []

function snapshot(revision: 'src' | 'partial' | 'fixed', extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'codenix-snap-'))
  dirs.push(dir)
  cpSync(new URL('src', cart), join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'test'))
  cpSync(new URL('test/cart.test.ts', cart), join(dir, 'test/cart.test.ts'))
  if (revision !== 'src') cpSync(new URL(`revisions/${revision}.ts`, cart), join(dir, 'src/cart.ts'))
  for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text)
  return dir
}

const criterion = `import { expect, it } from 'vitest'
import { createCart, removeItem } from '../src/cart'
const one = createCart([{ id: 'mug', name: 'Mug', priceCents: 1200, quantity: 1 }])
it('C1 total is zero after removing the last item', () => expect(removeItem(one, 'mug').totalCents).toBe(0))
it('C2 badge is zero after removing the last item', () => expect(removeItem(one, 'mug').badge).toBe(0))
`

afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

describe.skipIf(!ready.ok)(`isolated runner${ready.ok ? '' : ` (skipped: ${ready.reason})`}`, () => {
  it('fails both criteria on the original defect while the existing suite passes', async () => {
    const r = await runTests({ snapshotDir: snapshot('src', { 'test/criteria.test.ts': criterion }) })
    expect(r.status).toBe('failed')
    expect(r.tests.filter((t) => t.file === 'test/cart.test.ts').every((t) => t.status === 'passed')).toBe(true)
    expect(r.tests.filter((t) => t.status === 'failed').map((t) => t.name)).toEqual([
      'C1 total is zero after removing the last item',
      'C2 badge is zero after removing the last item',
    ])
    expect(r.tests.find((t) => t.name.startsWith('C1'))!.failure).toContain('expected 1200 to be +0')
  })

  it('proves one criterion on the partial revision', async () => {
    const r = await runTests({ snapshotDir: snapshot('partial', { 'test/criteria.test.ts': criterion }) })
    expect(r.tests.filter((t) => t.name.startsWith('C')).map((t) => [t.name.slice(0, 2), t.status])).toEqual([['C1', 'passed'], ['C2', 'failed']])
  })

  it('passes everything on the fixed revision', async () => {
    const r = await runTests({ snapshotDir: snapshot('fixed', { 'test/criteria.test.ts': criterion }) })
    expect(r).toMatchObject({ status: 'passed', exitCode: 0 })
    expect(r.tests).toHaveLength(8)
  })

  it('reports a missing import as a failure, never as green', async () => {
    const r = await runTests({ snapshotDir: snapshot('fixed', { 'test/broken.test.ts': "import { nope } from '../src/missing'\nit('x', () => nope())\n" }) })
    expect(r.status).toBe('failed')
    expect(r.tests.find((t) => t.file === 'test/broken.test.ts')).toMatchObject({ status: 'failed' })
  })

  it('has no network', async () => {
    const probe = `import { expect, it } from 'vitest'
import { lookup } from 'node:dns/promises'
it('offline', async () => { await expect(lookup('example.com')).rejects.toThrow() })
`
    const r = await runTests({ snapshotDir: snapshot('fixed', { 'test/net.test.ts': probe }), include: ['test/net.test.ts'] })
    expect(r).toMatchObject({ status: 'passed', tests: [{ name: 'offline', status: 'passed' }] })
  })

  it('kills a run that exceeds its time limit and leaves no container behind', async () => {
    const hang = "import { it } from 'vitest'\nit('hangs', () => { for (;;) {} })\n"
    // Suites run in parallel workers, so only containers this run created count against it.
    const running = () =>
      execFileSync('docker', ['ps', '-a', '--filter', 'name=codenix-run-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean)
    const before = new Set(running())
    const r = await runTests({ snapshotDir: snapshot('fixed', { 'test/hang.test.ts': hang }), include: ['test/hang.test.ts'], timeoutMs: 8_000, testTimeoutMs: 60_000 })
    expect(r.status).toBe('timeout')
    expect(r.durationMs).toBeLessThan(20_000)
    // Docker removes --rm containers asynchronously; poll briefly so a neighbour's cleanup is not mistaken for ours.
    const clean = async () => {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        if (running().every((name) => before.has(name))) return true
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      return false
    }
    expect(await clean()).toBe(true)
  }, 40_000)
})
