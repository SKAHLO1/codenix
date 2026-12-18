export const EXCERPT_BYTES = 4096
const MARK = '\n… [truncated] …\n'

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g

export const stripAnsi = (text: string) => text.replace(ANSI, '')

/** Keeps the start (error headline) and the end (summary) within a UTF-8 byte budget. */
export function excerpt(text: string, limit = EXCERPT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limit) return { text, truncated: false }
  const room = limit - Buffer.byteLength(MARK)
  const head = Math.floor(room / 3)
  let start = bytes.length - (room - head)
  let end = head
  // Never cut inside a multibyte character: continuation bytes look like 10xxxxxx.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return { text: bytes.toString('utf8', 0, end) + MARK + bytes.toString('utf8', start), truncated: true }
}
