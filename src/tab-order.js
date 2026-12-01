export const DEFAULT_TAB_ORDER = [
  'status', 'stream', 'direct-messages', 'inventory', 'saved', 'players',
  'notifications', 'settings', 'menu'
]

export const TAB_ORDER_STORAGE_KEY = 'mineclank-tab-order'

export function normalizeTabOrder(value) {
  const known = new Set(DEFAULT_TAB_ORDER)
  const order = Array.isArray(value) ? [...new Set(value.filter(id => known.has(id)))] : []
  return [...order, ...DEFAULT_TAB_ORDER.filter(id => !order.includes(id))]
}

export function readTabOrder(getStorage = () => globalThis.localStorage) {
  try {
    const saved = getStorage().getItem(TAB_ORDER_STORAGE_KEY)
    if (saved === null) return { order: normalizeTabOrder(null), error: '' }
    let value
    try {
      value = JSON.parse(saved)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return { order: normalizeTabOrder(null), error: 'Saved tab order is invalid; the default order is in use.' }
    }
    if (!Array.isArray(value)) return { order: normalizeTabOrder(null), error: 'Saved tab order is invalid; the default order is in use.' }
    return { order: normalizeTabOrder(value), error: '' }
  } catch {
    return { order: normalizeTabOrder(null), error: 'Tab order could not be read from browser storage.' }
  }
}

export function saveTabOrder(order, getStorage = () => globalThis.localStorage) {
  try {
    getStorage().setItem(TAB_ORDER_STORAGE_KEY, JSON.stringify(order))
    return { order, error: '' }
  } catch {
    return { order, error: 'Tab order could not be saved in browser storage; changes may not persist.' }
  }
}

export function moveTab(order, id, direction) {
  const index = order.indexOf(id)
  const target = index + direction
  if (index < 0 || ![-1, 1].includes(direction) || target < 0 || target >= order.length) return order
  const next = [...order]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

export function isTabAvailable(id, bot, pushAvailable) {
  if (!DEFAULT_TAB_ORDER.includes(id)) return false
  if (id === 'notifications') return pushAvailable
  if (id === 'menu') return Boolean(bot?.openWindow)
  return true
}

export function firstAvailableTab(order, bot, pushAvailable) {
  return order.find(id => isTabAvailable(id, bot, pushAvailable))
}

export function availableTabOrFirst(id, order, bot, pushAvailable) {
  return isTabAvailable(id, bot, pushAvailable) ? id : firstAvailableTab(order, bot, pushAvailable)
}
