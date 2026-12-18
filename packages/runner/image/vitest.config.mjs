// Trusted config. The snapshot's own vitest or vite config is never loaded.
import { defineConfig } from 'vitest/config'

export default defineConfig({
  cacheDir: '/tmp/vite',
  test: {
    root: '/runner/work',
    include: (process.env.CODENIX_INCLUDE ?? 'test/**/*.test.ts').split(',').filter(Boolean),
    pool: 'forks',
    fileParallelism: false,
    testTimeout: Number(process.env.CODENIX_TEST_TIMEOUT_MS ?? 10_000),
    watch: false,
    allowOnly: false,
    passWithNoTests: false,
  },
})
