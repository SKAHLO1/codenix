import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiError, EventV1, TaskDetail } from '@codenix/contracts'

let csrf: string | null = null

export class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(csrf && method !== 'GET' ? { 'x-codenix-csrf': csrf } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new RequestError(0, 'Codenix is not responding. Check that "codenix daemon" is still running.')
  }
  if (res.status === 204) return undefined as T
  const data = await res.json()
  if (!res.ok) throw new RequestError(res.status, (data as ApiError).error.message)
  return data as T
}

export async function restoreSession() {
  csrf = (await api<{ csrf: string }>('GET', '/v1/me')).csrf
}
export async function signIn(code: string) {
  csrf = (await api<{ csrf: string }>('POST', '/v1/session', { code })).csrf
}
/** Checks the browser session against the daemon. A new daemon boot rejects every former cookie. */
export async function checkSession(): Promise<'in' | 'out' | 'offline'> {
  try {
    await restoreSession()
    return 'in'
  } catch (error) {
    return error instanceof RequestError && error.status === 0 ? 'offline' : 'out'
  }
}

export type Connection = 'connecting' | 'live' | 'disconnected'
const PAGE = 100
const KEEP = 500
/** The daemon sends a heartbeat every 15 seconds, so two missed ones mean the link is dead. */
const SILENCE = 35_000

/**
 * Task state plus its activity. History loads first, then the stream continues from the
 * last sequence number. Rows are keyed by sequence, so a replayed row is never shown twice.
 */
export function useTask(taskId: string | null, sessionId: string | null, onGone: () => void, onSignedOut: () => void) {
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [events, setEvents] = useState<EventV1[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [connection, setConnection] = useState<Connection>('connecting')
  const gone = useRef(onGone)
  const signedOut = useRef(onSignedOut)
  useEffect(() => {
    gone.current = onGone
    signedOut.current = onSignedOut
  })

  useEffect(() => {
    setDetail(null)
    setEvents([])
    setHasMore(false)
    setConnection('connecting')
    if (!taskId) return
    let stopped = false
    let source: EventSource | undefined
    let retry: number | undefined
    let refresh: number | undefined
    let lastSeq = 0
    let heard = Date.now()

    const failed = (error: unknown) => {
      if (stopped) return
      // A rejected session (for example after the daemon restarted) must reach the sign-in screen.
      if (error instanceof RequestError && error.status === 401) return signedOut.current()
      if (error instanceof RequestError && error.status === 404) return gone.current()
      setConnection('disconnected')
      clearTimeout(retry)
      retry = window.setTimeout(load, 2000)
    }
    const loadDetail = async () => {
      const next = await api<TaskDetail>('GET', `/v1/tasks/${taskId}`)
      if (!stopped) setDetail(next)
    }
    const open = () => {
      source?.close()
      heard = Date.now()
      source = new EventSource(`/v1/tasks/${taskId}/events?after=${lastSeq}`)
      const on = (type: string, fn: (e: MessageEvent<string>) => void) =>
        source!.addEventListener(type, (e) => {
          heard = Date.now()
          if (!stopped) fn(e as MessageEvent<string>)
        })
      on('ready', () => {
        setConnection('live')
        // Re-check on every connect/reconnect: an open tab must not stay "Connected" on a stale session.
        void restoreSession().catch((error: unknown) => {
          if (stopped) return
          if (error instanceof RequestError && error.status === 401) signedOut.current()
          else setConnection('disconnected')
        })
      })
      on('ping', () => {})
      on('activity', (e) => {
        const event = JSON.parse(e.data) as EventV1
        lastSeq = Math.max(lastSeq, event.seq)
        if (sessionId && event.sessionId !== sessionId) return
        setEvents((old) => {
          if (old.some((x) => x.seq === event.seq)) return old
          const next = [...old, event].sort((a, b) => a.seq - b.seq)
          if (next.length <= KEEP) return next
          setHasMore(true)
          return next.slice(-KEEP)
        })
      })
      on('changed', () => {
        clearTimeout(refresh)
        refresh = window.setTimeout(() => void loadDetail().catch(failed), 150)
      })
      on('reset', () => void load())
      on('deleted', () => gone.current())
      source.onerror = () => {
        if (stopped) return
        setConnection('disconnected')
        // A refused stream is closed for good. A dropped one reconnects by itself.
        if (source?.readyState === EventSource.CLOSED) failed(undefined)
      }
    }
    const load = async () => {
      try {
        const query = `limit=${PAGE}${sessionId ? `&session=${sessionId}` : ''}`
        const [page] = await Promise.all([
          api<{ events: EventV1[]; lastSeq: number }>('GET', `/v1/tasks/${taskId}/history?${query}`),
          loadDetail(),
        ])
        if (stopped) return
        setEvents(page.events)
        setHasMore(page.events.length === PAGE)
        lastSeq = page.lastSeq
        open()
      } catch (error) {
        failed(error)
      }
    }
    void load()
    const watchdog = window.setInterval(() => {
      if (source && Date.now() - heard > SILENCE) {
        setConnection('disconnected')
        open()
      }
    }, 5000)
    return () => {
      stopped = true
      source?.close()
      clearTimeout(retry)
      clearTimeout(refresh)
      clearInterval(watchdog)
    }
  }, [taskId, sessionId])

  const loadEarlier = useCallback(async () => {
    const first = events[0]
    if (!first) return
    const query = `limit=${PAGE}&before=${first.seq}${sessionId ? `&session=${sessionId}` : ''}`
    const page = await api<{ events: EventV1[] }>('GET', `/v1/tasks/${first.taskId}/history?${query}`)
    setEvents((old) => (old[0]?.seq === first.seq ? [...page.events, ...old] : old))
    setHasMore(page.events.length === PAGE)
  }, [events, sessionId])

  return { detail, events, hasMore, connection, loadEarlier }
}
