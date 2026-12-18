// Bundles workspace packages into two entry points. The hook bridge must stay
// dependency-free: it starts once per agent tool call.
import { build } from 'esbuild'

const shared = { bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' }
await build({
  ...shared,
  entryPoints: { codenix: 'apps/cli/src/main.ts' },
  outdir: 'apps/cli/dist',
  outExtension: { '.js': '.mjs' },
  banner: { js: '#!/usr/bin/env node' },
  external: ['fastify', '@fastify/static', 'zod'],
})
await build({
  ...shared,
  entryPoints: { 'codenix-hook': 'apps/cli/src/hook.ts' },
  outdir: 'apps/cli/dist',
  outExtension: { '.js': '.mjs' },
  minify: true,
})
