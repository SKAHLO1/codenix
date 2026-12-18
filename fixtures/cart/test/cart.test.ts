import { describe, expect, it } from 'vitest'
import { addItem, createCart, removeItem } from '../src/cart'

const mug = { id: 'mug', name: 'Mug', priceCents: 1200, quantity: 1 }
const pen = { id: 'pen', name: 'Pen', priceCents: 300, quantity: 2 }

describe('cart', () => {
  it('starts empty', () => expect(createCart()).toEqual({ items: [], totalCents: 0, badge: 0 }))
  it('totals price by quantity', () => expect(createCart([mug, pen]).totalCents).toBe(1800))
  it('counts quantities in the badge', () => expect(createCart([mug, pen]).badge).toBe(3))
  it('adds an item without mutating the cart', () => {
    const cart = createCart([mug])
    expect(addItem(cart, pen).items).toHaveLength(2)
    expect(cart.items).toHaveLength(1)
  })
  it('keeps the remaining value when one of two items is removed', () =>
    expect(removeItem(createCart([mug, pen]), 'mug')).toEqual({ items: [pen], totalCents: 600, badge: 2 }))
  it('ignores an unknown id', () => expect(removeItem(createCart([mug]), 'nope')).toEqual(createCart([mug])))
})
