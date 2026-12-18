# Codenix

Codenix watches a coding agent while it works and shows you where it gets stuck. It runs entirely on your computer.

**Status: early build.** You can watch Claude Code or Codex CLI live, see repeated failures grouped into one incident, get a validated suggestion, save checkpoints, export or import a handoff, verify a fix with the same new test on both snapshots inside an isolated Docker runner, and let automatic recovery send one corrective instruction at the next Claude Code Stop and verify the result. Codex shell results carry no exit code; run tests through `codenix wrap` so failures are observed, and Codex recovery delivery stays off until its Stop continuation is verified. See [docs/progress.md](docs/progress.md).

## Set up

You need Git, Node.js 22.13 or newer, and pnpm 10.

```sh
pnpm install
pnpm build
pnpm codenix daemon
```

### Or install it as a package

`pnpm package` builds and packs everything into `pack/codenix-0.1.0.tgz`: the CLI, the hook bridge, the dashboard and the runner image files. Install that tarball and call `codenix` directly, without the repository:

```sh
npm install -g ./pack/codenix-0.1.0.tgz    # once published: npm install -g codenix
codenix runner build                       # once: builds the pinned Docker test runner image
codenix daemon
codenix open                               # in a second terminal
```

The rest of this file writes `pnpm codenix ...`, which runs the same CLI from the repository; from an installed package the commands are just `codenix ...`.

Leave that running. In a second terminal, get a sign-in code and the dashboard address:

```sh
pnpm codenix open
```

To see it without an agent, run `pnpm codenix replay`. The sample is made up and always labeled.

## Watch an agent

Use `--repo` to point at the repository your agent works in. It needs at least one commit.

```sh
pnpm codenix start --repo ../my-app --objective "Fix the empty cart" --criterion "Total is zero"
pnpm codenix connect claude --repo ../my-app
pnpm codenix connect claude --repo ../my-app --apply
```

Without `--apply`, `connect` only shows the change it would make. `pnpm codenix disconnect claude --repo ../my-app` removes the Codenix hooks and leaves your other settings alone. `pnpm codenix --help` lists every command.

Save a checkpoint or hand the task to the other agent:

```sh
pnpm codenix checkpoint --repo ../my-app
pnpm codenix handoff --to codex --out ./handoff --repo ../my-app
pnpm codenix handoff --from ./handoff --repo ../my-app   # review, then add --yes to import
```

The next session of the target agent shows the reviewed brief as a start event in its stream.

Verify a fix, control recovery, or observe a command's exit status:

```sh
pnpm codenix verify --repo ../my-app                       # needs Docker and `codenix runner build` (in the repo: `pnpm runner:image`)
pnpm codenix recovery on --include src --repo ../my-app    # automatic mode, reviewed scope
pnpm codenix recovery off --repo ../my-app
pnpm codenix wrap --agent codex -- pnpm vitest run         # run inside the agent's shell
```

Suggestions come from Fireworks Nexus (model `auto`) when `FIREWORKS_API_KEY` is set as a server-side environment variable for the daemon; otherwise a clearly labeled local fixture provider is used and nothing leaves the machine.

## Privacy

- The service listens on `127.0.0.1` only and needs a sign-in code or a local token.
- It saves commands, file names and up to 4 KB of command output per event, for 7 days.
- It masks text that looks like a secret before saving. Pattern matching can miss unusual formats.
- It does not save file contents read or written by the agent, or your conversation. Output of a shell command that prints a file is command output, so an excerpt of it is saved. Output is withheld when the command names a credential file.
- Nothing is sent to a model or any other service.

Data is stored in `%LOCALAPPDATA%\Codenix` on Windows, `~/Library/Application Support/Codenix` on macOS and `~/.local/share/codenix` on Linux. Set `CODENIX_HOME` to use another folder.

## How it fits together

```text
agent hook -> codenix-hook (redacts, then sends) -> daemon -> SQLite -> live stream -> dashboard
```

| Folder | Purpose |
|---|---|
| `apps/cli` | Commands, hook installer and the hook bridge |
| `apps/daemon` | Local service, sign-in, live stream |
| `apps/web` | Dashboard |
| `packages/contracts` | Shared schemas and types |
| `packages/core` | Redaction and other pure logic |
| `packages/adapters` | Claude Code and Codex CLI hook formats |
| `packages/storage` | SQLite database |
| `fixtures/cart` | Sample module with a deliberate bug |

`pnpm check` runs lint, types, tests and the build. `pnpm measure` times the hook and the live stream.

## If something looks wrong

- Run `pnpm codenix doctor --repo ../my-app`.
- "Activity missing" in the dashboard means hook events did not arrive, usually because the daemon was stopped.
- If an agent session is not attached, more than one task is active, or none is. Attach it from the dashboard, or close the extra task.

Built with Fastify, Zod, React, Vite, Vitest, esbuild and TypeScript.
