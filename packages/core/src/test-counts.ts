import type { TestCounts } from '@codenix/contracts'

/** Reads the Vitest/Jest "Tests" summary line. Returns undefined rather than guessing. */
export function parseTestCounts(output: string): TestCounts | undefined {
  const line = output.split('\n').findLast((l) => /^\s*Tests:?\s+\d+ \w+/.test(l))
  if (!line) return undefined
  const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0)
  const passed = count('passed')
  const failed = count('failed')
  const total = Number(/\((\d+)\)/.exec(line)?.[1] ?? /(\d+) total/.exec(line)?.[1] ?? passed + failed)
  return { passed, failed, total }
}
