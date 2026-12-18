import { useEffect, useState } from 'react'
import type { Session, Task } from '@codenix/contracts'
import { AGENT_NAMES, clock } from './activity'
import { api } from './api'

type Agent = { agent: 'claude' | 'codex'; label: string; evidence: string; setupNote: string; failureDetail: string }

export function Agents({ sessions }: { sessions: Session[] }) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    api<{ agents: Agent[] }>('GET', '/v1/agents').then((r) => setAgents(r.agents), (e: Error) => setError(e.message))
  }, [])
  return (
    <div className="stack section">
      {error && <p className="error" role="alert">{error}</p>}
      {agents.map((a) => {
        const mine = sessions.filter((s) => s.agent === a.agent)
        const tested = a.evidence === 'live-capture'
        return (
          <section key={a.agent} className="box pad stack tight">
            <div className="between">
              <h2>{a.label}</h2>
              <span className={`pill ${tested ? 'green' : 'amber'}`}>{tested ? 'Tested with the real CLI' : 'Not yet tested with the real CLI'}</span>
            </div>
            <p>{mine.length ? `${mine.length} ${mine.length === 1 ? 'session' : 'sessions'} on this task. Last seen ${clock(mine.at(-1)!.lastSeen)}.` : 'No session on this task.'}</p>
            {a.failureDetail === 'unverified' && <p className="muted">Commands without a clear exit code are shown as unknown, not as passed or failed.</p>}
            <p className="muted">{a.setupNote}</p>
            <p>Connect with <code>codenix connect {a.agent} --apply</code></p>
          </section>
        )
      })}
      {sessions.some((s) => s.agent === 'replay') && <p className="muted">You are viewing the {AGENT_NAMES.replay.toLowerCase()}, which uses no agent.</p>}
    </div>
  )
}

type SettingsProps = { task: Task | null; onDelete: () => void; onSignOut: () => void; onSample: () => void }

export function Settings({ task, onDelete, onSignOut, onSample }: SettingsProps) {
  const [confirming, setConfirming] = useState(false)
  useEffect(() => setConfirming(false), [task?.id])
  return (
    <div className="stack section">
      <section className="box pad stack tight">
        <h2>Privacy</h2>
        <p>Codenix keeps commands, short output excerpts and file names on this computer for 7 days. It masks anything that looks like a secret before saving. It does not save file contents or your conversation.</p>
        <p>Nothing leaves this computer unless you ask for a suggestion: then the approved incident summary (objective, criteria, the failed operation and its error, file paths) is sent to the configured provider — Fireworks Nexus when a key is set, otherwise a local labeled fixture. Test vectors are generated the same way. Everything else, including verification, stays local.</p>
      </section>
      <section className="box pad stack tight">
        <h2>Sample</h2>
        <p>Play a made-up session to see how activity looks.</p>
        <div><button onClick={onSample}>Play the sample</button></div>
      </section>
      {task && (
        <section className="box pad stack tight">
          <h2>Delete this task</h2>
          <p>Removes “{task.objective}” and all its recorded activity. Your code is not touched.</p>
          <div className="row">
            {confirming ? (
              <>
                <button className="primary" onClick={onDelete}>Delete permanently</button>
                <button onClick={() => setConfirming(false)}>Keep it</button>
              </>
            ) : (
              <button onClick={() => setConfirming(true)}>Delete task</button>
            )}
          </div>
        </section>
      )}
      <div><button onClick={onSignOut}>Sign out of this browser</button></div>
    </div>
  )
}
