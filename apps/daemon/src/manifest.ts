import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { EventV1, PathHash, Task } from '@codenix/contracts'
import { canonicalJson, OUTSIDE, sha256Hex, toRelative, touchesSensitiveFile } from '@codenix/core'
import { manifestFiles } from './git'

const MAX_HASH_BYTES = 8 * 1024 * 1024

/** SHA-256 of a workspace file, read locally by the daemon. Never taken from a hook payload. */
export function hashFile(root: string, rel: string): string | null {
  if (touchesSensitiveFile(rel)) return null
  try {
    const abs = join(root, rel)
    const stat = statSync(abs)
    if (!stat.isFile()) return null
    if (stat.size > MAX_HASH_BYTES) return sha256Hex(`large:${stat.size}`)
    return createHash('sha256').update(readFileSync(abs)).digest('hex')
  } catch {
    return null
  }
}

/** Included files with their content hashes. Missing files keep a null hash as a marker. */
export function manifest(root: string, scope: string[]): PathHash[] {
  return manifestFiles(root, scope).map((path) => ({ path, sha256: hashFile(root, path) }))
}

/** Hash over sorted path/content pairs. A missing file hashes as "missing", so deletion changes the digest. */
export function manifestDigest(files: PathHash[]): string {
  const pairs = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => [f.path, f.sha256 ?? 'missing'])
  return sha256Hex(canonicalJson(pairs))
}

export type Relevant = { digest: string; paths: string[]; confidence: 'high' | 'low' }

/** Named exports of a workspace module, read locally. Used to constrain generated test vectors. */
export function exportNames(root: string, module: string): string[] {
  try {
    const text = readFileSync(join(root, module), 'utf8')
    const names = [
      ...text.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g),
      ...text.matchAll(/export\s+const\s+([A-Za-z_$][\w$]*)/g),
    ].map((m) => m[1]!)
    return [...new Set(names)].slice(0, 100)
  } catch {
    return []
  }
}

/**
 * The file digest that decides whether two failures saw the same workspace state.
 * 1. Paths the action itself named (edits, writes, reads).
 * 2. Paths written in the command that exist in the workspace.
 * 3. The whole included manifest, with lowered confidence.
 */
export function relevantDigest(root: string, task: Task, event: EventV1): Relevant {
  const direct = [...new Set(event.paths.filter((p) => p && p !== OUTSIDE && p !== '.'))].sort()
  if (direct.length) {
    return { digest: manifestDigest(direct.map((path) => ({ path, sha256: hashFile(root, path) }))), paths: direct, confidence: 'high' }
  }
  const tokens = (event.operation ?? '')
    .split(/[\s"'`|;&<>()]+/)
    .map((t) => t.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(?::\d+)?$/, ''))
  const found: string[] = []
  for (const token of tokens) {
    if (!token || token.startsWith('-') || token.startsWith('/') || /^[a-z]:/i.test(token) || token.includes('..')) continue
    const rel = toRelative(root, join(root, token))
    if (!rel || rel === '.' || touchesSensitiveFile(rel)) continue
    try {
      if (statSync(join(root, rel)).isFile()) found.push(rel)
    } catch {
      // Not a path in this workspace.
    }
  }
  const unique = [...new Set(found)].sort().slice(0, 10)
  if (unique.length) {
    return { digest: manifestDigest(unique.map((path) => ({ path, sha256: hashFile(root, path) }))), paths: unique, confidence: 'high' }
  }
  // Relevance is uncertain: use the whole included manifest and lower confidence.
  return { digest: manifestDigest(manifest(root, task.scope)), paths: [], confidence: 'low' }
}
