import { posix, win32 } from 'node:path'

export const OUTSIDE = '(outside workspace)'

/**
 * Workspace-relative path with forward slashes, or null when it falls outside the root.
 * Pure: the caller resolves symlinks first when that matters.
 */
export function toRelative(root: string, path: string, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? win32 : posix
  const rel = p.relative(root, p.resolve(root, path))
  if (rel === '') return '.'
  if (rel === '..' || rel.startsWith('..' + p.sep) || p.isAbsolute(rel)) return null
  return rel.split(p.sep).join('/')
}
