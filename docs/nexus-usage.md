# Nexus usage record

The buildathon requires meaningful development work through a coding agent connected to Fireworks Nexus. This file records which agent did what, on which model option, and how that was checked. Runtime calls from Codenix itself (F03) are separate and are not counted here.

Only list work that `nexus claude usage --nexus-only` or `nexus codex usage` can show. Never list work that was not checked.

## Setup, checked 18 December 2026

| Agent | Routing | Model option | Checked |
|---|---|---|---|
| Codex CLI 0.179.0 | `nexus codex status`: on, provider Fireworks | `nexus/auto` | Hook payloads from a Codex run report `"model": "nexus/auto"`. See `compatibility.md` |
| Claude Code 2.1.336, terminal | `nexus claude status`: on, base URL `https://api.fireworks.ai/inference` | `auto[1m]` (Nexus Auto) | **Not working.** `claude -p` rejects `auto[1m]` and `auto` as `unrecognized_model` before sending. `--model opus` answered as `claude-opus-5-5` |
| Claude Code, desktop app | Not recorded by Nexus | `claude-opus-5-5` | `nexus claude usage --nexus-only` finds no session that ran while routing was on |

Nexus CLI 0.12.9. The Nexus key expires 24 December 2026, after the submission deadline.

## Work done without Nexus

| Dates | Agent | Work |
|---|---|---|
| 16–18 December | Claude Code desktop app, Anthropic directly | M0 and M1, the Codex trace capture and the isolated test runner (everything before the M2 handoff) |

## Work done through Nexus

| Date | Agent | Model option | Work | Evidence |
|---|---|---|---|---|
| 18 December 2026 (evening) | Claude Code 2.1.336, terminal | Nexus Auto (`auto[1m]`), as shown by `/model` in that session | M3 and M4: F03 provider stack (Fireworks client + labeled fixture), F06 test vectors with dual isolated runs, F07 verdicts and report, F08 recovery controller with Stop delivery, F09 `codenix wrap` exit-status wrapper, Proof page and recovery controls, T03/T06/T08 tests, docs | `nexus claude usage --nexus-only` (for the developer to run and confirm; not yet checked by the agent) |
| 18 December 2026 | Claude Code 2.1.336, terminal | Nexus Auto (`auto[1m]`), as shown by `/model` in that session | M2: F02 deterministic repeated-failure detector, F04 checkpoints with drift, F05 handoff export and import, CLI `checkpoint`/`handoff`/`resume` commands, Incidents/Checkpoints/Handoff dashboard pages, T02/T04/T05 tests, docs | `nexus claude usage --nexus-only` (for the developer to run and confirm; not yet checked by the agent) |
