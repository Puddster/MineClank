// Admin requests go through the server's checked action dispatcher over HTTP.
export async function adminAction(type, values = {}, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl('/api/admin/actions', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...values, type })
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error || (response.status === 401 ? 'Your session has ended; sign in again' : `Request failed (${response.status})`))
  }
  return body.result
}

export const auditActionLabels = {
  'bot.kill': 'Stopped bot',
  'bot.block': 'Blocked bot',
  'bot.unblock': 'Unblocked bot',
  'user.block': 'Blocked user',
  'user.unblock': 'Unblocked user',
  'impersonation.start': 'Started viewing as',
  'impersonation.stop': 'Stopped viewing as'
}

export function describeAuditTarget(entry) {
  const meta = entry.metadata || {}
  if (entry.targetType === 'bot') return meta.slug ? `${meta.slug} (${meta.username || 'bot'})` : entry.targetId
  if (entry.targetType === 'user') return meta.email || entry.targetId
  return entry.targetId || entry.targetType
}

export function formatTime(value) {
  if (!value) return '—'
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}
