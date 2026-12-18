# Codenix

Codenix watches a coding agent while it works and shows you where it gets stuck. It runs entirely on your computer.

**Status: early build.** You can watch Claude Code or Codex CLI live, see repeated failures grouped into one incident, save checkpoints and export or import a handoff. Verification and automatic recovery are not built yet. Codex shell results carry no exit code, so repeated-failure detection only works where the agent reports one (Claude Code today). See [docs/progress.md](docs/progress.md).

## Set up

You need Git, Node.js 22.13 or newer, and pnpm 10.

```sh
pnpm install
pnpm build
pnpm codenix daemon
```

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
