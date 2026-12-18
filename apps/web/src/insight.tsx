import { useCallback, useEffect, useState } from 'react'
import type {
  CheckpointMeta,
  CheckpointView,
  Drift,
  HandoffExport,
  HandoffMeta,
  HandoffPreview,
  HostAgent,
  Incident,
  IncidentDetail,
  Intervention,
  SuggestionRecord,
  TaskDetail,
} from '@codenix/contracts'
import { AGENT_NAMES, clock } from './activity'
import { api } from './api'

const AGENTS: { value: HostAgent; label: string }[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex CLI' },
]

const STATUS_TONE: Record<string, string> = { open: 'red', resolved: 'green', dismissed: '', exported: 'blue', reviewed: 'amber', consumed: 'green' }

function DriftList({ drift }: { drift: Drift }) {
  const changed = drift.entries.filter((e) => e.status !== 'unchanged')
  if (!drift.drift) return <p className="muted small">No file differences from the recorded hashes.</p>
  return (
    <ul className="rows" aria-label="File differences">
      {changed.map((e) => (
        <li key={e.path} className="row small">
          <span className={`tag ${e.status}`}>{e.status}</span>
          <span className="mono">{e.path}</span>
        </li>
      ))}
    </ul>
  )
}

// Incidents (F02)

export function Incidents({ detail }: { detail: TaskDetail }) {
  const { task, sessions } = detail
  const [list, setList] = useState<Incident[] | null>(null)
  const [error, setError] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [evidence, setEvidence] = useState<IncidentDetail | null>(null)
  const [suggestions, setSuggestions] = useState<Record<string, SuggestionRecord[]>>({})
  const [queued, setQueued] = useState<Record<string, string>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(() => {
    api<{ incidents: Incident[] }>('GET', `/v1/tasks/${task.id}/incidents`).then(
      (r) => {
        setList(r.incidents)
        setError('')
      },
      (e: Error) => setError(e.message),
    )
  }, [task.id, task.lastSeq])
  useEffect(() => void load(), [load])

  const loadSuggestions = useCallback((id: string) => {
    api<{ suggestions: SuggestionRecord[] }>('GET', `/v1/incidents/${id}/suggestions`).then(
      (r) => setSuggestions((old) => ({ ...old, [id]: r.suggestions })),
      () => {},
    )
  }, [])

  const act = (id: string, action: 'dismiss' | 'mute') =>
    api('POST', `/v1/incidents/${id}/actions`, { action }).then(load, (e: Error) => setError(e.message))
  const suggest = (id: string) => {
    setBusyId(id)
    api<SuggestionRecord>('POST', `/v1/incidents/${id}/actions`, { action: 'suggest' })
      .then(
        (s) => {
          setSuggestions((old) => ({ ...old, [id]: [s, ...(old[id] ?? []).filter((x) => x.id !== s.id)] }))
          setError('')
        },
        (e: Error) => {
          setError(e.message)
          loadSuggestions(id)
        },
      )
      .finally(() => setBusyId(null))
  }
  const send = (id: string) => {
    setBusyId(id)
    api<Intervention>('POST', `/v1/incidents/${id}/actions`, { action: 'send' })
      .then(
        (i) => {
          setQueued((old) => ({ ...old, [id]: `Queued (${i.state}). The instruction is sent at the next eligible Stop event of this session.` }))
          setError('')
          load()
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusyId(null))
  }
  const toggle = (id: string) => {
    if (openId === id) {
      setOpenId(null)
      setEvidence(null)
      return
    }
    setOpenId(id)
    api<IncidentDetail>('GET', `/v1/incidents/${id}`).then(setEvidence, (e: Error) => setError(e.message))
    loadSuggestions(id)
  }
  const agentOf = (sessionId: string) => AGENT_NAMES[sessions.find((s) => s.id === sessionId)?.agent ?? 'replay']

  return (
    <div className="stack section">
      {error && <p className="error" role="alert">{error}</p>}
      <section className="box">
        <div className="head between">
          <h2>Repeated failures</h2>
          <span className="pill">{list?.length ?? 0} total</span>
        </div>
        {!list ? null : list.length === 0 ? (
          <p className="empty muted">
            No repeated failures yet. An incident opens when the same failed action repeats three times within 120 seconds with the same
            error and unchanged files. Reads, polling, cancellations and results without an exit status are ignored.
          </p>
        ) : (
          <ul className="rows">
            {list.map((i) => (
              <li key={i.id}>
                <div className="between">
                  <div className="row">
                    <span className={`pill ${STATUS_TONE[i.status] ?? ''}`}>{i.muted ? 'muted' : i.status}</span>
                    <b className="mono">{i.operation}</b>
                  </div>
                  <span className="small muted">{i.count}x · {agentOf(i.sessionId)} · last {clock(i.lastAt)}</span>
                </div>
                <p>{i.error}</p>
                <p className="small muted">{i.why}</p>
                {i.paths.length > 0 && <p className="small muted">Files: <span className="mono">{i.paths.join(', ')}</span></p>}
                {i.confidence === 'low' && (
                  <p className="small muted">The file digest covered the whole workspace, not a specific target, so confidence is lowered.</p>
                )}
                <div className="row">
                  <button onClick={() => toggle(i.id)} aria-expanded={openId === i.id}>
                    {openId === i.id ? 'Hide evidence' : `Show evidence (${i.evidenceIds.length})`}
                  </button>
                  {i.status === 'open' && (
                    <>
                      <button onClick={() => suggest(i.id)} disabled={busyId === i.id}>Suggest a fix</button>
                      <button onClick={() => void act(i.id, 'dismiss')}>Dismiss</button>
                      <button onClick={() => void act(i.id, 'mute')}>Mute this signature</button>
                    </>
                  )}
                </div>
                {queued[i.id] && <p className="small">{queued[i.id]}</p>}
                {suggestions[i.id]?.slice(0, 2).map((s) => (
                  <div key={s.id} className="suggestion">
                    <div className="row small">
                      <span className={`tag ${s.source === 'fireworks' ? 'modified' : ''}`}>{s.source === 'fireworks' ? 'Fireworks Nexus' : 'labeled fixture'}</span>
                      <span className="pill">{s.status}</span>
                      <span className="muted">hypothesis, not fact</span>
                    </div>
                    {s.status === 'rejected' ? (
                      <p className="small muted">Rejected response: {s.payload.nextAction}</p>
                    ) : (
                      <>
                        <p><b>Hypothesis:</b> {s.payload.hypothesis}</p>
                        <p><b>Next action:</b> {s.payload.nextAction}</p>
                        <p className="small muted">
                          Check <span className="mono">{s.payload.checkId}</span> · files <span className="mono">{s.payload.affectedPaths.join(', ')}</span> · evidence <span className="mono">{s.payload.evidenceIds.join(', ')}</span>
                        </p>
                        {s.note && <p className="small muted">{s.note}</p>}
                        <div className="row">
                          <button onClick={() => void navigator.clipboard?.writeText(`${s.payload.hypothesis}\n${s.payload.nextAction}`)}>Copy</button>
                          {i.status === 'open' && s.status === 'ready' && (
                            <button onClick={() => send(i.id)} disabled={busyId === i.id}>Send at next stop</button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}
                {openId === i.id && evidence?.incident.id === i.id && (
                  <div className="detail" style={{ padding: 0 }}>
                    <ol className="criteria">
                      {evidence.evidence.map((e) => (
                        <li key={e.id}>
                          <span className="mono">#{e.seq}</span> {clock(e.receivedAt)} — <span className="mono">{e.operation ?? e.tool ?? e.kind}</span>
                          {e.errorExcerpt && <pre tabIndex={0} aria-label="Error output">{e.errorExcerpt}</pre>}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="small muted">
        Dismissing closes one incident for the rest of its streak. Muting stops that exact signature from alerting again in this session.
        Suggestions are always shown as hypotheses. Sending one queues a single instruction for the next eligible Stop event; Claude Code only for now.
      </p>
    </div>
  )
}

// Checkpoints (F04)

export function Checkpoints({ detail }: { detail: TaskDetail }) {
  const { task } = detail
  const [list, setList] = useState<CheckpointMeta[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<CheckpointView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const loadList = useCallback(() => {
    api<{ checkpoints: CheckpointMeta[] }>('GET', `/v1/tasks/${task.id}/checkpoints`).then(
      (r) => {
        setList(r.checkpoints)
        setError('')
        setSelected((cur) => (cur && r.checkpoints.some((c) => c.id === cur) ? cur : (r.checkpoints[0]?.id ?? null)))
      },
      (e: Error) => setError(e.message),
    )
  }, [task.id, task.lastSeq])
  useEffect(() => void loadList(), [loadList])

  useEffect(() => {
    if (!selected) {
      setView(null)
      return
    }
    let alive = true
    api<CheckpointView>('GET', `/v1/checkpoints/${selected}`).then(
      (v) => alive && setView(v),
      (e: Error) => alive && setError(e.message),
    )
    return () => {
      alive = false
    }
  }, [selected, list])

  const save = () => {
    setBusy(true)
    api<CheckpointView>('POST', `/v1/tasks/${task.id}/checkpoints`, { trigger: 'manual' })
      .then(
        (v) => {
          setSelected(v.meta.id)
          setView(v)
          void loadList()
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusy(false))
  }

  return (
    <div className="stack section">
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        <button className="primary" onClick={save} disabled={busy || task.replay}>Save a checkpoint now</button>
        <span className="small muted">Built from recorded facts only. Saving never changes your files.</span>
      </div>
      <section className="box">
        <div className="head between">
          <h2>Checkpoints</h2>
          <span className="pill">{list?.length ?? 0} saved</span>
        </div>
        {!list ? null : list.length === 0 ? (
          <p className="empty muted">No checkpoints yet.</p>
        ) : (
          <ul className="rows">
            {list.map((c) => (
              <li key={c.id}>
                <button className="link" aria-pressed={selected === c.id} onClick={() => setSelected(c.id)}>
                  <span className="row">
                    <b>#{c.seq}</b>
                    <span className={`tag ${c.trigger === 'incident' ? 'modified' : c.trigger === 'handoff' ? 'added' : ''}`}>{c.trigger}</span>
                    <span className="small muted">{clock(c.createdAt)} · digest <span className="mono">{c.digest.slice(0, 12)}</span></span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {view && (
        <section className="box pad stack tight">
          <div className="between">
            <h2>Checkpoint #{view.meta.seq} <span className="muted">({view.meta.trigger})</span></h2>
            <div className="row">
              <a href={`/v1/checkpoints/${view.meta.id}/export?format=md`} download>Export Markdown</a>
              <a href={`/v1/checkpoints/${view.meta.id}/export?format=json`} download>Export JSON</a>
            </div>
          </div>
          <p>{view.payload.objective}</p>
          <h3>Criteria</h3>
          <ol className="criteria">
            {view.payload.criteria.map((c) => (
              <li key={c.id}><span className="tag">{c.status}</span> {c.text}</li>
            ))}
          </ol>
          <h3>Observed facts</h3>
          <h4>Completed work</h4>
          {view.payload.observed.completed.length ? (
            <ul className="criteria">{view.payload.observed.completed.map((c) => <li key={c.text}>{c.text}</li>)}</ul>
          ) : <p className="muted small">None recorded.</p>}
          <h4>Failed attempts</h4>
          {view.payload.observed.failedAttempts.length ? (
            <ul className="criteria">
              {view.payload.observed.failedAttempts.map((f) => (
                <li key={`${f.operation}-${f.count}`}>
                  <span className="mono">{f.operation}</span> — {f.error} ({f.count}x)
                </li>
              ))}
            </ul>
          ) : <p className="muted small">None recorded.</p>}
          <h4>Decisions</h4>
          {view.payload.observed.decisions.length ? (
            <ul className="criteria">{view.payload.observed.decisions.map((d) => <li key={d.text}>{d.text}</li>)}</ul>
          ) : <p className="muted small">None recorded.</p>}
          <h4>Last test evidence</h4>
          <p className="small">
            {view.payload.observed.lastTest
              ? `${view.payload.observed.lastTest.passed} passed, ${view.payload.observed.lastTest.failed} failed of ${view.payload.observed.lastTest.total} (${clock(view.payload.observed.lastTest.at)})`
              : 'No test output was observed.'}
          </p>
          <h4>Open risks</h4>
          {view.payload.observed.openRisks.length ? (
            <ul className="criteria">{view.payload.observed.openRisks.map((r) => <li key={r}>{r}</li>)}</ul>
          ) : <p className="muted small">None recorded.</p>}
          <h4>Files ({view.payload.observed.paths.length})</h4>
          <p className="small muted">Each included file is recorded by path and SHA-256 hash. Contents are never stored.</p>
          <h4>Drift now</h4>
          <DriftList drift={view.drift} />
          <h3>Proposed next step <span className="tag">not observed</span></h3>
          <p>{view.payload.proposed.nextAction}</p>
          {view.payload.proposed.nextCheck && <p className="small muted">Next check: {view.payload.proposed.nextCheck}</p>}
        </section>
      )}
    </div>
  )
}

// Handoff (F05)

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  URL.revokeObjectURL(url)
}

export function Handoff({ detail }: { detail: TaskDetail }) {
  const { task } = detail
  const [to, setTo] = useState<HostAgent>('claude')
  const [preview, setPreview] = useState<HandoffPreview | null>(null)
  const [list, setList] = useState<HandoffMeta[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const loadList = useCallback(() => {
    api<{ handoffs: HandoffMeta[] }>('GET', `/v1/tasks/${task.id}/handoffs`).then(
      (r) => {
        setList(r.handoffs)
        setError('')
      },
      (e: Error) => setError(e.message),
    )
  }, [task.id, task.lastSeq])
  useEffect(() => void loadList(), [loadList])

  const doPreview = () => {
    setBusy(true)
    api<HandoffPreview>('GET', `/v1/tasks/${task.id}/handoff/preview?to=${to}`)
      .then(
        (p) => {
          setPreview(p)
          setError('')
        },
        (e: Error) => {
          setPreview(null)
          setError(e.message)
        },
      )
      .finally(() => setBusy(false))
  }
  const doExport = () => {
    setBusy(true)
    api<HandoffExport>('POST', `/v1/tasks/${task.id}/handoff`, { to })
      .then(
        (r) => {
          download(`handoff-${to}.json`, JSON.stringify(r.bundle, null, 2) + '\n', 'application/json')
          download(`handoff-${to}.md`, r.markdown, 'text/markdown')
          setPreview(null)
          void loadList()
        },
        (e: Error) => setError(e.message),
      )
      .finally(() => setBusy(false))
  }

  return (
    <div className="stack section">
      {error && <p className="error" role="alert">{error}</p>}
      <section className="box pad stack tight">
        <h2>Prepare a handoff</h2>
        <p>A handoff saves a fresh checkpoint, then exports a Markdown brief and versioned JSON with the baseline, remaining criteria, prior failed attempts and any file drift.</p>
        <div className="row">
          <label htmlFor="handoff-to">Target agent</label>
          <select id="handoff-to" value={to} onChange={(e) => { setTo(e.target.value as HostAgent); setPreview(null) }}>
            {AGENTS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
          </select>
          <button onClick={doPreview} disabled={busy || task.replay}>Preview</button>
          <button className="primary" onClick={doExport} disabled={busy || task.replay}>Export JSON and Markdown</button>
        </div>
        <p className="small muted">Or from a terminal: <code>codenix switch {to}</code> exports and binds in one step, or <code>codenix handoff --to {to} --out ./handoff</code> exports files only.</p>
      </section>
      {preview && (
        <section className="box pad stack tight">
          <h2>Preview for {AGENTS.find((a) => a.value === preview.to)?.label}</h2>
          <p className="small muted">Checkpoint #{preview.checkpointSeq} · digest <span className="mono">{preview.checkpointDigest.slice(0, 12)}</span></p>
          <h3>Remaining criteria</h3>
          <ul className="criteria">{preview.remainingCriteria.map((c) => <li key={c.id}>{c.id}: {c.text}</li>)}</ul>
          <h3>Prior failed attempts</h3>
          {preview.failedAttempts.length ? (
            <ul className="criteria">
              {preview.failedAttempts.map((f) => <li key={`${f.operation}-${f.count}`}><span className="mono">{f.operation}</span> — {f.error} ({f.count}x)</li>)}
            </ul>
          ) : <p className="muted small">None recorded.</p>}
          <h3>File differences</h3>
          <DriftList drift={preview.drift} />
          <h3>Brief</h3>
          <pre tabIndex={0} aria-label="Handoff brief">{preview.markdown}</pre>
        </section>
      )}
      <section className="box pad stack tight">
        <h2>Import a handoff</h2>
        <p>From the repository checkout on the receiving machine, review and import a brief with:</p>
        <pre>{'codenix handoff --from ./handoff --repo .\n# or: codenix resume --from ./handoff/handoff.json'}</pre>
        <p className="small muted">
          Import checks the size, schema, digest, repository and baseline commit. Imported text is shown as plain text and never executed.
          A changed file requires review. An imported task always starts in assisted mode: automatic recovery is never inherited.
          The brief is shown to the next session of the target agent.
        </p>
      </section>
      <section className="box">
        <div className="head between">
          <h2>Handoff history</h2>
          <span className="pill">{list.length} records</span>
        </div>
        {list.length === 0 ? (
          <p className="empty muted">No handoffs for this task yet.</p>
        ) : (
          <ul className="rows">
            {list.map((h) => (
              <li key={h.id}>
                <div className="between">
                  <div className="row">
                    <span className={`pill ${STATUS_TONE[h.status] ?? ''}`}>{h.status}</span>
                    <b>to {AGENT_NAMES[h.to]}</b>
                    <span className="small muted">checkpoint #{h.checkpointSeq} · {clock(h.createdAt)}</span>
                  </div>
                  {h.drift && <span className="tag modified">files differed</span>}
                  {h.deliveredAt && <span className="tag added">injected at session start</span>}
                  {h.status === 'consumed' && !h.deliveredAt && <span className="tag">visible start event</span>}
                  {h.status === 'reviewed' && h.boundSessionId && !h.deliveredAt && <span className="tag">bound, awaiting session start</span>}
                </div>
                <details>
                  <summary className="small">Show brief</summary>
                  <pre tabIndex={0} aria-label="Handoff brief">{h.brief}</pre>
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
