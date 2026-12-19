// Assembles the publishable "codenix" package: the bundled CLI, the hook bridge,
// the dashboard files and the Docker runner image context. Run `pnpm package`
// (which builds first), or `node scripts/pack.mjs` after a build.
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'pack')
const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'))

const rootPkg = readJson('package.json')
const cliPkg = readJson('apps/cli/package.json')
// Workspace packages are already bundled into dist/codenix.mjs; only the externals are dependencies.
const dependencies = Object.fromEntries(Object.entries(cliPkg.dependencies).filter(([name]) => !name.startsWith('@codenix/')))

const required = [
  'apps/cli/dist/codenix.mjs',
  'apps/cli/dist/codenix-hook.mjs',
  'apps/web/dist/index.html',
  'packages/runner/image/Dockerfile',
]
for (const file of required) {
  if (!existsSync(join(root, file))) {
    console.error(`Missing ${file}. Run "pnpm build" first.`)
    process.exit(1)
  }
}

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, 'dist'), { recursive: true })

cpSync(join(root, 'apps/cli/dist/codenix.mjs'), join(out, 'dist/codenix.mjs'))
cpSync(join(root, 'apps/cli/dist/codenix-hook.mjs'), join(out, 'dist/codenix-hook.mjs'))
cpSync(join(root, 'apps/web/dist'), join(out, 'dist/web'), { recursive: true })
cpSync(join(root, 'packages/runner/image'), join(out, 'runner-image'), {
  recursive: true,
  filter: (source) => !/[\\/]node_modules([\\/]|$)/.test(source),
})
// npm renders this README on the package page, where repo-relative links do not resolve.
// Point images and docs at the GitHub repository so the page shows them.
const repo = 'https://github.com/SKAHLO1/codenix'
const readme = readFileSync(join(root, 'README.md'), 'utf8')
  .replace(/\]\(docs\/images\/([^)]+)\)/g, `](${repo}/raw/main/docs/images/$1)`)
  .replace(/\]\(docs\/([^)]+\.md)\)/g, `](${repo}/blob/main/docs/$1)`)
writeFileSync(join(out, 'README.md'), readme)
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'))
chmodSync(join(out, 'dist/codenix.mjs'), 0o755)

const manifest = {
  name: 'codenix',
  version: rootPkg.version,
  description: 'Watch a coding agent while it works, catch repeated failures, suggest a validated next step, and hand the task over to another agent in one command.',
  keywords: ['coding-agents', 'claude-code', 'codex', 'cli', 'handoff', 'developer-tools', 'ai-agents', 'observability', 'fireworks'],
  homepage: `${repo}#readme`,
  repository: { type: 'git', url: `git+${repo}.git` },
  bugs: { url: `${repo}/issues` },
  license: 'MIT',
  type: 'module',
  bin: { codenix: 'dist/codenix.mjs' },
  files: ['dist', 'runner-image', 'README.md'],
  engines: rootPkg.engines,
  dependencies,
}
writeFileSync(join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')

const packed = execFileSync('npm', ['pack', '--json'], { cwd: out, encoding: 'utf8', shell: process.platform === 'win32' })
const [info] = JSON.parse(packed)
console.log(`Packed ${join(out, info.filename)} (${info.size} bytes, ${info.entryCount} files)`)
