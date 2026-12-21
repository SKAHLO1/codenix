# Codenix

**A local reliability layer for coding agents.** Codenix watches Claude Code or Codex CLI while it works, turns repeated failures into one incident, suggests a validated next step, saves checkpoints and handoffs, and proves a fix with the same generated regression test run against the buggy baseline and the candidate inside an isolated Docker sandbox.

Everything runs on your machine. Nothing is sent anywhere except the minimal approved summary sent to Fireworks Nexus when you configure a key.

![Codenix session overview](docs/images/overview.jpg)

## Why

Coding agents get stuck in loops: the same command fails, the agent retries, the error does not change. Codenix makes that visible and actionable:

- **Detect** — three identical failures within 120 seconds on unchanged files open one incident instead of flooding the stream.
- **Suggest** — a model call (Fireworks Nexus `auto`, or a clearly labeled local fixture when no key is set) proposes a hypothesis and next action that must cite real evidence, a real criterion and in-scope paths. Invalid answers are rejected locally.
- **Preserve** — checkpoints capture the task, criteria, scope and file state at start, incident, pre-intervention, handoff and verification; handoff bundles move a task between agents with a digest, drift check and untrusted-text sanitization. Switching agents is one command and spends no model tokens: the brief is built from stored facts by the daemon, not written by an agent.
- **Verify** — Codenix generates a declarative test vector per criterion, renders one frozen Vitest file, and runs the same bytes against an immutable baseline and the current candidate in a pinned offline container. The verdict is `verified` only when every criterion fails on the baseline and passes on the candidate and the existing suite is clean.
- **Recover, with limits** — assisted by default. In automatic mode (opt-in per task with a confirmed file scope) Codenix sends at most one corrective instruction per incident, two per task, within 120 seconds, claimed inside the Stop event's transaction so a crash or duplicate callback can never deliver twice.

## Interface

| Incidents and suggestions | Verification report |
|---|---|
| ![Incidents page with a repeated-failure incident and a labeled suggestion](docs/images/incidents.jpg) | ![Verification page showing a verified report with per-criterion baseline and candidate results](docs/images/verification.jpg) |

The screenshots show a real task on the cart fixture, with the labeled fixture provider active (no model call). With `FIREWORKS_API_KEY` set on the daemon, the same flow uses the Fireworks Nexus API and the source tag changes to `Fireworks Nexus (auto)`.

Pages: **Overview** (live stream and session summary), **Activity**, **Incidents**, **Checkpoints**, **Verification** (report, exports, recovery controls), **Handoff**, **Agents**, **Settings**.

## Architecture

![Codenix architecture](docs/images/architecture.svg)

```text
agent hook → codenix-hook (redacts, then sends) → daemon → SQLite → live stream → dashboard
                                                        ↘ isolated Docker runner (verification)
```

| Component | Role |
|---|---|
| `apps/cli` | `codenix` commands, hook installer and the dependency-free hook bridge |
| `apps/daemon` | Local Fastify service on `127.0.0.1`: ingest, detector, incidents, checkpoints, handoff, suggestions, verification, recovery |
| `apps/web` | React dashboard with a resumable server-sent event stream |
| `packages/contracts` | Shared Zod schemas and types |
| `packages/core` | Pure logic: detector, normalization, checkpoints, handoff, test vectors, verdict engine |
| `packages/nexus` | Suggestion and case providers: Fireworks Nexus client and the labeled fixture provider |
| `packages/adapters` | Claude Code and Codex CLI hook formats and config installers |
| `packages/runner` | Isolated Docker test runner (`codenix-runner:0.1.0`) |
| `packages/storage` | SQLite (Node's built-in `node:sqlite`) with migrations |
| `fixtures/cart` | Sample module with a deliberate bug and two revisions |

## Install

Requires Git, Node.js 22.13 or newer and pnpm 10. Docker is needed only for verification.

### As a package

```sh
npm install -g codenix            # or run the tarball from `pnpm package`
codenix runner build              # once: builds the pinned Docker test runner image
codenix daemon
codenix open                      # in a second terminal: dashboard address and sign-in code
```

### From source

```sh
pnpm install
pnpm build
pnpm codenix daemon
pnpm codenix open                 # in a second terminal
```

To see the interface without an agent, run `pnpm codenix replay` (or `codenix replay`). The sample is made up and always labeled.

## Quick start with an agent

```sh
codenix start --repo ../my-app --objective "Fix the empty cart" --criterion "Total is zero" --include src --yes
codenix connect claude --repo ../my-app              # preview the hook change
codenix connect claude --repo ../my-app --apply      # install Codenix hooks for this repository
codenix status
```

Run your agent in `../my-app` and watch the dashboard. When you are done:

```sh
codenix disconnect claude --repo ../my-app
```

`connect` only edits the agent's project-local configuration (`.claude/settings.local.json` or `.codex/hooks.json`), writes a backup first, and `disconnect` removes only Codenix entries. For Codex, trust the project and review the hooks with `/hooks`.

## Switching agents

When you want to continue a task in the other agent — for example Claude Code credits ran out and you are moving to Codex — run one command:

```sh
codenix switch codex --repo ../my-app        # asks once; add --yes when scripting
```

`switch` creates a fresh handoff checkpoint, builds the deterministic brief from stored facts (**no model call**, so no agent tokens are spent writing a handoff), archives the current writer, reopens the task in assisted mode and binds the brief to the next session of the target agent. It also writes `handoff.json` and `handoff.md` to `./handoff` as a backup.

When the target agent starts in that checkout:

- **Claude Code** receives the brief as startup context on its `SessionStart` hook (`hookSpecificOutput.additionalContext`), so the new session knows the objective, criteria, failed attempts and drift immediately.
- **Codex CLI** shows the brief as a visible "Resumed from handoff checkpoint #N" start event and on the Handoff page; startup-context injection is disabled until Codex's SessionStart output contract is verified.
- In both cases a later `/compact` or `/clear` start of the same Claude session redelivers the brief, and the brief never includes file contents, secrets or home paths.

Cross-machine transfer still uses the files: `codenix handoff --to codex --out ./handoff`, then `codenix handoff --from ./handoff --yes` (or `codenix resume --from ...`) after review on the receiving machine.

## Commands

```text
codenix daemon [--port 47321]        Run the local service
codenix open                         Print the dashboard address and a sign-in code
codenix doctor                       Check tools, runner image and connections
codenix init [--repo .]              Register a repository
codenix start --objective "…" --criterion "…" [--include path] [--yes]
codenix status                       Show the active task and its sessions
codenix bind <session> <task>        Attach a waiting agent session to a task
codenix close [task]                 Close a task
codenix checkpoint [--task id]       Save a checkpoint now
codenix handoff --to <claude|codex> [--out ./handoff]
codenix handoff --from <file|dir> [--yes]
codenix switch <claude|codex> [--task id] [--out ./handoff] [--yes]
                                     Export, bind and deliver the brief at the next session start
codenix verify [--task id] [--json]  Run the same new test on baseline and candidate
codenix runner [build|status]        Build or check the isolated Docker test runner image
codenix recovery [on|off|status] [--include path] [--yes]
codenix wrap [--agent codex] -- <command>
codenix connect <claude|codex> [--apply]
codenix disconnect <claude|codex>
codenix replay                       Play a labeled sample, no agent needed
```

Add `--json` for machine-readable output and `--repo` to target another folder. Exit codes: `0` ok, `1` failed, `2` inconclusive, `3` unavailable.

## How verification works

1. `codenix verify` asks the configured provider for one declarative test vector per criterion — data only: module, optional setup call, operation, arguments, expected field and value. No generated code is executed on the host.
2. Codenix renders one Vitest file from the vectors and records its hash. The same bytes run on both snapshots.
3. The **baseline** is extracted from local Git objects (`git archive`), never from the working tree; the **candidate** is copied from the approved file scope. Your checkout is never reset or modified.
4. A pinned image (`codenix-runner:0.1.0`) runs the criteria test and the existing suite on both snapshots with `--network none`, a read-only root, no capabilities, 128 processes, 512 MB and 1 CPU.
5. The verdict follows the report table: `verified`, `partial`, `failed` or `inconclusive`, with per-criterion baseline/candidate results, pre-existing suite failures listed separately, and staleness recomputed when files change after the run. Reports export as Markdown or JSON from the Verification page.

## Automatic recovery

Assisted mode is the default: suggestions can be copied or queued for the next Claude Code Stop event. Automatic mode requires a reviewed file scope:

```sh
codenix recovery on --include src --repo ../my-app --yes
codenix recovery status --repo ../my-app
codenix recovery off --repo ../my-app
```

Limits are enforced from persisted rows: one instruction per incident, two per task, 120 seconds per instruction, eight model calls per task. The instruction is claimed inside the Stop event's ingest transaction, so a duplicate callback or restart never delivers twice; `stop_hook_active` is respected and the file digest must still match. After delivery, Codenix observes edits and runs verification, ending in `verified` (incident resolved) or `needs_review`.

Codex shell results carry no exit status, so Codenix never guesses failure from output. Run tests through `codenix wrap --agent codex -- <command>`: the wrapper records the real exit status against the Codex session (labeled in every event) and passes the command's output and exit code through unchanged. Codex Stop continuation is not enabled.

## Privacy and safety

- The service listens on `127.0.0.1` only and requires a one-time sign-in code or a local bearer token; Host/Origin checks and CSRF protection apply. Sign-in is bound to one daemon run: restarting the daemon invalidates the browser session and the dashboard asks for a new `codenix open` code.
- Commands, file names and up to 4 KB of command output are stored for 7 days. Text that looks like a secret is masked before saving; output is withheld when the command names a credential file.
- File contents read or written by the agent, and your conversation, are not stored. Hook payloads that carry file contents (`Read`, `Edit`) are dropped by the bridge.
- The only outbound request is to Fireworks Nexus (`https://api.fireworks.ai/inference/v1`, model `auto`) when `FIREWORKS_API_KEY` is set on the daemon, and it carries only the redacted approved summary. Without a key, a labeled local fixture provider is used and nothing leaves the machine.
- Generated code never runs on the host. Without Docker or the runner image the verdict is `inconclusive`; there is no unsandboxed fallback.

Data lives in `%LOCALAPPDATA%\Codenix` on Windows, `~/Library/Application Support/Codenix` on macOS and `~/.local/share/codenix` on Linux. Set `CODENIX_HOME` to use another folder.

## Compatibility

Observed on Windows 11 with Node 22.17.0, pnpm 10.32.1, Claude Code 2.1.x, Codex CLI 0.179.0 and Docker 29.10.1. See [docs/compatibility.md](docs/compatibility.md) for hook behaviour per CLI and known limits.

## Development

```sh
pnpm check            # lint, typecheck, 140 unit tests, build, 56 integration tests (real daemon, bridge, CLI, Docker runner)
pnpm runner:image     # build codenix-runner:0.1.0 from packages/runner/image
pnpm measure          # hook and live-stream latency
pnpm package          # build and pack the installable codenix package into pack/
```

The integration tests skip Docker-dependent cases with a clear reason when Docker or the image is unavailable.

Built with Fastify, Zod, React, Vite, Vitest, esbuild and TypeScript.
