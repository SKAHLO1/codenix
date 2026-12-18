import { describe, expect, it } from 'vitest'
import { dockerArgs, readReport, runTests } from '../src'

const wrap = (body: string) => `noise\n@@CODENIX_RESULT_BEGIN@@\n${body}\n@@CODENIX_RESULT_END@@\n`

describe('runner report parsing', () => {
  it('reads passed and failed assertions with relative paths', () => {
    const r = readReport(
      wrap(JSON.stringify({
        testResults: [{
          name: '/runner/work/test/c.test.ts', status: 'failed',
          assertionResults: [
            { fullName: 'a', status: 'passed', failureMessages: [] },
            { fullName: 'b', status: 'failed', failureMessages: ['\x1b[31mAssertionError: expected 1 to be 0\x1b[0m\n    at x'] },
            { fullName: 'c', status: 'pending' },
          ],
        }],
      })),
    )
    expect(r).toEqual({
      ok: true,
      tests: [
        { file: 'test/c.test.ts', name: 'a', status: 'passed' },
        { file: 'test/c.test.ts', name: 'b', status: 'failed', failure: 'AssertionError: expected 1 to be 0\n    at x' },
        { file: 'test/c.test.ts', name: 'c', status: 'skipped' },
      ],
    })
  })
  it('turns a file that failed to load into a failure, not an empty pass', () => {
    const r = readReport(wrap(JSON.stringify({ testResults: [{ name: '/runner/work/t.test.ts', status: 'failed', message: 'Cannot find module', assertionResults: [] }] })))
    expect(r).toMatchObject({ ok: true, tests: [{ status: 'failed', name: '(file failed to load)', failure: 'Cannot find module' }] })
  })
  it.each([['no markers', 'plain'], ['bad json', wrap('{')], ['vitest never started', wrap('{"missing":true}')]])('rejects %s', (_, out) =>
    expect(readReport(out).ok).toBe(false),
  )
})

describe('container settings', () => {
  const args = dockerArgs('n', '/snap', 'img', { A: '1' })
  it('isolates the run', () => {
    for (const flag of [['--network', 'none'], ['--user', '1000:1000'], ['--cap-drop', 'ALL'], ['--pids-limit', '128'], ['--memory', '512m']])
      expect(args.join(' ')).toContain(flag.join(' '))
    expect(args).toContain('--read-only')
    expect(args.find((a) => a.endsWith(':/runner/work:ro'))).toBeTruthy()
  })
  it('never mounts the Docker socket or passes host secrets', () => {
    expect(args.join(' ')).not.toMatch(/docker\.sock|FIREWORKS|API_KEY|TOKEN/i)
  })
})

describe('missing Docker', () => {
  it('reports unavailable and never runs outside the sandbox', async () => {
    const r = await runTests({ snapshotDir: '.', docker: 'codenix-no-such-docker' })
    expect(r).toMatchObject({ status: 'unavailable', tests: [] })
  })
})
