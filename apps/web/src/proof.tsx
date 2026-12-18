import { useCallback, useEffect, useState } from 'react'
import type { RecoveryStatus, TaskDetail, VerificationReport } from '@codenix/contracts'
import { clock } from './activity'
import { api } from './api'

const VERDICT_TONE: Record<string, string> = { verified: 'green', partial: 'amber', failed: 'red', inconclusive: '' }
const CASE_TONE: Record<string, string> = { verified: 'green', unproven: 'amber', failed: 'red', skipped: 'amber', error: '' }

function CaseCell({ run }: { run: VerificationReport['criteria'][number]['before'] }) {
  if (run.status === 'passed') return <span className="tag added">passed</span>
  if (run.status === 'failed') return <span className="tag deleted" title={run.failure}>failed</span>
  if (run.status === 'skipped') return <span className="tag modified">skipped</span>
  if (run.status === 'not-run') return <span className="tag">not run</span>
  return <span className="tag">error</span>
}

/** F07 Proof page: runs verification and shows the report, with F08 recovery controls. */
export function Proof({ detail }: { detail: TaskDetail }) {
  const { task } = detail
  const [list, setList] = useState<VerificationReport[] | null>(null)
  const [recovery, setRecovery] = useState<RecoveryStatus | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmScope, setConfirmScope] = useState(false)

  const load = useCallback(() => {
    api<{ verifications: VerificationReport[] }>('GET', `/v1/tasks/${task.id}/verifications`).then(
      (r) => setList(r.verifications),
      (e: Error) => setError(e.message),
    )
    api<RecoveryStatus>('GET', `/v1/tasks/${task.id}/recovery`).then(setRecovery, () => {})
  }, [task.id])
  useEffect(() => void load(), [load, detail])

  // A running verification refreshes on its own until it finishes.
  const running = list?.some((v) => v.state === 'running')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(load, 1500)
    return () => clearInterval(timer)
  }, [running, load])

  const verify = () => {
    setBusy(true)
    api<VerificationReport>('POST', `/v1/tasks/${task.id}/verifications`, {})
      .then(
        () => {
          setError('')
          load()
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusy(false))
  }
  const act = (work: Promise<unknown>) => work.then(() => { setError(''); load() }, (e: Error) => setError(e.message))
  const scope = task.scope.length ? task.scope : ['.']

  const latest = list?.[0]
  return (
    <div className="stack section">
      {error && <p className="error" role="alert">{error}</p>}
      <section className="box pad stack tight">
        <div className="between">
          <h2>Verification</h2>
          <button className="primary" onClick={verify} disabled={busy || task.replay}>Run verification</button>
        </div>
        <p>Codenix generates a declarative test vector per criterion, freezes one Vitest file, and runs the same bytes against an immutable baseline snapshot and the current candidate inside the isolated Docker runner. The existing suite runs separately on both.</p>
        <p className="small muted">Requires Docker and the runner image. No unsandboxed fallback: without them the verdict is inconclusive.</p>
      </section>

      {list && list.length === 0 && <p className="muted">No verification has run for this task yet.</p>}
      {latest && (
        <section className="box pad stack tight">
          <div className="between">
            <div className="row">
              <h2>Report</h2>
              <span className={`pill ${latest.verdict ? (VERDICT_TONE[latest.verdict] ?? '') : ''}`}>{latest.state === 'running' ? 'running' : (latest.verdict ?? latest.state)}</span>
              {latest.stale && <span className="pill amber">stale</span>}
            </div>
            <div className="row">
              <a href={`/v1/verifications/${latest.id}/export?format=md`} download>Export Markdown</a>
              <a href={`/v1/verifications/${latest.id}/export?format=json`} download>Export JSON</a>
            </div>
          </div>
          <p className="small muted">
            {clock(latest.createdAt)} · baseline <span className="mono">{latest.snapshots.baseSha.slice(0, 12)}</span> · candidate <span className="mono">{latest.snapshots.candidateDigest.slice(0, 12)}</span> · test <span className="mono">{latest.snapshots.testHash.slice(0, 12)}</span>
          </p>
          {latest.stale && <p className="small">{latest.staleReason}</p>}
          {latest.error && <p className="error">{latest.error}</p>}
          <table className="table">
            <thead>
              <tr><th>Criterion</th><th>Status</th><th>Baseline</th><th>Candidate</th></tr>
            </thead>
            <tbody>
              {latest.criteria.map((c) => (
                <tr key={c.id}>
                  <td>{c.id}: {c.text}</td>
                  <td><span className={`tag ${CASE_TONE[c.status] ?? ''}`}>{c.status}</span></td>
                  <td><CaseCell run={c.before} /></td>
                  <td><CaseCell run={c.after} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small">
            Existing suite — baseline: <b>{latest.suite.baseline?.status ?? 'not run'}</b>, candidate: <b>{latest.suite.candidate?.status ?? 'not run'}</b>
            {latest.suite.preExistingFailures.length > 0 && ` (${latest.suite.preExistingFailures.length} pre-existing failure(s) on the baseline)`}
          </p>
          {latest.limitations.length > 0 && (
            <>
              <h3>Limitations</h3>
              <ul className="criteria">{latest.limitations.map((l) => <li key={l}>{l}</li>)}</ul>
            </>
          )}
          <h3>Next action</h3>
          <p>{latest.nextAction}</p>
          <details>
            <summary className="small">Test source (identical bytes on both runs)</summary>
            <pre tabIndex={0} aria-label="Generated test source">{latest.testSource}</pre>
          </details>
          {list.length > 1 && (
            <p className="small muted">
              Earlier reports:{' '}
              {list.slice(1).map((v) => (
                <a key={v.id} href={`/v1/verifications/${v.id}/export?format=md`} title={v.stale ? 'stale' : undefined}>
                  {clock(v.createdAt)} ({v.verdict ?? v.state}{v.stale ? ', stale' : ''}){' '}
                </a>
              ))}
            </p>
          )}
        </section>
      )}

      {recovery && (
        <section className="box pad stack tight">
          <div className="between">
            <h2>Recovery</h2>
            <span className={`pill ${recovery.mode === 'automatic' ? 'amber' : ''}`}>{recovery.mode}</span>
          </div>
          <p className="small muted">
            Provider: {recovery.provider.label}. Interventions used: {recovery.usedThisTask} of {recovery.limits.maxPerTask}. Limits: {recovery.limits.maxPerIncident} per incident, {recovery.limits.deliveryTimeoutMs / 1000}s per intervention.
          </p>
          <p className="small">
            Assisted mode suggests a fix you can copy or send. Automatic mode lets Codenix send one corrective instruction per incident at the next Claude Code Stop event, then verify the result. It never auto-approves tools or changes sandbox settings.
          </p>
          {recovery.mode === 'assisted' ? (
            <div className="stack tight">
              <label className="row small">
                <input type="checkbox" checked={confirmScope} onChange={(e) => setConfirmScope(e.target.checked)} />
                I reviewed the file scope: <span className="mono">{scope.join(', ')}</span>
              </label>
              <div>
                <button disabled={!confirmScope || task.replay} onClick={() => void act(api('POST', `/v1/tasks/${task.id}/recovery`, { mode: 'automatic', confirmedScope: scope }))}>
                  Enable automatic recovery
                </button>
              </div>
            </div>
          ) : (
            <div>
              <button onClick={() => void act(api('POST', `/v1/tasks/${task.id}/recovery/cancel`))}>Stop recovery</button>
              <p className="small muted">Stop recovery cancels pending Codenix work and returns to assisted mode. The host agent may still be running.</p>
            </div>
          )}
          {recovery.interventions.length > 0 && (
            <ul className="criteria">
              {recovery.interventions.slice(0, 10).map((i) => (
                <li key={i.id}>
                  <span className="tag">{i.state}</span> {clock(i.createdAt)} {i.note && <span className="muted">— {i.note}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
