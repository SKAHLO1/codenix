import { isObject, type Json } from './shared'
import type { Adapter } from './types'

/** Every entry we add runs this file, which is how we recognize our own entries later. */
export const BRIDGE_FILE = 'codenix-hook.mjs'

export class ConfigError extends Error {}

const owned = (handler: unknown) =>
  isObject(handler) && JSON.stringify([handler.command, handler.args]).includes(BRIDGE_FILE)

function parseConfig(text: string | null): Json {
  if (text === null || text.trim() === '') return {}
  let value: unknown
  try {
    value = JSON.parse(text.replace(/^﻿/, ''))
  } catch {
    throw new ConfigError('The existing hook configuration is not valid JSON. Fix it first; nothing was changed.')
  }
  if (!isObject(value) || (value.hooks !== undefined && !isObject(value.hooks))) {
    throw new ConfigError('The existing hook configuration has an unexpected shape. Nothing was changed.')
  }
  return value
}

const render = (config: Json) => JSON.stringify(config, null, 2) + '\n'

function strip(config: Json): Json {
  if (!isObject(config.hooks)) return config
  const hooks: Json = {}
  for (const [event, groups] of Object.entries(config.hooks)) {
    const kept = !Array.isArray(groups)
      ? groups
      : groups.flatMap((group) => {
          if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(owned)) return [group]
          const others = group.hooks.filter((h) => !owned(h))
          return others.length ? [{ ...group, hooks: others }] : []
        })
    const emptiedByUs = Array.isArray(kept) && kept.length === 0 && (groups as unknown[]).length > 0
    if (!emptiedByUs) hooks[event] = kept
  }
  if (Object.keys(hooks).length) return { ...config, hooks }
  const { hooks: _removed, ...rest } = config
  return rest
}

export function isInstalled(text: string | null): boolean {
  const config = parseConfig(text)
  return Object.values(isObject(config.hooks) ? config.hooks : {}).some(
    (groups) => Array.isArray(groups) && groups.some((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(owned)),
  )
}

/** Idempotent: existing Codenix entries are replaced, everything else is preserved. */
export function installConfig(adapter: Adapter, text: string | null, node: string, bridge: string, args: string[] = []): string {
  const config = strip(parseConfig(text))
  const hooks: Json = { ...(isObject(config.hooks) ? config.hooks : {}) }
  for (const event of adapter.events) {
    const existing = hooks[event] ?? []
    if (!Array.isArray(existing)) throw new ConfigError(`hooks.${event} is not a list. Nothing was changed.`)
    hooks[event] = [...existing, { hooks: [adapter.handler(node, bridge, args)] }]
  }
  return render({ ...config, hooks })
}

/** Returns null when nothing but our entries was in the file. */
export function removeConfig(text: string): string | null {
  const config = strip(parseConfig(text))
  return Object.keys(config).length ? render(config) : null
}

export function diffLines(before: string, after: string): string {
  const split = (s: string) => (s === '' ? [] : s.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n'))
  const a = split(before)
  const b = split(after)
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const out: string[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push('  ' + a[i++])
      j++
    } else if (i < a.length && (j >= b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) out.push('- ' + a[i++])
    else out.push('+ ' + b[j++])
  }
  return out.join('\n')
}
