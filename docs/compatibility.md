# Compatibility

Observed on Windows 11 Pro for Workstations (10.0.26300) with Git 2.50.0, Node.js 22.17.0, pnpm 10.32.1, Claude Code 2.1.x, Codex CLI 0.179.0 and Docker 29.10.1. Sanitized captures from both CLIs live in [tests/traces](../tests/traces) and drive the parser tests.

## Claude Code

- A failed command sends `PostToolUseFailure` with an `error` starting `Exit code N`. `PostToolUse` is not sent for it.
- A successful command sends `PostToolUse` with `stdout`, `stderr` and `interrupted`, but no exit code.
- `tool_use_id` is stable between the before and after events, so it identifies repeats. `SessionStart` and `Stop` carry no tool identifier.
- A command refused by permissions sends `PreToolUse` and no result.
- `Read` and `Edit` payloads contain file contents. The hook bridge drops them.
- Hook entries installed with `command` plus `args` work with spaces in both the Node and project paths.

**Stop continuation.** A hook that returns `{"decision":"block","reason":"…"}` while `stop_hook_active` is false makes Claude take one more turn. The next Stop arrives with `stop_hook_active: true`; the bridge stays silent and the session ends normally. What happens when a recommendation is not ready in time has not been tested.

**Startup context.** `codenix switch claude` binds the handoff brief to the next session, and the SessionStart hook returns `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}` per the documented hook contract. The response shape and the 60,000-character clamp are unit-tested and the delivery path is integration-tested through the real bridge; a live Claude Code session confirming the context reaches the model has not been recorded yet.

## Codex CLI

- Shell results carry no exit status: `tool_name` is `Bash` and `tool_response` is the output text only. Codenix records these as `unknown` and never infers failure from output. Use `codenix wrap --agent codex -- <command>` to capture the real exit status.
- `apply_patch` results start with `Exit code: 0`, so file edits are reported as successful changes. The bridge keeps only the file paths.
- `tool_use_id` matches between `PreToolUse` and `PostToolUse`; tool events also carry `turn_id`. `SessionStart` has none.
- `Stop` carries `stop_hook_active` and `last_assistant_message`; the bridge drops the message.
- On Windows, Codex runs shell commands through `powershell.exe -Command`, and the exit code in its own event stream is unreliable.
- Project hooks (`.codex/hooks.json`) require a trusted project. Trust the folder (`codex exec --trust` or open it in Codex) and review the hooks with `/hooks`.
- Codex Stop continuation has not been verified, so the adapter reports the capability as false and no instruction is sent to Codex.
- Codex startup context is not enabled: whether Codex CLI 0.179 reads SessionStart stdout JSON is unverified, so a switched brief arrives as the visible start event and on the Handoff page. The hook contract can be enabled in `packages/adapters/src/codex.ts` once observed on a live session.

## Isolated test runner

Image `codenix-runner:0.1.0` is built from [packages/runner/image](../packages/runner/image) by `codenix runner build` (in the repository: `pnpm runner:image`). It pins a Node 22.17.0 base by digest and Vitest 5.1.2 from a lockfile, and is about 554 MB.

Each run uses `--network none`, a read-only root, a 64 MB `/tmp`, user 1000, `--cap-drop ALL`, `no-new-privileges`, 128 processes, 512 MB of memory and 1 CPU. Snapshots are mounted read-only. The trusted Vitest config lives in the image, so a snapshot's own config is never loaded. Vite's config temp directory and Vitest's token go to `/tmp`; Vitest warns that it cannot create its module cache, which is harmless.

Without Docker or the image, verification reports `inconclusive`; there is no unsandboxed fallback.
