import { randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Criterion, RunSummary, Task, VerificationCase, VerificationReport, Workspace } from '@codenix/contracts'
import { computeVerdict, renderReportMarkdown, renderTestFile, testHash, validateVectors } from '@codenix/core'
import type { CaseProvider } from '@codenix/nexus'
import { runTests, runnerStatus, type RunResult, type TestCase } from '@codenix/runner'
import type { Store } from '@codenix/storage'
import { HttpError } from './errors'
import { archiveTree } from './git'
import { exportNames, manifest, manifestDigest } from './manifest'

/** Where the generated criteria test lives inside a snapshot, away from the existing suite. */
export const CRITERIA_TEST = 'codenix/criteria.test.ts'
const SUITE_GLOB = 'test/**/*.test.ts'
const MAX_FILE_BYTES = 8 * 1024 * 1024

const summarize = (r: RunResult): RunSummary | null => {
  if (r.status === 'error' && /no tests ran/i.test(r.reason ?? '')) return null
  const count = (status: TestCase['status']) => r.tests.filter((t) => t.status === status).length
  return {
    status: r.status,
    ...(r.reason ? { reason: r.reason } : {}),
    passed: count('passed'),
    failed: count('failed'),
    skipped: count('skipped') + count('todo'),
    total: r.tests.length,
    durationMs: r.durationMs,
  }
}

const caseRun = (run: RunResult, criterionId: string): VerificationCase['before'] => {
  if (run.status === 'unavailable' || run.status === 'error' || run.status === 'timeout') {
    return { status: 'error', failure: run.reason ?? run.status }
  }
  const test = run.tests.find((t) => t.name.startsWith(`${criterionId}:`))
  if (!test) return { status: 'not-run', failure: 'The generated test for this criterion did not run.' }
  if (test.status === 'passed') return { status: 'passed' }
  if (test.status === 'failed') return { status: 'failed', failure: test.failure }
  return { status: 'skipped' }
}

const classify = (before: VerificationCase['before'], after: VerificationCase['before']): { status: VerificationCase['status']; reason?: string } => {
  if (before.status === 'error' || after.status === 'error') return { status: 'error', reason: before.failure ?? after.failure }
  if (before.status === 'skipped' || after.status === 'skipped') return { status: 'skipped', reason: 'The generated test was skipped, so this criterion is unproven.' }
  if (after.status === 'failed') return { status: 'failed', reason: after.failure ?? 'The candidate failed this criterion.' }
  if (before.status === 'passed' && after.status === 'passed') return { status: 'unproven', reason: 'The test already passed on the baseline, so it proves nothing about the fix.' }
  if (before.status === 'failed' && after.status === 'passed') return { status: 'verified' }
  if (before.status === 'not-run' || after.status === 'not-run') return { status: 'error', reason: 'The generated test did not run on one of the snapshots.' }
  return { status: 'unproven', reason: 'The runs did not compare (baseline passed, candidate not run).' }
}

/**
 * F06/F07: runs the same generated test bytes against an immutable baseline extracted from
 * Git objects and a candidate copied from the approved manifest, then the existing suite on
 * both, inside the pinned offline runner. Never resets the checkout; no unsandboxed fallback.
 */
export class Verifications {
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly newId: () => string = randomUUID,
    private readonly caseProvider: CaseProvider,
    private readonly changed: (taskId: string) => void = () => {},
    private readonly onFinished: (report: VerificationReport, interventionId?: string) => void = () => {},
    private readonly beforeGenerate: (taskId: string) => void = () => {},
  ) {}

  async start(taskId: string, input: { vectors?: unknown; interventionId?: string }): Promise<VerificationReport> {
    const task = this.store.task(taskId)
    if (!task) throw new HttpError(404, 'not_found', 'That task was not found.')
    if (task.replay) throw new HttpError(422, 'replay_unsupported', 'Verification is not available for the sample replay.')
    const workspace = this.store.workspace(task.workspaceId)
    if (!workspace) throw new HttpError(404, 'not_found', 'That workspace was not found.')

    const vectors = input.vectors
      ? this.check(input.vectors, task.criteria)
      : await this.generate(task, workspace)
    const source = renderTestFile(vectors)
    const runnerReady = await runnerStatus()

    const report: VerificationReport = {
      id: this.newId(),
      taskId,
      objective: task.objective,
      state: 'running',
      verdict: null,
      criteria: task.criteria.map((c) => ({ id: c.id, text: c.text, status: 'error' as const, before: { status: 'not-run' }, after: { status: 'not-run' } })),
      suite: { baseline: null, candidate: null, preExistingFailures: [] },
      snapshots: {
        baseSha: task.baseSha,
        candidateDigest: manifestDigest(manifest(workspace.root, task.scope)),
        testHash: testHash(vectors),
        imageId: runnerReady ? 'pending' : null,
      },
      vectors,
      testSource: source,
      limitations: [],
      nextAction: 'The isolated runner is comparing the baseline and the candidate.',
      stale: false,
      staleReason: null,
      error: null,
      createdAt: this.now().toISOString(),
      finishedAt: null,
    }
    this.store.insertVerification(report)
    // One verification at a time per task, so snapshot copies never race each other.
    const run = (this.queues.get(taskId) ?? Promise.resolve()).then(() => this.run(task.id, report.id, source, input.interventionId))
    this.queues.set(taskId, run)
    void run.finally(() => {
      if (this.queues.get(taskId) === run) this.queues.delete(taskId)
    })
    return report
  }

  view(id: string): VerificationReport {
    const report = this.store.verification(id)
    if (!report) throw new HttpError(404, 'not_found', 'That verification was not found.')
    return this.staleness(report)
  }

  latest(taskId: string): VerificationReport | undefined {
    const report = this.store.verifications(taskId)[0]
    return report && this.staleness(report)
  }

  list(taskId: string): VerificationReport[] {
    return this.store.verifications(taskId).map((r) => this.staleness(r))
  }

  markdown(id: string): string {
    return renderReportMarkdown(this.view(id))
  }

  /** A report is stale when the workspace no longer matches the tested candidate snapshot. */
  private staleness(report: VerificationReport): VerificationReport {
    const task = this.store.task(report.taskId)
    const workspace = task && this.store.workspace(task.workspaceId)
    if (!task || !workspace || task.replay) return { ...report, stale: false, staleReason: null }
    const current = manifestDigest(manifest(workspace.root, task.scope))
    const stale = current !== report.snapshots.candidateDigest
    return { ...report, stale, staleReason: stale ? 'Files changed after this run, so it no longer describes the current candidate.' : null }
  }

  private check(vectors: unknown, criteria: Criterion[]) {
    const checked = validateVectors(vectors, criteria)
    if (!checked.ok) throw new HttpError(422, 'bad_vectors', checked.reason)
    return checked.vectors
  }

  /** Model-generated declarative vectors, validated against the criteria before any run. */
  private async generate(task: Task, workspace: Workspace) {
    this.beforeGenerate(task.id)
    const files = manifest(workspace.root, task.scope).map((f) => f.path)
    const module = files.find((f) => /\.ts$/.test(f) && !f.startsWith('test/') && !f.includes('.test.')) ?? files.find((f) => /\.ts$/.test(f))
    if (!module) throw new HttpError(422, 'no_module', 'No TypeScript module is included in this task, so no test vector can be generated.')
    const exports = exportNames(workspace.root, module)
    if (!exports.length) throw new HttpError(422, 'no_exports', `"${module}" exports no functions, so no test vector can be generated.`)
    const vectors = []
    const missing: string[] = []
    for (const criterion of task.criteria) {
      const outcome = await this.caseProvider.generateCase(criterion, { module, exports })
      if (outcome.ok) vectors.push(outcome.vector)
      else missing.push(`${criterion.id} (${outcome.message})`)
    }
    if (!vectors.length) {
      throw new HttpError(422, 'no_vectors', `No test vector could be generated. ${missing.join('; ')}`)
    }
    return this.check(vectors, task.criteria)
  }

  private async run(taskId: string, reportId: string, source: string, interventionId?: string) {
    const task = this.store.task(taskId)!
    const workspace = this.store.workspace(task.workspaceId)!
    const report = this.store.verification(reportId)!
    const dirs: string[] = []
    try {
      const base = mkdtempSync(join(tmpdir(), 'codenix-base-'))
      const candidate = mkdtempSync(join(tmpdir(), 'codenix-candidate-'))
      const tarFile = join(tmpdir(), `codenix-${this.newId()}.tar`)
      dirs.push(base, candidate)
      await archiveTree(workspace.root, task.baseSha, base, tarFile)
      rmSync(tarFile, { force: true })
      this.copyCandidate(workspace.root, candidate, task.scope)
      // The same test bytes are written into both snapshots before either run.
      for (const dir of [base, candidate]) {
        mkdirSync(dirname(join(dir, CRITERIA_TEST)), { recursive: true })
        writeFileSync(join(dir, CRITERIA_TEST), source)
      }

      const before = await runTests({ snapshotDir: base, include: [CRITERIA_TEST] })
      const after = await runTests({ snapshotDir: candidate, include: [CRITERIA_TEST] })
      const suiteB = await runTests({ snapshotDir: base, include: [SUITE_GLOB] })
      const suiteC = await runTests({ snapshotDir: candidate, include: [SUITE_GLOB] })

      const cases: VerificationCase[] = report.vectors.map((v) => {
        const beforeRun = caseRun(before, v.criterionId)
        const afterRun = caseRun(after, v.criterionId)
        const verdict = classify(beforeRun, afterRun)
        return { criterionId: v.criterionId, ...verdict, before: beforeRun, after: afterRun }
      })
      const suiteBaseline = summarize(suiteB)
      const suiteCandidate = summarize(suiteC)
      const preExisting = suiteBaseline?.status === 'failed' ? suiteB.tests.filter((t) => t.status === 'failed').map((t) => `${t.file}: ${t.name}`) : []
      const runsAvailable = ['passed', 'failed'].includes(before.status) && ['passed', 'failed'].includes(after.status)
      const decided = computeVerdict({ cases, suiteBaseline, suiteCandidate, runsAvailable })

      const done: VerificationReport = {
        ...report,
        state: 'done',
        verdict: decided.verdict,
        criteria: report.criteria.map((c) => {
          const found = cases.find((x) => x.criterionId === c.id)
          return found ? { ...c, status: found.status, reason: found.reason, before: found.before, after: found.after } : { ...c, status: 'error' as const, reason: 'No test vector covered this criterion.', before: { status: 'not-run' }, after: { status: 'not-run' } }
        }),
        suite: { baseline: suiteBaseline, candidate: suiteCandidate, preExistingFailures: preExisting },
        limitations: decided.limitations,
        nextAction: decided.nextAction,
        snapshots: { ...report.snapshots, imageId: before.imageId ?? report.snapshots.imageId },
        finishedAt: this.now().toISOString(),
      }
      this.store.updateVerification(done)
      this.changed(taskId)
      this.onFinished(done, interventionId)
    } catch (error) {
      const failed: VerificationReport = {
        ...report,
        state: 'unavailable',
        error: `The verification could not run: ${(error as Error).message}`.slice(0, 500),
        limitations: ['The runner or the snapshot failed, so nothing was verified.'],
        nextAction: 'Check Docker, the runner image and the task scope, then run the verification again.',
        finishedAt: this.now().toISOString(),
      }
      this.store.updateVerification(failed)
      this.changed(taskId)
      this.onFinished(failed, interventionId)
    } finally {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  }

  /** Copies the approved manifest into a fresh snapshot. Rejects symlinks and oversized files. */
  private copyCandidate(root: string, out: string, scope: string[]) {
    for (const file of manifest(root, scope)) {
      const abs = join(root, file.path)
      const stat = lstatSync(abs)
      if (stat.isSymbolicLink()) throw new HttpError(422, 'bad_scope', `"${file.path}" is a symbolic link and cannot be snapshotted.`)
      if (stat.size > MAX_FILE_BYTES) throw new HttpError(422, 'bad_scope', `"${file.path}" is larger than 8 MiB and cannot be snapshotted.`)
      const target = join(out, file.path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(abs, target)
    }
  }
}
