import { describe, expect, it } from 'vitest'
import { excerpt, parseTestCounts, redact, stripAnsi, touchesSensitiveFile, toRelative } from '../src'

describe('redact', () => {
  // Assembled at runtime so secret scanners do not flag this file.
  const fake = 'a1B2c3D4e5F6g7H8i9J0k1L2'
  it.each([
    ['provider key', `sk-${fake}`],
    ['Fireworks key', `fw_${fake}`],
    ['GitHub token', `ghp_${fake}`],
    ['bearer header', `Authorization: Bearer ${fake}`],
    ['env assignment', `FIREWORKS_API_KEY=${fake}`],
    ['JSON field', `{"client_secret": "${fake}"}`],
    ['flag', `login --password ${fake}`],
    ['URL credentials', `postgres://admin:${fake}@db.local/x`],
    ['private key', `-----BEGIN RSA PRIVATE KEY-----\n${fake}\n-----END RSA PRIVATE KEY-----`],
    ['cut-off private key', `-----BEGIN PRIVATE KEY-----\n${fake}`],
  ])('masks a %s', (_name, text) => {
    expect(redact(text)).not.toContain(fake)
    expect(redact(text)).toContain('[redacted]')
  })
  it('leaves ordinary test output alone', () => {
    const text = 'AssertionError: expected 1 to be +0\n Tests  1 failed | 11 passed (12)\n at src/cart.ts:24:10'
    expect(redact(text)).toBe(text)
  })
  it.each(['C:\\Users\\dev\\app\\a.ts', 'C:/Users/dev/app/a.ts', 'c:\\\\Users\\\\dev\\\\app', '/c/Users/dev/app'])(
    'hides the Windows home in %s',
    (path) => expect(redact(path, { home: 'C:\\Users\\dev' })).toMatch(/^~/),
  )
  it('hides a POSIX home without touching similar names', () => {
    expect(redact('/home/dev/app', { home: '/home/dev' })).toBe('~/app')
    expect(redact('/home/devon/app', { home: '/home/dev' })).toBe('/home/devon/app')
  })
})

it('recognizes commands that touch credential files', () => {
  for (const c of ['cat .env', 'cat apps/api/.env.local', 'type C:\\x\\id_rsa', 'cat server.pem | head']) {
    expect(touchesSensitiveFile(c)).toBe(true)
  }
  for (const c of ['pnpm test', 'cat src/environment.ts', 'node keyboard.js']) expect(touchesSensitiveFile(c)).toBe(false)
})

describe('excerpt', () => {
  it('keeps both ends within the byte limit', () => {
    const { text, truncated } = excerpt('START' + 'é'.repeat(9000) + 'END')
    expect(truncated).toBe(true)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(4096)
    expect(text).toMatch(/^START[\s\S]*END$/)
    expect(text).not.toContain('\uFFFD')
  })
  it('returns short text unchanged', () => expect(excerpt('ok')).toEqual({ text: 'ok', truncated: false }))
})

describe('parseTestCounts', () => {
  it.each([
    ['      Tests  1 failed | 11 passed (12)', { passed: 11, failed: 1, total: 12 }],
    ['      Tests  12 passed (12)', { passed: 12, failed: 0, total: 12 }],
    ['Tests:       1 failed, 2 passed, 3 total', { passed: 2, failed: 1, total: 3 }],
  ])('reads %s', (line, expected) => expect(parseTestCounts(line)).toEqual(expected))
  it('reports nothing without a summary', () => expect(parseTestCounts('Tests are great')).toBeUndefined())
})

it('strips terminal colors', () => expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red'))

it('computes workspace paths', () => {
  expect(toRelative('C:\\Work\\app', 'c:\\work\\app\\src\\a.ts', 'win32')).toBe('src/a.ts')
  expect(toRelative('C:\\work\\app', 'C:\\work\\app2\\a.ts', 'win32')).toBeNull()
  expect(toRelative('C:\\work\\app', 'D:\\a.ts', 'win32')).toBeNull()
  expect(toRelative('/w/app', '/w/app/..hidden', 'linux')).toBe('..hidden')
  expect(toRelative('/w/app', '/etc/passwd', 'linux')).toBeNull()
})
