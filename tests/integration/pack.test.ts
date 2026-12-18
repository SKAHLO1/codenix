// Checks the publishable "codenix" package: packed from the built repository, extracted
// outside it, and run with only its declared dependencies. Needs `pnpm build` first.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const root = resolve('.')
const built = existsSync(join(root, 'apps/web/dist/index.html')) && existsSync(join(root, 'apps/cli/dist/codenix.mjs'))
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version
const temp = built ? mkdtempSync(join(tmpdir(), 'codenix-pack-')) : ''
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
})

describe.skipIf(!built)('the codenix package', () => {
  it('packs, installs outside the repository and serves the dashboard', async () => {
    execFileSync(process.execPath, ['scripts/pack.mjs'], { cwd: root, stdio: 'pipe' })
    const tarball = join(root, 'pack', `codenix-${version}.tgz`)
    expect(existsSync(tarball)).toBe(true)

    execFileSync(tar, ['-xf', tarball, '-C', temp], { stdio: 'pipe' })
    const pkg = join(temp, 'package')
    expect(existsSync(join(pkg, 'dist/codenix.mjs'))).toBe(true)
    expect(existsSync(join(pkg, 'dist/codenix-hook.mjs'))).toBe(true)
    expect(existsSync(join(pkg, 'dist/web/index.html'))).toBe(true)
    expect(existsSync(join(pkg, 'runner-image/Dockerfile'))).toBe(true)

    const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')) as { name: string; bin: Record<string, string>; dependencies: Record<string, string> }
    expect(manifest.name).toBe('codenix')
    expect(manifest.bin.codenix).toBe('dist/codenix.mjs')
    expect(Object.keys(manifest.dependencies).sort()).toEqual(['@fastify/static', 'fastify', 'zod'])
    // The bundled CLI starts with a shebang so npm's bin shims can execute it.
    expect(readFileSync(join(pkg, 'dist/codenix.mjs'), 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true)

    // Resolution from the extracted package finds the three declared dependencies here.
    symlinkSync(join(root, 'apps/cli/node_modules'), join(temp, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

    const help = execFileSync(process.execPath, [join(pkg, 'dist/codenix.mjs'), '--help'], { encoding: 'utf8' })
    expect(help).toContain('codenix runner [build|status]')

    const home = join(temp, 'home')
    const daemon = spawn(process.execPath, [join(pkg, 'dist/codenix.mjs'), 'daemon', '--port', '0'], {
      env: { ...process.env, CODENIX_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const url = await new Promise<string>((done, fail) => {
        let out = ''
        const timer = setTimeout(() => fail(new Error(`The packaged daemon did not start: ${out}`)), 15_000)
        daemon.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString()
          const match = out.match(/http:\/\/127\.0\.0\.1:\d+/)
          if (match) {
            clearTimeout(timer)
            done(match[0])
          }
        })
        daemon.once('exit', (code) => fail(new Error(`The packaged daemon exited early (${code}): ${out}`)))
      })
      const page = await fetch(url)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('id="root"')
    } finally {
      daemon.kill()
    }
  })
})
