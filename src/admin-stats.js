export const STAT_RANGES = [7, 30, 90, 365]

// The daily chart shows one measure at a time; each is its own single-series chart.
export const DAILY_METRICS = [
  { key: 'connects', label: 'Connections', unit: 'connections' },
  { key: 'disconnects', label: 'Kicks & disconnects', unit: 'kicks or disconnects' },
  { key: 'authFailures', label: 'Sign-in failures', unit: 'sign-in failures' },
  { key: 'commands', label: 'Commands', unit: 'commands' }
]

// Rounds an axis maximum up to 1, 2 or 5 times a power of ten (never below 1).
export function niceMax(value) {
  if (!(value > 0)) return 1
  const power = 10 ** Math.floor(Math.log10(value))
  const step = [1, 2, 5, 10].find(multiple => multiple * power >= value)
  return step * power
}

export function formatCount(value) {
  return Number(value || 0).toLocaleString('en-US')
}

export function formatDay(day, { withYear = false } = {}) {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC'
  })
}

// First, middle and last day: enough to read the axis without labels colliding.
export function axisDays(daily) {
  if (daily.length <= 2) return daily.map(entry => entry.day)
  return [daily[0].day, daily[Math.floor((daily.length - 1) / 2)].day, daily.at(-1).day]
}

// Past about three months daily columns get too thin to read, so they are summed by week.
export function bucketDaily(daily, maxColumns = 92) {
  if (daily.length <= maxColumns) return { unit: 'day', buckets: daily }
  const buckets = []
  for (let index = 0; index < daily.length; index += 7) {
    const week = daily.slice(index, index + 7)
    const bucket = { day: week[0].day }
    for (const metric of DAILY_METRICS) bucket[metric.key] = week.reduce((sum, entry) => sum + (entry[metric.key] || 0), 0)
    buckets.push(bucket)
  }
  return { unit: 'week', buckets }
}
