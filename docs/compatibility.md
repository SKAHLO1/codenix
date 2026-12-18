# Compatibility

Checked 17 December 2026 on Windows 11 Pro for Workstations (10.0.26300).

| Tool | Found | Result |
|---|---|---|
| Git | 2.50.0 | Works |
| Node.js | 22.17.0 | Works. `node:sqlite` prints an experimental warning |
| pnpm | 10.32.1 | Works |
| Claude Code | 2.1.336 | Live session captured |
| Codex CLI | 0.179.0 | Live session captured on 18 December, through Fireworks Nexus (`nexus/auto`) |
| Docker | Client and engine 29.10.1 | Engine running on 18 December |
| Fireworks Nexus | Codex is configured for `nexus/auto` and answered | Runtime `FIREWORKS_API_KEY` not yet set for Codenix |

## Section 2 checks

| # | Check | Result |
|---|---|---|
| 1 | Tools and accounts | Partial. The Nexus account was not checked |
| 2 | Capture hooks from each CLI | Done for both |
| 3 | One guarded Stop continuation | Claude Code passed. Codex not yet run |
| 4 | Pinned offline test runner | Passed 18 December. See "Test runner" below |
| 5 | One minimal model request | Not run. Needs a key |

## Claude Code 2.1.336, observed

The sanitized capture is [tests/traces/claude-2.1.336-basic.json](../tests/traces/claude-2.1.336-basic.json). The parser tests run against it.

- A failed command sends `PostToolUseFailure`. Its `error` starts with `Exit code N`. `PostToolUse` was not sent for it.
- A successful command sends `PostToolUse` with `stdout`, `stderr` and `interrupted`, but no exit code.
- `tool_use_id` is the same before and after a call, so it identifies repeats. `SessionStart` and `Stop` have no such identifier.
- A command refused by permissions sent `PreToolUse` and no result.
- `Read` and `Edit` payloads contain file contents. The bridge drops them.
- Hooks run with `command` plus `args` worked with spaces in both the Node and project paths.

**Stop continuation.** A hook returned `{"decision":"block","reason":"…"}` when `stop_hook_active` was false. Claude took one more turn. The next Stop arrived with `stop_hook_active: true`, the hook stayed silent, and the session ended with exit code 0. What happens if a recommendation is not ready in time has not been tested.

## Test runner, observed 18 December 2026

Image `codenix-runner:0.1.0` is built from [packages/runner/image](../packages/runner/image) by `pnpm runner:image`. It uses base `node@sha256:b04ce4ae…c03a0` (Node 22.17.0, bookworm-slim) and Vitest 5.1.2 from a lockfile. The image is about 554 MB.

Each run uses `--network none`, a read-only root, a 64 MB `/tmp`, user 1000, `--cap-drop ALL`, `no-new-privileges`, 128 processes, 512 MB of memory and 1 CPU. The snapshot is mounted read-only. The trusted Vitest config lives in the image, so a snapshot's own config is never loaded.

`tests/integration/runner.test.ts` checks the following. All passed, in 26 seconds:

- **Original cart:** the existing suite passes and both criteria fail (`expected 1200 to be +0`).
- **Partial revision:** C1 passes and C2 fails.
- **Fixed revision:** all 8 tests pass, exit code 0.
- **Missing import:** reported as failed.
- **Network:** a DNS lookup fails inside the container.
- **Timeout:** a hung test is stopped at 8 seconds, and no `codenix-run-*` container remains.

Setup findings: Vite writes its bundled config to `node_modules/.vite-temp`, and Vitest writes a token under `HOME`. Both now go to `/tmp`. Vitest warns that it cannot create its module cache. The warning is harmless.

## Codex CLI 0.179.0, observed 18 December 2026

Codex ran on Fireworks Nexus (`model_provider = "fireworks-ai"`, `model = "nexus/auto"` in the user's `~/.codex/config.toml`). Every hook payload reports `"model": "nexus/auto"`.

The sanitized capture is [tests/traces/codex-0.179.0-basic.json](../tests/traces/codex-0.179.0-basic.json). The parser tests run against it.

- **Shell results carry no exit status.** `tool_name` is `Bash`. `tool_response` is a plain string with the command output only. A command that exited non-zero sent `"boom\n"`, so Codenix reports it as `unknown`, never as failed. The plan's approved test wrapper is now implemented: `codenix wrap -- <command>` runs the command locally, records the real exit status against the Codex session (labeled in every event) and passes the command's own output and exit code through. Tested through the shipped CLI in `tests/integration/m4.test.ts`; a live Codex session using it has not been recorded yet.
- `apply_patch` results start with `Exit code: 0`, so file edits are reported as successful changes. The patch body is in `tool_input.command`. The bridge keeps only the file paths.
- `tool_use_id` matches between `PreToolUse` and `PostToolUse`. Tool events also carry `turn_id`. `SessionStart` has none.
- `Stop` carries `stop_hook_active` and `last_assistant_message`. The bridge drops the message.
- On Windows, Codex runs shell commands through `powershell.exe -Command`. The exit code it saw was 1 where the command exited with 3, so the code is also unreliable in its own event stream.
- **Project hooks need a trusted project.** `.codex/hooks.json` in an untrusted folder is ignored with the warning "Untrusted project-local configuration is disabled". The user must trust the project (`codex exec --trust`, or opening it in Codex) and then review the hooks through `/hooks`. The capture passed the same hooks for one run with `-c hooks={…}` and `--dangerously-bypass-hook-trust`, so no trust setting was saved.
- **Live bridge check.** `codenix connect codex --apply` wrote the hooks. Codex then ran those exact commands, with quoted paths containing spaces, and the daemon recorded 3 tool calls on the active task.

Not yet tested on Codex: a guarded Stop continuation (the capability is reported as false and no instruction is sent to Codex), and startup context.
