import { createHash } from 'node:crypto'

/**
 * JSON with object keys sorted at every level and undefined members dropped.
 * Two structurally equal values always serialize to the same bytes, so digests stay stable.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return '[' + value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']'
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}'
}

export const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')

/** Hash of a payload with the named field left out. Used for every digest in Codenix. */
export function digestOf(value: Record<string, unknown>, omit = 'digest'): string {
  const { [omit]: _omitted, ...rest } = value
  return sha256Hex(canonicalJson(rest))
}
