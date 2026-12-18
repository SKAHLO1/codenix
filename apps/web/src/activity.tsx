import { useMemo, useState } from 'react'
import type { EventV1 } from '@codenix/contracts'
import { Icon, type IconName } from './icons'

export const AGENT_NAMES: Record<EventV1['agent'], string> = { claude: 'Claude Code', codex: 'Codex CLI', replay: 'Sample replay' }
export const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour12: false })

type Look = { title: string; icon: IconName; tone: string }

/** `abandoned`: the turn ended without a result, for example because permission was refused. */
export function describe(e: EventV1, abandoned = false): Look {
  if (e.kind === 'start') return { title: 'Session started', icon: 'play', tone: '' }
  if (e.kind === 'stop') return { title: 'Agent finished its turn', icon: 'pause', tone: '' }
  if (e.kind === 'gap') return { title: 'Activity missing', icon: 'alert', tone: 'amber' }
  if (e.kind === 'file.change') return { title: 'Changed a file', icon: 'file', tone: 'violet' }
  const shell = e.operation !== undefined && e.operation !== e.tool
  const icon: IconName = shell ? 'terminal' : 'file'
  if (abandoned) return { title: shell ? 'Command gave no result' : `${e.tool} gave no result`, icon, tone: 'amber' }
  if (e.kind === 'tool.start') return { title: shell ? 'Running a command' : `Using ${e.tool}`, icon, tone: '' }
  if (e.outcome === 'cancelled') return { title: shell ? 'Command cancelled' : `${e.tool} cancelled`, icon, tone: 'amber' }
  if (e.outcome === 'unknown') return { title: shell ? 'Command result unknown' : `${e.tool} result unknown`, icon, tone: 'amber' }
  if (e.outcome === 'failed') return { title: e.tests ? 'Tests failed' : shell ? 'Command failed' : `${e.tool} failed`, icon: 'alert', tone: 'red' }
  if (e.tests) return { title: 'Tests passed', icon: 'shield', tone: 'green' }
  return { title: shell ? 'Ran a command' : e.tool === 'Read' ? 'Read a file' : `Used ${e.tool}`, icon, tone: '' }
}

const summary = (e: EventV1) =>
  e.note ?? (e.operation && e.operation !== e.tool ? e.operation : e.paths.join(', ') || AGENT_NAMES[e.agent])

const FILTERS = {
  all: { label: 'All activity', test: () => true },
  errors: { label: 'Errors', test: (e: EventV1) => e.outcome === 'failed' || e.kind === 'gap' },
  tests: { label: 'Tests', test: (e: EventV1) => e.tests !== undefined },
  files: { label: 'File changes', test: (e: EventV1) => e.kind === 'file.change' },
}
type Filter = keyof typeof FILTERS

type FeedProps = {
  events: EventV1[]
  badge: React.ReactNode
  hasMore: boolean
  onMore: () => void
  limit?: number
  footer?: React.ReactNode
}

export function Feed({ events, badge, hasMore, onMore, limit, footer }: FeedProps) {
  const [filter, setFilter] = useState<Filter>('all')
  const [open, setOpen] = useState<string | null>(null)
  const rows = useMemo(() => {
    const finished = new Set(events.filter((e) => e.sourceKey.endsWith(':end')).map((e) => e.sessionId + e.sourceKey.slice(0, -4)))
    // A started call is only worth a row while its result is still outstanding.
    const visible = events.filter((e) => !(e.kind === 'tool.start' && finished.has(e.sessionId + e.sourceKey.slice(0, -6))))
    return visible.filter(FILTERS[filter].test).reverse().slice(0, limit)
  }, [events, filter, limit])
  const lastStop = useMemo(() => new Map(events.filter((e) => e.kind === 'stop').map((e) => [e.sessionId, e.seq])), [events])

  return (
    <section className="box" aria-label="Activity">
      <div className="head between">
        <div className="row">
          <h2>Activity</h2>
          {badge}
        </div>
        <select aria-label="Filter activity" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          {Object.entries(FILTERS).map(([key, f]) => (
            <option key={key} value={key}>{f.label}</option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? (
        <p className="empty muted">{events.length ? 'Nothing matches this filter.' : 'Nothing recorded yet. Activity appears here as the agent works.'}</p>
      ) : (
        <ul className="feed">
          {rows.map((e) => (
            <Row key={e.id} event={e} abandoned={e.kind === 'tool.start' && e.seq < (lastStop.get(e.sessionId) ?? 0)} open={open === e.id} onToggle={() => setOpen(open === e.id ? null : e.id)} />
          ))}
        </ul>
      )}
      {hasMore && !limit && (
        <div className="foot">
          <button className="link" onClick={onMore}>Load earlier activity</button>
        </div>
      )}
      {footer && <div className="foot">{footer}</div>}
    </section>
  )
}

function Row({ event: e, abandoned, open, onToggle }: { event: EventV1; abandoned: boolean; open: boolean; onToggle: () => void }) {
  const look = describe(e, abandoned)
  const output = e.errorExcerpt ?? e.outputExcerpt
  const facts: [string, string | undefined][] = [
    ['Agent', AGENT_NAMES[e.agent]],
    ['Command', e.operation !== e.tool ? e.operation : undefined],
    ['Files', e.paths.join(', ') || undefined],
    ['Exit code', e.exitCode?.toString()],
    ['Tests', e.tests && `${e.tests.passed} passed, ${e.tests.failed} failed`],
    ['Note', e.note ?? (abandoned ? 'The turn ended without a result. The command may have been denied or interrupted.' : undefined)],
    ['Event', `#${e.seq}${e.weakKey && e.kind !== 'gap' ? ', no identifier from the agent' : ''}`],
  ]
  return (
    <li>
      <button className="event" aria-expanded={open} onClick={onToggle}>
        <span className={`chip ${look.tone}`}><Icon name={look.icon} /></span>
        <span className="body">
          <b>{look.title}</b>
          <span className="sub">{summary(e)}</span>
        </span>
        <time dateTime={e.receivedAt}>{clock(e.receivedAt)}</time>
      </button>
      {open && (
        <div className="detail">
          <dl className="facts">
            {facts.filter(([, value]) => value).map(([label, value]) => (
              <div key={label} style={{ display: 'contents' }}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {output && <pre tabIndex={0} aria-label="Output">{output}</pre>}
          {e.truncated && <p className="small muted">The middle of this output was left out. Codenix keeps 4 KB per event.</p>}
        </div>
      )}
    </li>
  )
}
