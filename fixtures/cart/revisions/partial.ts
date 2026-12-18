export type CartItem = { id: string; name: string; priceCents: number; quantity: number }
export type Cart = { items: CartItem[]; totalCents: number; badge: number }

const total = (items: CartItem[]) => items.reduce((sum, i) => sum + i.priceCents * i.quantity, 0)
const count = (items: CartItem[]) => items.reduce((sum, i) => sum + i.quantity, 0)

export function createCart(items: CartItem[] = []): Cart {
  return { items, totalCents: total(items), badge: count(items) }
}

export function addItem(cart: Cart, item: CartItem): Cart {
  return createCart([...cart.items, item])
}

export function removeItem(cart: Cart, id: string): Cart {
  const items = cart.items.filter((i) => i.id !== id)
  if (items.length === 0) return { ...cart, items, totalCents: 0 }
  return createCart(items)
}
