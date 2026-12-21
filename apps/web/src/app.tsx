import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { Session, Task, TaskDetail } from '@codenix/contracts'
import { AGENT_NAMES, Feed } from './activity'
import { api, checkSession, RequestError, signIn, useTask, type Connection } from './api'
import { Icon, type IconName } from './icons'
import { Checkpoints, Handoff, Incidents } from './insight'
import { Agents, Settings } from './pages'
import { Proof } from './proof'

const PAGES: { name: string; icon: IconName; group?: string; planned?: string }[] = [
  { name: 'Overview', icon: 'grid', group: 'Workspace' },
  { name: 'Activity', icon: 'activity' },
  { name: 'Incidents', icon: 'alert' },
  { name: 'Checkpoints', icon: 'layers', group: 'Session tools' },
  { name: 'Verification', icon: 'shield' },
  { name: 'Handoff', icon: 'swap' },
  { name: 'Agents', icon: 'agent', group: 'Manage' },
  { name: 'Settings', icon: 'settings' },
]
const pageFromHash = () => PAGES.find((p) => p.name.toLowerCase() === location.hash.slice(1)) ?? PAGES[0]!
const IDLE_MS = 60_000

export function App() {
  const [auth, setAuth] = useState<'checking' | 'in' | 'out' | 'offline'>('checking')
  const [restarted, setRestarted] = useState(false)
  const check = useCallback(() => {
    void checkSession().then((state) => {
      if (state === 'in') setAuth('in')
      else setAuth(state === 'offline' ? 'offline' : 'out')
    })
  }, [])
  const signedOut = useCallback(() => {
    setRestarted(true)
    setAuth('out')
  }, [])
  useEffect(check, [check])
  // A daemon restart or a long sleep can invalidate the session while this tab stays open.
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === 'hidden') return
      void checkSession().then((state) => {
        if (state === 'in') setAuth('in')
        else if (state === 'out') signedOut()
      })
    }
    addEventListener('focus', recheck)
    addEventListener('online', recheck)
    document.addEventListener('visibilitychange', recheck)
    return () => {
      removeEventListener('focus', recheck)
      removeEventListener('online', recheck)
      document.removeEventListener('visibilitychange', recheck)
    }
  }, [signedOut])
  if (auth === 'checking') return null
  if (auth === 'offline') {
    return (
      <div className="gate">
        <div className="box empty">
          <h2>Codenix is not running</h2>
          <p>Start it with <code>codenix daemon</code>, then try again.</p>
          <button onClick={check}>Try again</button>
        </div>
      </div>
    )
  }
  return auth === 'in' ? <Dashboard onSignedOut={signedOut} /> : <SignIn restarted={restarted} onDone={() => { setRestarted(false); setAuth('in') }} />
}

function SignIn({ restarted, onDone }: { restarted: boolean; onDone: () => void }) {
  const [error, setError] = useState('')
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    signIn(String(new FormData(e.currentTarget).get('code'))).then(onDone, (err: Error) => setError(err.message))
  }
  return (
    <div className="gate">
      <form className="box" onSubmit={submit}>
        <h1>Sign in to Codenix</h1>
        {restarted && <p className="muted" role="status">The daemon restarted or the session expired. Run <code>codenix open</code> for a new code.</p>}
        <label htmlFor="code">Run <code>codenix open</code> in a terminal and enter the code it prints.</label>
        <input id="code" name="code" required autoFocus autoComplete="off" spellCheck={false} maxLength={12} aria-describedby="code-error" />
        <p id="code-error" className="error" role="alert">{error}</p>
        <button className="primary">Sign in</button>
      </form>
    </div>
  )
}

function Dashboard({ onSignedOut }: { onSignedOut: () => void }) {
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [page, setPage] = useState(pageFromHash)
  const [menu, setMenu] = useState(false)
  const [error, setError] = useState('')
  const [now, setNow] = useState(Date.now)

  const choose = (id: string | null) => {
    setTaskId(id)
    setSessionId(null)
  }
  const refresh = useCallback(
    async (select?: string) => {
      try {
        const { tasks } = await api<{ tasks: Task[] }>('GET', '/v1/tasks')
        setTasks(tasks)
        setTaskId((current) => {
          const next = select ?? current
          if (next && tasks.some((t) => t.id === next)) return next
          return (tasks.find((t) => t.status === 'active' && !t.replay) ?? tasks[0])?.id ?? null
        })
        setSessionId(null)
      } catch (e) {
        if (e instanceof RequestError && e.status === 401) onSignedOut()
        else setError((e as Error).message)
      }
    },
    [onSignedOut],
  )
  useEffect(() => {
    void refresh()
    const onHash = () => {
      setPage(pageFromHash())
      setMenu(false)
    }
    const tick = setInterval(() => setNow(Date.now()), 1000)
    addEventListener('hashchange', onHash)
    return () => {
      clearInterval(tick)
      removeEventListener('hashchange', onHash)
    }
  }, [refresh])
  // With nothing to stream yet, look for the first task.
  useEffect(() => {
    if (tasks?.length !== 0) return
    const poll = setInterval(() => void refresh(), 3000)
    return () => clearInterval(poll)
  }, [tasks, refresh])

  const { detail, events, hasMore, connection, loadEarlier } = useTask(taskId, sessionId, () => void refresh(), onSignedOut)
  const act = (work: Promise<unknown>) => work.then(() => setError(''), (e: Error) => setError(e.message))
  const playSample = () =>
    act(api<{ taskId: string }>('POST', '/v1/replays', {}).then(({ taskId }) => refresh(taskId)))
  const removeTask = () => act(api('DELETE', `/v1/tasks/${taskId}`).then(() => refresh()))

  const sessions = (detail?.sessions ?? []).filter((s) => !sessionId || s.id === sessionId)
  const status = overallStatus(connection, sessions, now, !!detail?.task.replay)
  const badge = <span className={`pill ${status.tone}`}>{status.label}</span>
  const feed = { events, badge, hasMore, onMore: () => void act(loadEarlier()) }

  return (
    <>
      <aside className={menu ? 'open' : ''}>
        <div className="brand row"><img src="/icon.svg" width="33" height="35" alt="" />Codenix</div>
        <nav aria-label="Main">
          {PAGES.map((p) => (
            <div key={p.name}>
              {p.group && <div className="group">{p.group}</div>}
              <button className="nav" aria-current={p === page ? 'page' : undefined} onClick={() => (location.hash = p.name.toLowerCase())}>
                <Icon name={p.icon} />{p.name}
              </button>
            </div>
          ))}
        </nav>
        <p className="local small muted">Runs on this computer. See Settings for what is shared.</p>
      </aside>
      <main>
        <header className="between">
          <div className="row">
            <button className="menu" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon name="menu" /></button>
            <Icon name="folder" />
            <b className="workspace">{detail?.workspace.name ?? 'No task'}</b>
            {tasks && tasks.length > 1 && (
              <select aria-label="Task" value={taskId ?? ''} onChange={(e) => choose(e.target.value)}>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>{t.replay ? 'Sample: ' : t.status === 'closed' ? 'Closed: ' : ''}{t.objective}</option>
                ))}
              </select>
            )}
          </div>
          {detail && <span className={`pill ${connection === 'live' ? 'green' : connection === 'connecting' ? '' : 'red'}`}>{{ live: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected' }[connection]}</span>}
        </header>
        <div className="sr" role="status">{connection === 'disconnected' ? 'Disconnected from Codenix' : ''}</div>
        {detail && connection === 'disconnected' && <div className="banner bad">Disconnected from the Codenix daemon. What you see may be out of date. Reconnecting…</div>}
        {detail?.task.replay && <div className="banner">Sample replay. These events are made up and did not come from a real agent.</div>}
        {error && <div className="banner bad" role="alert">{error}</div>}
        {detail?.pending.map((p) => (
          <div key={p.id} className="banner between">
            <span>A {AGENT_NAMES[p.agent]} session in this repository is not attached to a task. {p.skipped} events were not recorded.</span>
            {detail.task.status === 'active' && !detail.task.replay && (
              <button onClick={() => void act(api('POST', '/v1/sessions/bind', { pendingId: p.id, taskId }))}>Attach to this task</button>
            )}
          </div>
        ))}
        <article>
          <div className="title between">
            <div>
              <h1>{page.name === 'Overview' ? 'Session overview' : page.name}</h1>
              {detail && <p className="muted">{detail.task.objective}</p>}
            </div>
            {detail && detail.sessions.length > 1 && (page.name === 'Overview' || page.name === 'Activity') && (
              <select aria-label="Agent session" value={sessionId ?? ''} onChange={(e) => setSessionId(e.target.value || null)}>
                <option value="">All sessions</option>
                {detail.sessions.map((s, i) => (
                  <option key={s.id} value={s.id}>{AGENT_NAMES[s.agent]}, session {i + 1}</option>
                ))}
              </select>
            )}
          </div>
          {page.planned ? (
            <section className="box empty section"><h2>Not built yet</h2><p>{page.planned}</p></section>
          ) : page.name === 'Agents' ? (
            <Agents sessions={detail?.sessions ?? []} />
          ) : page.name === 'Settings' ? (
            <Settings task={detail?.task ?? null} onDelete={removeTask} onSignOut={() => void act(api('POST', '/v1/sign-out').then(onSignedOut))} onSample={playSample} />
          ) : !tasks ? null : !taskId ? (
            <Welcome onSample={playSample} />
          ) : !detail ? null : page.name === 'Activity' ? (
            <Feed key={taskId} {...feed} />
          ) : page.name === 'Incidents' ? (
            <Incidents key={taskId} detail={detail} />
          ) : page.name === 'Checkpoints' ? (
            <Checkpoints key={taskId} detail={detail} />
          ) : page.name === 'Handoff' ? (
            <Handoff key={taskId} detail={detail} />
          ) : page.name === 'Verification' ? (
            <Proof key={taskId} detail={detail} />
          ) : (
            <Overview detail={detail} sessions={sessions} status={status} now={now}>
              <Feed key={taskId} {...feed} limit={7} footer={<a href="#activity">View all activity</a>} />
            </Overview>
          )}
        </article>
      </main>
    </>
  )
}

type Status = { label: string; tone: string }

function overallStatus(connection: Connection, sessions: Session[], now: number, replay: boolean): Status {
  if (connection === 'disconnected') return { label: 'Disconnected', tone: 'red' }
  if (connection === 'connecting') return { label: 'Connecting', tone: '' }
  if (replay) return { label: 'Sample replay', tone: 'blue' }
  if (!sessions.length) return { label: 'Waiting for an agent', tone: '' }
  const last = Math.max(...sessions.map((s) => Date.parse(s.lastSeen)))
  return now - last > IDLE_MS ? { label: 'No recent activity', tone: 'amber' } : { label: 'Live', tone: 'green' }
}

function duration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

type OverviewProps = { detail: TaskDetail; sessions: Session[]; status: Status; now: number; children: React.ReactNode }

function Overview({ detail: { task }, sessions, status, now, children }: OverviewProps) {
  const sum = (key: 'toolCalls' | 'failed' | 'gaps') => sessions.reduce((n, s) => n + s.stats[key], 0)
  const latest = sessions.toSorted((a, b) => b.lastSeen.localeCompare(a.lastSeen))
  const tests = latest.find((s) => s.stats.lastTests)?.stats.lastTests
  const first = Math.min(...sessions.map((s) => Date.parse(s.firstSeen)))
  const last = Math.max(...sessions.map((s) => Date.parse(s.lastSeen)))
  const elapsed = sessions.length ? (status.tone === 'green' ? now : last) - first : 0
  return (
    <>
      <div className="cards">
        <Metric icon="clock" label="Observed time" value={duration(elapsed)} />
        <Metric icon="activity" tone="green" label="Tool calls" value={sum('toolCalls')} />
        <Metric icon="shield" tone="violet" label="Last test run" value={tests ? `${tests.passed} of ${tests.total}` : 'None'} note={tests ? (tests.failed ? `${tests.failed} failing` : 'All passing') : 'No test output seen'} />
        <Metric icon="alert" tone="amber" label="Failed actions" value={sum('failed')} note={sum('gaps') ? 'Some activity is missing' : undefined} />
      </div>
      <div className="grid">
        {children}
        <div className="stack">
          <section className="box">
            <div className="hero">
              <span className={`pill ${status.tone}`}>{status.label}</span>
              <h2>AI Supervisor</h2>
            </div>
            <dl className="pairs">
              <div><dt>Agent</dt><dd>{latest[0] ? AGENT_NAMES[latest[0].agent] : 'None connected'}</dd></div>
              <div><dt>Recovery mode</dt><dd>{task.mode === 'automatic' ? 'Automatic (reviewed scope)' : 'Assisted'}</dd></div>
              <div><dt>Baseline</dt><dd>{task.replay ? 'Sample' : <span className="mono">{task.baseSha.slice(0, 8)}</span>}{task.branch && ` on ${task.branch}`}</dd></div>
            </dl>
          </section>
          <section className="box pad stack tight">
            <h2>Success criteria</h2>
            <ol className="criteria">{task.criteria.map((c) => <li key={c.id}>{c.text}</li>)}</ol>
            <p className="small muted">See the Verification page for criterion-by-criterion results.</p>
          </section>
        </div>
      </div>
    </>
  )
}

function Metric({ icon, label, value, note, tone = '' }: { icon: IconName; label: string; value: React.ReactNode; note?: string; tone?: string }) {
  return (
    <div className="box metric">
      <div className="row"><span className={`chip ${tone}`}><Icon name={icon} /></span>{label}</div>
      <div className="value">{value}</div>
      {note && <div className="small muted">{note}</div>}
    </div>
  )
}

function Welcome({ onSample }: { onSample: () => void }) {
  return (
    <section className="box empty section">
      <h2>Start your first task</h2>
      <p>In the repository where your agent works, connect the agent and describe the goal:</p>
      <pre>{'codenix connect claude --apply\ncodenix start --objective "What to fix" --criterion "How you will know"'}</pre>
      <p className="muted">No agent handy? The sample shows a made-up session.</p>
      <button onClick={onSample}><Icon name="play" />Play the sample</button>
    </section>
  )
}
