// Runs Vitest once and prints its JSON report between markers, so stray output cannot be mistaken for results.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'

mkdirSync('/tmp/vite-temp', { recursive: true })
const out = '/tmp/codenix-result.json'
const run = spawnSync(
  process.execPath,
  ['/runner/node_modules/vitest/vitest.mjs', 'run', '--config', '/runner/vitest.config.mjs', '--reporter=json', `--outputFile=${out}`],
  // The root filesystem is read-only, so every tool state directory goes to /tmp.
  { cwd: '/runner/work', stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, HOME: '/tmp', XDG_DATA_HOME: '/tmp/.local/share' } },
)
process.stdout.write('@@CODENIX_RESULT_BEGIN@@\n')
process.stdout.write(existsSync(out) ? readFileSync(out, 'utf8') : JSON.stringify({ missing: true }))
process.stdout.write('\n@@CODENIX_RESULT_END@@\n')
process.exit(run.status ?? 1)
