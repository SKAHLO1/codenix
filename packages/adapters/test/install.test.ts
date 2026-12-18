import { describe, expect, it } from 'vitest'
import { adapters, ConfigError, diffLines, installConfig, isInstalled, removeConfig } from '../src'

const bridge = 'C:\\My Tools\\dist\\codenix-hook.mjs'
const node = 'C:\\Program Files\\nodejs\\node.exe'
const theirs = {
  permissions: { allow: ['Bash(ls)'] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './mine.sh' }] }],
    Notification: [{ hooks: [{ type: 'command', command: 'beep' }] }],
  },
}

describe.each(Object.values(adapters))('$label hook configuration', (adapter) => {
  const original = JSON.stringify(theirs, null, 2) + '\n'
  const installed = installConfig(adapter, original, node, bridge)

  it('adds every event and keeps existing settings', () => {
    const config = JSON.parse(installed)
    expect(config.permissions).toEqual(theirs.permissions)
    expect(config.hooks.Notification).toEqual(theirs.hooks.Notification)
    expect(config.hooks.PreToolUse[0]).toEqual(theirs.hooks.PreToolUse[0])
    for (const event of adapter.events) expect(JSON.stringify(config.hooks[event])).toContain('codenix-hook.mjs')
  })
  it('is idempotent', () => expect(installConfig(adapter, installed, node, bridge)).toBe(installed))
  it('restores the original on removal', () => {
    expect(isInstalled(installed)).toBe(true)
    expect(removeConfig(installed)).toBe(original)
  })
  it('keeps a hook the developer added to our group', () => {
    const config = JSON.parse(installed)
    config.hooks.Stop[0].hooks.push({ type: 'command', command: 'later.sh' })
    const removed = removeConfig(JSON.stringify(config))!
    expect(removed).toContain('later.sh')
    expect(removed).not.toContain('codenix-hook')
  })
  it('leaves nothing behind in a file it created', () =>
    expect(removeConfig(installConfig(adapter, null, node, bridge))).toBeNull())
  it('refuses to touch invalid files', () => {
    for (const bad of ['{ nope', '[]', '{"hooks":[]}', '{"hooks":{"Stop":{}}}']) {
      expect(() => installConfig(adapter, bad, node, bridge)).toThrow(ConfigError)
    }
  })
})

it('shows additions and removals', () => expect(diffLines('a\nb\n', 'a\nc\n')).toBe('  a\n- b\n+ c'))
