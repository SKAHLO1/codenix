import type { ServerResponse } from 'node:http'
import type { Store } from '@codenix/storage'

const HEARTBEAT = 15_000
const PAGE = 200

/**
 * One-way event streams. Each connection reads from storage after its own cursor, so live
 * delivery and reconnect replay are the same code path and neither can skip or repeat a row.
 */
export class Streams {
  private readonly open = new Set<{ taskId: string; wake: () => void; res: ServerResponse }>()
  constructor(private readonly store: Store) {}

  notify(taskId: string) {
    for (const c of this.open) if (c.taskId === taskId) c.wake()
  }

  connect(taskId: string, after: number, res: ServerResponse) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })
    let cursor = after
    let blocked = false
    const send = (event: string, data: unknown, id?: number) => {
      blocked = !res.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    const pump = () => {
      const task = this.store.task(taskId)
      if (!task) {
        send('deleted', {})
        return res.end()
      }
      if (this.store.cursorExpired(task, cursor)) {
        cursor = task.lastSeq
        return send('reset', { lastSeq: task.lastSeq }, task.lastSeq)
      }
      while (!blocked) {
        const page = this.store.eventsAfter(taskId, cursor, PAGE)
        for (const event of page) send('activity', event, (cursor = event.seq))
        if (page.length < PAGE) break
      }
    }
    const wake = () => {
      if (blocked || res.writableEnded) return
      pump()
      if (!res.writableEnded) send('changed', {})
    }
    const entry = { taskId, wake, res }
    const beat = setInterval(() => send('ping', {}), HEARTBEAT)
    this.open.add(entry)
    res.on('drain', () => {
      blocked = false
      wake()
    })
    res.on('close', () => {
      clearInterval(beat)
      this.open.delete(entry)
    })
    send('ready', {})
    pump()
  }

  closeAll() {
    for (const c of this.open) c.res.end()
  }
}
