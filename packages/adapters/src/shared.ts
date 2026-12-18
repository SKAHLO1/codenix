import type { Observation } from '@codenix/contracts'
import { excerpt, parseTestCounts, redact, stripAnsi, touchesSensitiveFile } from '@codenix/core'
import type { ParseContext, Parsed } from './types'

export type Json = Record<string, unknown>
export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
export const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)

type Header = { sessionId: string; cwd: string; event: string; raw: Json }

export function readHeader(raw: unknown): Header | { diagnostic: string } {
  if (!isObject(raw)) return { diagnostic: 'Hook input was not a JSON object.' }
  const sessionId = str(raw.session_id)
  const cwd = str(raw.cwd)
  const event = str(raw.hook_event_name)
  if (!sessionId || !cwd || !event) return { diagnostic: 'Hook input is missing session_id, cwd or hook_event_name.' }
  return { sessionId, cwd, event, raw }
}

/** Host-supplied names appear in diagnostics, so keep them short and inert. */
export const unrecognized = (event: string): Parsed => ({
  ok: false,
  diagnostic: `Unrecognized hook event "${event.replace(/[^\w.-]/g, '?').slice(0, 60)}" was ignored.`,
})

export const sanitizeCommand = (command: string, ctx: ParseContext) => excerpt(redact(stripAnsi(command), ctx), 1000).text

/** Redacts before truncating, so a secret cut in half cannot slip through. */
export function sanitizeOutput(command: string, output: string, ctx: ParseContext) {
  const text = stripAnsi(output).replace(/\r\n/g, '\n').trim()
  if (touchesSensitiveFile(command)) {
    return { text: '[output withheld: the command touches a credential file]', truncated: false, tests: undefined }
  }
  return { ...excerpt(redact(text, ctx)), tests: parseTestCounts(text) }
}

export function toolPaths(input: Json): string[] {
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path)
  return path ? [path] : []
}

/** Paths named in an apply_patch body. */
export function patchPaths(patch: string): string[] {
  const found = patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)
  return [...new Set([...found].map((m) => m[1]!.trim()))].slice(0, 200)
}

export function withOutput(base: Observation, out: ReturnType<typeof sanitizeOutput>, failed: boolean): Observation {
  return {
    ...base,
    ...(out.text ? { [failed ? 'errorExcerpt' : 'outputExcerpt']: out.text } : {}),
    ...(out.truncated ? { truncated: true } : {}),
    ...(out.tests ? { tests: out.tests } : {}),
  }
}
