import { describe, expect, it } from 'vitest'
import * as fixed from '../revisions/fixed'
import * as partial from '../revisions/partial'
import * as buggy from '../src/cart'

// Pins what each revision demonstrates, so later verification tests rest on a known fixture.
describe.each([
  { name: 'buggy', mod: buggy, totalCents: 1200, badge: 1 },
  { name: 'partial', mod: partial, totalCents: 0, badge: 1 },
  { name: 'fixed', mod: fixed, totalCents: 0, badge: 0 },
])('$name revision', ({ mod, totalCents, badge }) => {
  const item = { id: 'mug', name: 'Mug', priceCents: 1200, quantity: 1 }
  it('has the expected last-item result', () =>
    expect(mod.removeItem(mod.createCart([item]), 'mug')).toEqual({ items: [], totalCents, badge }))
  it('keeps the two-item control correct', () =>
    expect(mod.removeItem(mod.createCart([item, { ...item, id: 'b' }]), 'mug').totalCents).toBe(1200))
})
