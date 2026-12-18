import type { HostAgent } from '@codenix/contracts'
import { claude } from './claude'
import { codex } from './codex'
import type { Adapter } from './types'

export * from './types'
export * from './install'
export const adapters: Record<HostAgent, Adapter> = { claude, codex }
