# Progress

Updated 18 December 2026 (evening). Submission closes 21 December 2026 at 08:59 WAT.

## Milestones

| Milestone | Status | Missing |
|---|---|---|
| M0 Foundation | Done | First CI run on GitHub is still pending verification |
| M1 Live view | Done | Real traces from both CLIs. Automated browser tests still missing |
| M2 Detection, checkpoints, handoff | Done | T02, T04, T05 pass. Codex shell results carry no exit status (see the wrapper under F09) |
| M3 Suggestions and verification | Done | F03 provider stack, F06 test vectors with dual runs, F07 verdicts and report (T03, T06, most of T07). The live Fireworks request itself is unverified: no `FIREWORKS_API_KEY`, so tests run on the labeled fixture provider |
| M4 Automatic recovery | Done | Controller, limits, Stop delivery through the real bridge, observation, verification, cancellation, restart safety (T08). Tested through the bridge and the isolated runner, not by driving a live interactive CLI session |
| M5 Release | Partial | Packaging is done (`pnpm package` → `pack/codenix-0.1.0.tgz`, checked by `tests/integration/pack.test.ts`) but not yet published to npm. Still missing: browser/e2e tests, T12 fresh-clone check, recorded demo, submission |

## Features

| ID | Status | Evidence | Next action |
|---|---|---|---|
| F01 Live dashboard | Partial | `tests/integration/daemon.test.ts`. Overview, Activity, Incidents, Checkpoints, Handoff, Verification (Proof), Agents and Settings pages. Checked in a browser with a real Claude Code session before M2 | Add automated browser tests; check the M2–M4 pages in a browser |
| F02 Repeated failures | Done | Pure detector (`packages/core/src/detector.ts`) wired into ingest in the event's transaction (`apps/daemon/src/detect.ts`). T02 passes for Claude; for Codex, wrapped commands (`codenix wrap`) carry a real exit status and incidents open from them (`tests/integration/m4.test.ts`). Codex's own shell results stay `unknown` and are never guessed | None for Claude. A live Codex session using the wrapper is not yet recorded |
| F03 Suggestions | Partial | `packages/nexus`: provider interface, Fireworks Nexus client (model `auto`, 15 s deadline, one retry, 8 model calls per task, cache by approved input digest and prompt version) and a labeled fixture provider that is never shown as model output. Validation rejects unknown evidence IDs, non-criterion checks, out-of-scope paths and control characters. `packages/nexus/test/nexus.test.ts` (T03), `tests/integration/m4.test.ts`. UI: suggest, copy, dismiss, send | Set `FIREWORKS_API_KEY` and run one live request; record it in `nexus-usage.md` |
| F04 Checkpoints | Done | All five triggers: task start, incident creation, pre-intervention, handoff and verification completion, plus manual `codenix checkpoint`. T04 passes. Drift covers uncommitted tracked edits and untracked included files | Check the Checkpoints page in a browser |
| F05 Handoff | Partial | Export/import both directions, validation, drift, untrusted-text sanitization, assisted-only. T05 passes | Bind through host startup context once verified on both CLIs; check the page in a browser |
| F06 Regression tests | Done | Declarative test vectors (data only) validated against criteria, rendered by an owned Vitest template with frozen bytes (hash recorded), run against a baseline extracted from Git objects and a candidate copied from the approved manifest, plus the existing suite on both, inside the pinned offline runner. `packages/core/test/verify.test.ts`, `tests/integration/m3.test.ts` (T06) | Wider fixture coverage beyond the cart |
| F07 Report | Done | Verdict engine per the PRD table (verified / partial / failed / inconclusive, pre-existing suite failures listed, skipped criteria block, stale on post-run edits recomputed on read), Markdown/JSON export, Proof page with criterion-by-criterion results. `packages/core/test/verify.test.ts`, `tests/integration/m3.test.ts` | Check the Proof page in a browser |
| F08 Automatic recovery | Partial | Controller in `apps/daemon/src/recovery.ts`: assisted default, automatic per task after a confirmed scope, one instruction per incident, two per task, 120 s window, transactional claim inside the Stop event's ingest, `stop_hook_active` respected, digest match required, observation then verification, cancel ("host agent may still run"), restart never replays. `tests/integration/m4.test.ts` (T08), including a full cycle to a verified result through the real bridge and Docker runner | Drive one live interactive Claude Code session and record it; Codex delivery stays off until its Stop continuation is verified |
| F09 Two integrations | Partial | Both adapters live-captured. Handoff both directions tested. `codenix wrap` gives Codex commands a real exit status, labeled in every event. Codex Stop continuation is now honestly marked unverified (`stopContinuation: false`) and no instruction is sent to Codex | Run a live Codex session through the wrapper; verify Codex Stop continuation and startup context |

## Test matrix

| ID | Status | Notes |
|---|---|---|
| T01 | Passed | Resume by sequence, duplicates dropped, sessions isolated. `tests/integration/daemon.test.ts` |
| T02 | Passed | Three failures open one incident, fourth updates it, duplicate delivery ignored, changed file and equivalent success reset the streak, polling/read-only/cancelled/unknown ignored, 120 s expiry, different error separate count, dismiss and mute. `packages/core/test/detector.test.ts`, `tests/integration/m2.test.ts`; Codex via the wrapper in `tests/integration/m4.test.ts` |
| T03 | Passed | Invalid JSON, fake citation, non-criterion check, out-of-scope path, control characters, provider timeout with one retry (both attempts counted), budget refusal, missing key. `packages/nexus/test/nexus.test.ts`; no automatic instruction on failure, manual options shown |
| T04 | Passed | Crash mid-write, crash after rename before the DB commit, corrupt file ignored, restart keeps the last complete checkpoint, concurrent triggers distinct, drift. `tests/integration/m2.test.ts` |
| T05 | Passed | Both directions via the CLI; wrong repository, bad schema (incl. automatic mode), bad JSON, oversized, altered digest, unknown baseline rejected. `tests/integration/m2.test.ts` |
| T06 | Passed | Original: failed on both criteria with the suite passing. Partial: failed with one criterion proven. Fixed: verified. Already-passing: unproven, verdict inconclusive. `tests/integration/m3.test.ts` |
| T07 | Partial | Missing import, timeout, missing Docker (skip with reason), no network, unproven/skipped criteria, suite failure on the candidate, post-run edit (stale) all covered. A deliberately flaky test is not yet covered |
| T08 | Passed | One instruction per incident, never twice in one prompt, no-progress stops at the task limit, restart after a claim never re-delivers, expiry window, cancellation, and a full cycle to a verified result — all through the real hook bridge. A live interactive CLI session has not been driven |
| T09 | Partial | Install twice, preserve and remove entries for both. Real traces for both CLIs. Handoff both directions through the bridge, not with a live receiving session |
| T10 | Partial | Fake secrets stay out of storage, responses, gap files and handoff exports/imports. The suggestion prompt carries only the approved summary (redacted); a seeded-secret provider payload test is still to add |
| T11 | Partial | Measurements below. Labeled sample trace: 1 of 1 stall detected, 0 of 2 normal captures alerted (`packages/core/test/traces.test.ts`). Thirty labeled traces do not exist |
| T12 | Not started | Fresh-clone setup by another developer |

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
- **Migrations:** migration 2 added incidents, mutes, detector attempts, checkpoints, handoffs and `sessions.archived_at`; migration 3 added suggestions, interventions, verifications, model calls and `tasks.policy_version`.
- **Codex shell results:** Codex sends no exit code, so the adapter marks shell results `unknown`. The detector discards them and never infers failure from output text. The plan's approved test wrapper is implemented as `codenix wrap -- <command>`: it runs the command locally, records the real exit status against that agent's active session (labeled in every event), and never changes the command's own output or exit code.
- **Codex Stop continuation:** unverified against the real CLI, so the capability is reported as false and no instruction is delivered to Codex. Delivery is Claude Code only.
- **File digests:** computed by the daemon from local files, never from hook payloads. Targets come from the action's paths, else from existing path tokens in the command, else the whole included manifest with lowered confidence. Credential files are never hashed. Top-level `handoff/` and `.codenix/` folders are left out of manifests.
- **Checkpoint storage:** each checkpoint is written atomically (temp file, fsync, rename) to `<home>/checkpoints/<taskId>/<seq>-<id>.json` and `.md`, then committed to SQLite. On startup, temp files are removed, complete files missing from SQLite are imported, and missing files are rewritten from SQLite. Creation is synchronous, so concurrent triggers cannot interleave.
- **Incident dismissal and mute:** dismissing closes one incident for the rest of its 120s streak; a new streak after the window may open a new incident. Muting blocks that signature for the session permanently. Both are per session.
- **Handoff binding:** the reviewed brief is bound to the next session of the target agent as a visible `start` event in the stream ("Resumed from handoff checkpoint #N"), not injected into the host's startup context. Codex startup context is not yet verified. The bundle keeps the checkpoint payload byte-for-byte so its digest still verifies on import; the brief and task fields are redacted.
- **Imported mode:** the handoff schema accepts only `mode: "assisted"`; an export claiming automatic mode is rejected as a bad schema, and import always creates or reopens the task in assisted mode. Automatic mode is a local, per-task opt-in with a confirmed scope.
- **F03 provider:** without `FIREWORKS_API_KEY` the daemon uses a labeled fixture provider whose output is always marked "no model was involved". It is never presented as model output. The Fireworks client follows the plan (base URL `https://api.fireworks.ai/inference/v1`, model `auto`, 15 s deadline, one retry including timeouts, 8 model calls per task, cache by approved input digest and prompt version `v1`).
- **F06 vectors:** declarative data only (`criterionId`, `module`, optional setup `input`, `op`, `args`, `expect`). The Vitest template is owned by Codenix and identical on both runs (hash recorded). Without a model key the fixture provider generates the cart vectors; anything else must pass explicit vectors. The generated test lives at `codenix/criteria.test.ts` so the existing-suite run (`test/**/*.test.ts`) never includes it.
- **F06 snapshots:** the baseline is extracted from local Git objects with `git archive` plus the system bsdtar (GNU tar reads `C:` as a remote host); the candidate is copied from the approved manifest with symlink and size checks. The checkout is never touched.
- **F03 replies:** the Fireworks client accepts string content, content parts and reasoning-model replies (`content: null` with `reasoning_content`), and requests up to 1600 output tokens so a reasoning model's thinking does not consume the whole answer budget. When a reply still has no text, the error names the `finish_reason`. The vector-generation prompt asks the model to build inputs through exported factories (the optional `input` setup) instead of inventing object literals. Live model output is still model output: a wrong generated test can produce a false `failed` verdict, so the report shows the test source.
- **F06 both-failed criteria:** a criterion whose test fails on the candidate stays `failed` even when it also failed on the baseline, because the candidate does not meet it. When both failure messages differ, the report adds a limitation to review the generated test source before changing code.
- **F08 limits:** one intervention per incident and two per task are enforced from persisted intervention rows; the 120 s delivery window is checked on every Stop and on every status read. A claim is made inside the Stop event's ingest transaction, so a duplicate callback or a bridge crash cannot deliver twice; after a claim the instruction is never re-sent.
- **Packaging:** `pnpm package` runs the build, then `scripts/pack.mjs` assembles `pack/` and runs `npm pack`: one `codenix` package with `dist/codenix.mjs` (workspace code bundled, shebang added for npm bin shims), `dist/codenix-hook.mjs`, `dist/web` and `runner-image/`. Only `fastify`, `@fastify/static` and `zod` remain runtime dependencies. The CLI looks for the dashboard and runner image files first in the package layout, then in the repository layout. `codenix runner build` builds the pinned image from the bundled context. `tests/integration/pack.test.ts` extracts the tarball outside the repository, runs it with only those three dependencies and fetches the dashboard from the packaged daemon. Nothing has been published to npm yet.
- **Browser sign-in:** uses a one-time code typed by the developer, to keep credentials out of URLs.
- **Prototype content left out:** the invented profile, sparklines and "Pause session" are gone, since Codenix cannot pause an agent. Unbuilt behaviors say so.

## Owner actions

1. **Buildathon eligibility:** the work so far was done in Claude Code connected to Anthropic directly. Codex CLI on this machine is configured for Fireworks Nexus (`nexus/auto`) and answered through it on 18 December, but only for hook-capture test prompts. Meaningful development work through a Nexus-connected agent has not been done yet. Decide how to meet this rule.
2. Set `FIREWORKS_API_KEY` as a user environment variable before live F03 tests.
3. Trust the project in Codex and review the Codenix hooks with `/hooks` when connecting Codex for real.
