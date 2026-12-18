# Progress

Updated 18 December 2026. Submission closes 21 December 2026 at 08:59 WAT.

## Milestones

| Milestone | Status | Missing |
|---|---|---|
| M0 Foundation | Partial | First CI run (nothing is committed or pushed yet) |
| M1 Live view | Done | Real traces from both CLIs. Automated browser tests still missing |
| M2 Detection, checkpoints, handoff | Done | Three failures become one incident, checkpoints survive a crash, handoff works in both directions (T02, T04, T05). Codex shell results still cannot be detected (no exit status). Dashboard pages built and type-checked, not yet checked in a browser |
| M3 Suggestions and verification | Started | Isolated runner works. Needs `FIREWORKS_API_KEY` for live F03 |
| M4 Automatic recovery | Not started | |
| M5 Release | Not started | |

## Features

| ID | Status | Evidence | Next action |
|---|---|---|---|
| F01 Live dashboard | Partial | `tests/integration/daemon.test.ts`. Checked in a browser with a real Claude Code session, including a daemon restart | Add automated browser tests |
| F02 Repeated failures | Partial | Pure detector in `packages/core/src/detector.ts` with clock and IDs injected, wired into daemon ingest in the same transaction as the event (`apps/daemon/src/detect.ts`). Migrations for incidents, mutes and attempts. `packages/core/test/detector.test.ts`, `tests/integration/m2.test.ts` (T02). Dismiss and mute work; suggest/send/cancel return 503. Codex shell results are `unknown` (no exit code) and are discarded, so Codex shell failures cannot be detected | Add the approved test-wrapper signal for Codex (plan F01/F09), then re-run T02 with a Codex trace |
| F03 Suggestions | Blocked | | Needs a Fireworks key. A labeled fixture provider can be built first |
| F04 Checkpoints | Partial | Deterministic payload from stored facts only, stable keys, digest over the payload without `digest`, Markdown from the same payload, atomic temp+rename files in `<home>/checkpoints/<taskId>/` mirrored in SQLite, startup recovery. Triggers: task start, incident creation, handoff, manual (`codenix checkpoint`). `packages/core/test/memory.test.ts`, `tests/integration/m2.test.ts` (T04). Drift covers uncommitted tracked edits and untracked included files | Pre-intervention and verification triggers follow F08 and F07. Check the Checkpoints page in a browser |
| F05 Handoff | Partial | Export `codenix handoff --to <claude|codex> --out <dir>` writes `handoff.json` (v1, digest) and `handoff.md`. Import `codenix handoff --from <file|dir>` / `codenix resume --from` validates size, schema, digest, checkpoint digest, repository and baseline, shows drift, requires `--yes`, sanitizes untrusted text, archives the old session, forces assisted mode, and binds the brief to the next target-agent session as a visible start event. `tests/integration/m2.test.ts` (T05) | Bind through host startup context once verified on both CLIs. Check the Handoff page in a browser |
| F06 Regression tests | Partial | `tests/integration/runner.test.ts`: isolated runner passes on all three cart revisions, missing import, no network, timeout cleanup | Generate declarative test vectors and run them twice |
| F07 Report | Not started | | Follows F06 |
| F08 Automatic recovery | Not started | Stop continuation proven once, see `compatibility.md` | Follows F02, F03 and F06 |
| F09 Two integrations | Partial | Both live. `tests/traces/codex-0.179.0-basic.json`, and a Codex run through the real bridge reached the daemon. See `compatibility.md` | Codex Stop continuation and startup context. Codex shell results have no exit status |

## Test matrix

| ID | Status | Notes |
|---|---|---|
| T01 | Passed | Resume by sequence, duplicates dropped, sessions isolated. `pnpm test:integration` |
| T02 | Passed | Three failures open one incident, fourth updates it, duplicate delivery ignored, changed file and equivalent success reset the streak, polling/read-only/cancelled/unknown ignored, 120s expiry, different error separate count, dismiss and mute. `packages/core/test/detector.test.ts`, `tests/integration/m2.test.ts` (Claude adapter; Codex shell outcomes are unknown, see F02) |
| T04 | Passed | Crash mid-write (temp file dropped), crash after file rename before DB commit (recovered), corrupt file ignored, restart keeps the last complete checkpoint, concurrent triggers get distinct complete records, untracked tracked edit and new file appear as drift. `tests/integration/m2.test.ts` |
| T05 | Passed | claude→codex and codex→claude via the CLI; brief bound to the next session; wrong repository, bad schema (incl. automatic mode), bad JSON, oversized file, altered digest and unknown baseline rejected. `packages/core/test/memory.test.ts`, `tests/integration/m2.test.ts` |
| T09 | Partial | Install twice, preserve and remove entries for both. Real traces for both CLIs. Handoff both directions exercised through the bridge in tests, not with a live receiving session |
| T10 | Partial | Fake secrets stay out of storage, responses and gap files. Handoff import masks secrets, control characters and home paths; export carries no home or repo paths. Provider payloads do not exist yet |
| T11 | Partial | See measurements. Labeled traces need the detector |
| T07 | Partial | Missing import, timeout and missing Docker covered. Skipped, flaky, suite failure and post-run edit not yet |
| Others | Not started | |

There is no `pnpm test:e2e` script yet. Browser checks so far were manual.

## Measurements

`pnpm measure` on an Intel Xeon E-2176M with Node 22.17.0, Windows 11.

| Measure | Target | Result (p95) |
|---|---|---|
| Hook process, 100 runs | Under 300 ms, excluding host startup | 137 ms in total. Starting Node alone took 64 ms |
| Receipt to live stream, 500 events | Under 1 second to a visible row | 7 ms. Browser drawing time is not included |

An earlier run on a busy machine measured 876 ms for the hook, when starting Node alone took 320 ms.

## Departures from the plan

- **Runner mount point:** the snapshot is mounted at `/runner/work` so tests resolve `vitest` from the image, not from the snapshot's own dependencies.

- **SQLite:** uses Node's built-in `node:sqlite`, so there is no native module to compile. Node marks it experimental.
- **TypeScript 6, not 7:** typescript-eslint 8.76 does not support 7 yet.
- **Extra event fields:** `EventV1` also has `tool`, `outputExcerpt`, `truncated`, `tests`, `note` and `weakKey`. The dashboard needs them.
- **Later tables:** tables for incidents, checkpoints, jobs and verifications will be added by migrations with their features. M2 added migration 2: incidents, incident mutes, detector attempts, checkpoints, handoffs and `sessions.archived_at`.
- **Codex shell results:** Codex sends no exit code, so the adapter marks shell results `unknown`. The detector discards them and never infers failure from output text. Repeated-failure detection for Codex needs the plan's approved test-wrapper signal; it is not worked around here.
- **File digests:** computed by the daemon from local files, never from hook payloads. Targets come from the action's paths, else from existing path tokens in the command, else the whole included manifest with lowered confidence. Credential files are never hashed. Top-level `handoff/` and `.codenix/` folders are left out of manifests.
- **Checkpoint storage:** each checkpoint is written atomically (temp file, fsync, rename) to `<home>/checkpoints/<taskId>/<seq>-<id>.json` and `.md`, then committed to SQLite. On startup, temp files are removed, complete files missing from SQLite are imported, and missing files are rewritten from SQLite. Creation is synchronous, so concurrent triggers cannot interleave.
- **Incident dismissal and mute:** dismissing closes one incident for the rest of its 120s streak; a new streak after the window may open a new incident. Muting blocks that signature for the session permanently. Both are per session.
- **Handoff binding:** the reviewed brief is bound to the next session of the target agent as a visible `start` event in the stream ("Resumed from handoff checkpoint #N"), not injected into the host's startup context. Codex startup context is not yet verified. The bundle keeps the checkpoint payload byte-for-byte so its digest still verifies on import; the brief and task fields are redacted.
- **Imported mode:** the handoff schema accepts only `mode: "assisted"`; an export claiming automatic mode is rejected as a bad schema, and import always creates or reopens the task in assisted mode.
- **Browser sign-in:** uses a one-time code typed by the developer, to keep credentials out of URLs.
- **Prototype content left out:** the invented profile, sparklines and "Pause session" are gone, since Codenix cannot pause an agent. Unbuilt pages say so.

## Owner actions

1. **Buildathon eligibility:** the work so far was done in Claude Code connected to Anthropic directly. Codex CLI on this machine is configured for Fireworks Nexus (`nexus/auto`) and answered through it on 18 December, but only for hook-capture test prompts. Meaningful development work through a Nexus-connected agent has not been done yet. Decide how to meet this rule.
2. Set `FIREWORKS_API_KEY` as a user environment variable before live F03 tests.
3. Trust the project in Codex and review the Codenix hooks with `/hooks` when connecting Codex for real.
