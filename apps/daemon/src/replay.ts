import { adapters } from '@codenix/adapters'
import type { Store } from '@codenix/storage'
import trace from './replay-cart.json' with { type: 'json' }

/** Plays a bundled sample through the real parser and storage. Touches no agent, provider or repository. */
export class Replays {
  private readonly timers = new Set<NodeJS.Timeout>()
  constructor(private readonly store: Store, private readonly changed: (taskId: string) => void) {}

  start(intervalMs: number): string {
    const { taskId, sessionId } = this.store.tx(() => {
      // A URL-like root can never match an agent's working directory.
      const workspace = this.store.upsertWorkspace({ root: 'replay://cart', name: 'cart (sample)', repoId: 'replay' })
      const task = this.store.createTask({
        workspaceId: workspace.id, objective: trace.objective, criteria: trace.criteria,
        baseSha: '0'.repeat(40), branch: null, scope: [], mode: 'assisted', replay: true,
      })
      return { taskId: task.id, sessionId: this.store.createSession(task.id, 'replay', 'sample-session') }
    })
    const play = (index: number) => {
      const step = trace.steps[index]
      if (!step || !this.store.task(taskId)) return
      const parsed = adapters.claude.parse({ session_id: 'sample-session', cwd: '/sample', ...step })
      if (parsed.ok) {
        this.store.appendEvent(sessionId, { sourceKey: `replay:${index}`, weakKey: false, observation: parsed.observation })
        this.changed(taskId)
      }
      if (intervalMs === 0) return play(index + 1)
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        play(index + 1)
      }, intervalMs)
      this.timers.add(timer)
    }
    play(0)
    return taskId
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer)
  }
}
