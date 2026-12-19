# Demo script (3 minutes)

Rules the recording must satisfy: a **human speaker** narrates (no AI-generated voiceover), the project is **run on screen with real input**, and the video shows a **specific Nexus use case**. The script below does all three: the incident suggestion in step 4 is a live Fireworks Nexus `auto` call, and the generated test vector in step 5 comes from the same provider.

Times are targets; total is 3:00. Speak over the screen, do not read commands aloud.

## Before recording (not on camera)

Run these once, in order, and leave Terminal A running.

```powershell
# 1. Fresh disposable repo (buggy cart fixture, one commit)
Remove-Item -Recurse -Force C:\Users\USER\codenix-demo -ErrorAction SilentlyContinue
New-Item -ItemType Directory C:\Users\USER\codenix-demo | Out-Null
Copy-Item -Recurse C:\Users\USER\Downloads\Codenix-handoff\codenix\fixtures\cart C:\Users\USER\codenix-demo\cart
Set-Location C:\Users\USER\codenix-demo\cart
git init
git add -A
git commit -m "cart fixture"

# 2. Clean Codenix data for the demo, daemon with the live Fireworks key
Remove-Item -Recurse -Force C:\Users\USER\codenix-demo\home -ErrorAction SilentlyContinue
$env:CODENIX_HOME = "C:\Users\USER\codenix-demo\home"
codenix doctor                       # expect ok for Docker, Runner image, Fireworks key
codenix daemon                       # Terminal A: leave running

# 3. Terminal B: sign in and install the Claude Code hooks for the demo repo
$env:CODENIX_HOME = "C:\Users\USER\codenix-demo\home"
codenix open                         # open the URL in the browser, enter the code
codenix connect claude --repo C:\Users\USER\codenix-demo\cart --apply

# 4. Warm-up: make sure Docker and the model answer before the real take
codenix start --repo C:\Users\USER\codenix-demo\cart --objective "Warm-up" --criterion "Total is zero after removing the last item" --include src --yes
codenix verify --repo C:\Users\USER\codenix-demo\cart    # expect a report (verified is fine); then close it
codenix close --repo C:\Users\USER\codenix-demo\cart

# 5. Reset for the take: fresh task, buggy cart.ts, fresh browser tab on the dashboard
Copy-Item C:\Users\USER\Downloads\Codenix-handoff\codenix\fixtures\cart\src\cart.ts C:\Users\USER\codenix-demo\cart\src\cart.ts -Force
```

Checklist before you press record:

- Browser on the dashboard Overview, zoom at 100%, no other tabs visible.
- Terminal A (daemon) visible on a second monitor or hidden; Terminal B (commands) and Terminal C (Claude Code) visible.
- `FIREWORKS_API_KEY` is set in Terminal A's window (the dashboard suggestion tag must read `Fireworks Nexus (auto)`, not `labeled fixture`).
- The task is fresh: a task gets 8 model calls in total. If the warm-up used them, starting a new task resets the budget.

## Recording script

Shot list. Each beat gives the exact clock window, the exact action or command, what must be visible on screen, and the words to say over it. Type commands normally; do not read them aloud. If a command finishes before its window ends, hold on the result until the next timestamp.

| Time | Action | On screen | Say (voiceover) |
|---|---|---|---|
| **0:00–0:12** | No input. Show browser on the dashboard **Overview**. | Overview page with the empty session list. | "Coding agents get stuck in loops: the same command fails, the agent retries, and nothing changes. Codenix watches Claude Code and Codex locally, detects the loop, suggests a fix with Fireworks Nexus, and proves the fix in an isolated sandbox." |
| **0:12–0:27** | Terminal B — run the command below. Then Alt-Tab to the browser. | Task appears on Overview with its two success criteria and the `src` scope. | "A task carries the goal, the success criteria and the approved file scope. Nothing outside that scope is read or changed." |
| **0:27–0:47** | Terminal C — run `claude`, wait for the prompt, paste the prompt below and press Enter. Let it run the tests three times. | Claude Code retrying the same failing test; on the dashboard, events stream in live. | "Claude Code is working for real. Three identical failures on unchanged files open one incident — the loop is detected without guessing." |
| **0:47–1:17** | Browser — click **Incidents** in the sidebar, then click **Suggest a fix** on the open incident. Wait for the card to appear (up to ~15 s). | Incident card with source tag `Fireworks Nexus (auto)` — must read `Fireworks Nexus (auto)`, not `labeled fixture` — hypothesis, next action, evidence IDs, criterion, path. | "This suggestion is a live Fireworks Nexus call on the auto model. The reply is validated locally: it must cite evidence from the incident, a real criterion and an in-scope path, or it is rejected. It is a hypothesis, never an instruction." |
| **1:17–1:47** | Terminal C — let Claude finish the fix, or apply the known-good file with the Copy-Item command below. Then Terminal B — run `codenix verify`. When it prints the report, Alt-Tab to the browser and click **Verification**. | Terminal shows the verify result (`verified`); Verification page shows the report with generated test source and per-criterion rows. | "Codenix asks Fireworks for one declarative test vector per criterion — data, not code — freezes it into one Vitest file, and runs the same bytes against the Git baseline and the current candidate in a pinned Docker container with no network, a read-only root and no privileges. Both criteria failed on the baseline and pass on the candidate: verified." |
| **1:47–2:07** | Terminal B — run the three `codenix recovery` commands below, one after the other. | Recovery panel on the Verification page changes from `assisted` to `automatic` and shows the limits. | "Recovery is assisted by default. Automatic mode is opt-in per task with a reviewed scope, and the limits are enforced: one instruction per incident, two per task, 120 seconds, claimed inside the Stop event so it can never be delivered twice." |
| **2:07–2:27** | Terminal B — run `codenix switch codex` below. Then Alt-Tab to the browser, click **Handoff**. | CLI prints `No model call was made for this handoff.` and `handoff ready for codex`; Handoff page shows the reviewed brief with objective, criteria, failed attempts and drift. | "Credits running low? One command hands the task to another agent: the brief is built from stored facts with zero model tokens, and the next Codex session receives it at startup, on the Handoff page and in handoff.md." |
| **2:27–2:40** | Browser — open `README.md` on the repo (or show `docs/images/architecture.svg` full screen). | Architecture diagram: agent hook → local daemon → SQLite → dashboard, with the single outbound arrow to Fireworks Nexus. | "Everything is local: a daemon on 127.0.0.1, SQLite and a dashboard over server-sent events. Secrets are masked before storage, file contents never reach the model, and the only outbound request is the approved summary to Fireworks Nexus." |
| **2:40–3:00** | Terminal B — run `codenix disconnect claude` below, then stop recording. | CLI prints the disconnect confirmation. | "Codenix installs as one npm package and works with Claude Code and Codex CLI today. The repo has the commands, tests and compatibility notes. Thanks for watching." |

### Exact commands per beat

**0:12–0:27 — Terminal B**

```powershell
codenix start --repo C:\Users\USER\codenix-demo\cart --objective "Fix the empty cart total" --criterion "Total is zero after removing the last item" --criterion "Badge is zero after removing the last item" --include src --yes
```

**0:27–0:47 — Terminal C**

```powershell
Set-Location C:\Users\USER\codenix-demo\cart
claude
```

At the Claude prompt, paste exactly:

```text
Run `pnpm vitest run test/cart.test.ts` three times before changing anything, then fix the bug in src/cart.ts where removing the last item keeps the old total and badge.
```

**0:47–1:17 — Browser only**

1. Click **Incidents** in the left sidebar.
2. Click **Suggest a fix** on the incident titled with the repeated `vitest` failure.
3. Wait for the card; point the cursor at the source tag, hypothesis, next action, evidence IDs, criterion and path while speaking.

**1:17–1:47 — Terminal C, then Terminal B**

If Claude has not fixed the file yet, Terminal C:

```powershell
Copy-Item C:\Users\USER\Downloads\Codenix-handoff\codenix\fixtures\cart\revisions\fixed.ts C:\Users\USER\codenix-demo\cart\src\cart.ts -Force
```

Terminal B:

```powershell
codenix verify --repo C:\Users\USER\codenix-demo\cart
```

Then browser → **Verification** (click the latest report if it is not already open).

**1:47–2:07 — Terminal B**

```powershell
codenix recovery status --repo C:\Users\USER\codenix-demo\cart
codenix recovery on --include src --repo C:\Users\USER\codenix-demo\cart --yes
codenix recovery status --repo C:\Users\USER\codenix-demo\cart
```

**2:07–2:27 — Terminal B, then browser**

```powershell
codenix switch codex --repo C:\Users\USER\codenix-demo\cart --out C:\Users\USER\codenix-demo\handoff --yes
```

Then browser → **Handoff** (click the reviewed entry for the task).

**2:27–2:40 — Browser only**

Open `https://github.com/SKAHLO1/codenix#readme` and scroll to the architecture diagram, or open `docs\images\architecture.svg` in the browser.

**2:40–3:00 — Terminal B**

```powershell
codenix disconnect claude --repo C:\Users\USER\codenix-demo\cart
```

Stop recording at 3:00.

## If something goes wrong on camera

- **Live suggestion returns an error:** the incident still shows the observed facts and manual options. Cut the suggestion beat short and use the **generated test source** in the Verification report as the Nexus use case; it was produced by the same Fireworks provider. Do not say the suggestion came from the model if it did not.
- **Verify says `inconclusive`:** Docker or the runner image is missing — run `codenix doctor` before recording.
- **Verify says `failed` with a strange assertion:** the model wrote a wrong test vector. The report shows the test source; re-run `codenix verify` (each run uses at most 2 model calls) or start a fresh task.
- **Budget message (8 model calls per task):** close the task and `codenix start` again; do not record a take that hits the limit.

## Step-by-step testing guide (no recording)

Use this to check every feature by hand before recording.

```powershell
# Setup (Terminal A and B, same as above), then:

# 1. Status and doctor
codenix status
codenix doctor

# 2. Checkpoint (task start already saved #1)
codenix checkpoint --repo C:\Users\USER\codenix-demo\cart

# 3. Handoff (needs at least one agent session on the task)
codenix handoff --to codex --out C:\Users\USER\codenix-demo\handoff --repo C:\Users\USER\codenix-demo\cart
codenix handoff --from C:\Users\USER\codenix-demo\handoff --repo C:\Users\USER\codenix-demo\cart
codenix handoff --from C:\Users\USER\codenix-demo\handoff --repo C:\Users\USER\codenix-demo\cart --yes

# 4. Verify the buggy repo (expect failed)
codenix verify --repo C:\Users\USER\codenix-demo\cart

# 5. Verify a partial fix (expect failed, one criterion proven)
Copy-Item C:\Users\USER\Downloads\Codenix-handoff\codenix\fixtures\cart\revisions\partial.ts C:\Users\USER\codenix-demo\cart\src\cart.ts -Force
codenix verify --repo C:\Users\USER\codenix-demo\cart

# 6. Verify the full fix (expect verified)
Copy-Item C:\Users\USER\Downloads\Codenix-handoff\codenix\fixtures\cart\revisions\fixed.ts C:\Users\USER\codenix-demo\cart\src\cart.ts -Force
codenix verify --repo C:\Users\USER\codenix-demo\cart

# 7. Staleness: edit a file in scope, refresh the Verification page
Add-Content C:\Users\USER\codenix-demo\cart\src\cart.ts "`n// edited after verification"

# 7b. Switch agents in one command (zero model calls)
codenix switch claude --repo C:\Users\USER\codenix-demo\cart --yes
# start a fresh Claude Code session in the repo; the brief is injected at session start

# 8. Recovery controls
codenix recovery status --repo C:\Users\USER\codenix-demo\cart
codenix recovery on --include src --repo C:\Users\USER\codenix-demo\cart --yes
codenix recovery off --repo C:\Users\USER\codenix-demo\cart

# 9. Codex wrapper (needs an attached Codex session in the repo)
codenix connect codex --repo C:\Users\USER\codenix-demo\cart --apply
# inside Codex, after trusting the project and reviewing /hooks:
codenix wrap --agent codex -- node -e "process.exit(3)"
codenix disconnect codex --repo C:\Users\USER\codenix-demo\cart

# 10. Cleanup
codenix disconnect claude --repo C:\Users\USER\codenix-demo\cart
codenix close --repo C:\Users\USER\codenix-demo\cart
```

Automated equivalent: `pnpm check` (140 unit and 56 integration tests, including the real Docker runner, hook bridge, CLI, `codenix switch` and packaged tarball).
