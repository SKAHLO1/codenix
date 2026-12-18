import type { HostAgent, Observation } from '@codenix/contracts'

export type ParseContext = { home?: string }

export type Parsed =
  | {
      ok: true
      hostSessionId: string
      cwd: string
      /** Stable across transport retries; absent when the host supplies no identifier. */
      sourceKey?: string
      observation: Observation
    }
  | { ok: false; diagnostic: string }

export type Capabilities = {
  observe: string[]
  failureDetail: 'exit-code' | 'unverified'
  startupContext: boolean
  stopContinuation: boolean
  /** Whether this adapter was checked against a real CLI or only written from documentation. */
  evidence: 'live-capture' | 'documentation'
  setupNote: string
}

export interface Adapter {
  agent: HostAgent
  label: string
  /** Project-relative hook configuration file. */
  configPath: string
  events: readonly string[]
  capabilities(): Capabilities
  parse(raw: unknown, context?: ParseContext): Parsed
  handler(node: string, bridge: string, args: string[]): Record<string, unknown>
  /**
   * Host-shaped SessionStart output carrying a handoff brief, printed by the bridge on stdout.
   * Absent when the host's startup-context contract has not been verified against a real CLI.
   */
  startupResponse?(brief: string): Record<string, unknown> | undefined
}
