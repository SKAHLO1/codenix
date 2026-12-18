import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { touchesSensitiveFile } from '@codenix/core'
import { HttpError } from './errors'

const run = promisify(execFile)

function checkScope(scope: string[]) {
  for (const entry of scope) {
    if (/^[:/\\]|^[a-z]:|(^|[\\/])\.\.([\\/]|$)/i.test(entry)) {
      throw new HttpError(422, 'bad_scope', `"${entry}" must be a path or pattern inside the repository.`)
    }
  }
}

/** Outputs and Codenix data never belong in a manifest, even when they sit inside the repository. */
const EXCLUDED_DIRS = /^(?:handoff|\.codenix)\//
export const manifestable = (files: string[]) => files.filter((f) => !touchesSensitiveFile(f) && !EXCLUDED_DIRS.test(f))

/**
 * The same list as listFiles, synchronously, for manifests and digests built inside a
 * synchronous ingest step. Never used for agent-supplied input validation.
 */
export function manifestFiles(root: string, scope: string[]): string[] {
  checkScope(scope)
  const specs = scope.map((s) => `:(glob)${s.replace(/\\/g, '/')}`)
  const out = execFileSync(
    'git',
    ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '-co', '--exclude-standard', '--', ...specs, ...scope.filter((s) => !/[*?[]/.test(s))],
    { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 },
  )
  return manifestable([...new Set(out.split('\0').filter(Boolean))].sort())
}

/** True when the commit exists in this repository. Used to validate a handoff baseline. */
export function hasCommit(root: string, sha: string): boolean {
  try {
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', '-e', `${sha}^{commit}`], { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

/**
 * Extracts the committed tree of a revision into a fresh directory, from local Git objects
 * only. The developer's checkout is never touched or reset.
 */
export async function archiveTree(root: string, sha: string, outDir: string, tarFile: string) {
  await run('git', ['-c', 'core.fsmonitor=false', 'archive', '--format=tar', `--output=${tarFile}`, sha], { cwd: root, windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 })
  // bsdtar on Windows (not a GNU tar that may sit earlier in PATH and read "C:" as a remote host).
  // It unpacks without executing anything from the archive.
  const tar = process.platform === 'win32' ? `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\tar.exe` : 'tar'
  await run(tar, ['-xf', tarFile, '-C', outDir], { windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 })
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  // A repository's own config must not be able to start programs from here.
  const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024,
  })
  return stdout
}

export async function inspectRepo(path: string) {
  let root: string
  try {
    root = realpathSync.native((await git(path, 'rev-parse', '--show-toplevel')).trim())
  } catch {
    throw new HttpError(422, 'not_a_repository', 'That folder is not inside a local Git repository.')
  }
  const roots = await git(root, 'rev-list', '--max-parents=0', 'HEAD').catch(() => {
    throw new HttpError(422, 'no_commits', 'The repository has no commits yet. Make one so Codenix has a baseline.')
  })
  // Root commits identify a repository across clones without recording a remote URL.
  const repoId = createHash('sha256').update(roots.trim().split('\n').sort().join('\n')).digest('hex')
  return { root, name: basename(root), repoId }
}

export async function resolveBase(root: string, base: string) {
  const sha = await git(root, 'rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).catch(() => {
    throw new HttpError(422, 'unknown_base', `"${base}" does not name a commit in this repository.`)
  })
  const branch = (await git(root, 'branch', '--show-current')).trim()
  return { baseSha: sha.trim(), branch: branch || null }
}

/** Tracked and untracked files a task would include. Credential files are never listed as included. */
export async function listFiles(root: string, scope: string[]) {
  checkScope(scope)
  const specs = scope.map((s) => `:(glob)${s.replace(/\\/g, '/')}`)
  // A bare directory should include its contents, which a glob pathspec alone does not.
  const out = await git(root, 'ls-files', '-z', '-co', '--exclude-standard', '--', ...specs, ...scope.filter((s) => !/[*?[]/.test(s)))
  const all = [...new Set(out.split('\0').filter(Boolean))].sort()
  const files = all.filter((f) => !touchesSensitiveFile(f))
  return { files, withheld: all.length - files.length }
}
