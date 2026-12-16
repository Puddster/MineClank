import { Ban, Bot, CircleStop, Eye, RefreshCw, ShieldCheck, Undo2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { adminAction, auditActionLabels, describeAuditTarget, formatTime } from './admin-client.js'
import AdminStats from './AdminStats.jsx'
import ThemeToggle from './ThemeToggle.jsx'
import UserMenu from './UserMenu.jsx'

const adminStateLabels = { killed: 'Stopped by admin', blocked: 'Blocked' }

async function fetchAdminData(days) {
  const [users, bots, audit, stats] = await Promise.all([
    adminAction('admin:users'), adminAction('admin:bots'), adminAction('admin:audit', { limit: 100 }), adminAction('admin:stats', { days })
  ])
  return { users: users.users, bots: bots.bots, entries: audit.entries, stats }
}

function askReason(question) {
  const reason = window.prompt(`${question}\n\nReason (optional, shown to the owner for bots):`, '')
  return reason === null ? null : reason.trim()
}

function UsersTable({ users, currentUserId, busy, onAction, onViewAs }) {
  return (
    <section className="admin-section panel" aria-labelledby="admin-users">
      <div className="admin-section-heading"><span className="panel-kicker">ACCOUNTS</span><h2 id="admin-users">Users</h2></div>
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead><tr><th>User</th><th>Role</th><th>Status</th><th>Bots</th><th>Last sign-in</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {users.map(user => (
              <tr key={user.id}>
                <td><strong>{user.displayName || user.email}</strong>{user.displayName && <span className="admin-subtle">{user.email}</span>}</td>
                <td>{user.role === 'admin' ? <span className="user-role">ADMIN</span> : 'User'}</td>
                <td><span className={`admin-status admin-status-${user.status}`}>{user.status === 'blocked' ? 'Blocked' : 'Active'}</span></td>
                <td>{user.botCount}</td>
                <td>{formatTime(user.lastLoginAt)}</td>
                <td className="admin-actions">
                  {user.id !== currentUserId && (
                    <button className="inventory-action-button" type="button" disabled={busy} title="See their dashboard read-only"
                      onClick={() => onViewAs(user.id)}><Eye size={13} /> View as</button>
                  )}
                  {user.status === 'blocked' ? (
                    <button className="inventory-action-button" type="button" disabled={busy}
                      onClick={() => onAction('admin:user-unblock', { userId: user.id })}><Undo2 size={13} /> Unblock</button>
                  ) : user.role !== 'admin' && user.id !== currentUserId && (
                    <button className="inventory-action-button inventory-drop-stack-button" type="button" disabled={busy} onClick={() => {
                      const reason = askReason(`Block ${user.email}? They are signed out everywhere and all their bots stop.`)
                      if (reason !== null) onAction('admin:user-block', { userId: user.id, reason })
                    }}><Ban size={13} /> Block</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function BotsTable({ bots, busy, onAction }) {
  return (
    <section className="admin-section panel" aria-labelledby="admin-bots">
      <div className="admin-section-heading"><span className="panel-kicker">FLEET</span><h2 id="admin-bots">All bots</h2></div>
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead><tr><th>Bot</th><th>Owner</th><th>Server</th><th>Status</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {bots.length === 0 && <tr><td colSpan="5" className="admin-subtle">No bots yet.</td></tr>}
            {bots.map(bot => (
              <tr key={bot.id}>
                <td><strong>{bot.slug}</strong><span className="admin-subtle">{bot.username}</span></td>
                <td>{bot.ownerEmail || <span className="admin-subtle">Unclaimed</span>}</td>
                <td className="admin-mono">{bot.host}:{bot.port}</td>
                <td>
                  <span className={`admin-status status-text-${bot.status}`}>{bot.status}</span>
                  {bot.adminState && <span className="admin-status admin-status-blocked" title={bot.adminState.reason || ''}>{adminStateLabels[bot.adminState.state]}</span>}
                </td>
                <td className="admin-actions">
                  {bot.status !== 'stopped' && (
                    <button className="inventory-action-button" type="button" disabled={busy} onClick={() => {
                      const reason = askReason(`Stop ${bot.slug} now? Its owner can start it again.`)
                      if (reason !== null) onAction('admin:bot-kill', { id: bot.id, reason })
                    }}><CircleStop size={13} /> Stop</button>
                  )}
                  {bot.adminState?.state === 'blocked' ? (
                    <button className="inventory-action-button" type="button" disabled={busy}
                      onClick={() => onAction('admin:bot-unblock', { id: bot.id })}><Undo2 size={13} /> Unblock</button>
                  ) : (
                    <button className="inventory-action-button inventory-drop-stack-button" type="button" disabled={busy} onClick={() => {
                      const reason = askReason(`Block ${bot.slug}? It stops and cannot be started until unblocked.`)
                      if (reason !== null) onAction('admin:bot-block', { id: bot.id, reason })
                    }}><Ban size={13} /> Block</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function AuditLog({ entries }) {
  return (
    <section className="admin-section panel" aria-labelledby="admin-audit">
      <div className="admin-section-heading"><span className="panel-kicker">RECORD</span><h2 id="admin-audit">Audit log</h2></div>
      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Reason</th></tr></thead>
          <tbody>
            {entries.length === 0 && <tr><td colSpan="5" className="admin-subtle">No admin actions yet.</td></tr>}
            {entries.map(entry => (
              <tr key={entry.id}>
                <td>{formatTime(entry.at)}</td>
                <td>{entry.actorEmail || entry.actorId}</td>
                <td>{auditActionLabels[entry.action] || entry.action}</td>
                <td>{describeAuditTarget(entry)}</td>
                <td>{entry.metadata?.reason || <span className="admin-subtle">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export default function AdminPage({ user, canSignOut, theme }) {
  const [data, setData] = useState({ users: [], bots: [], entries: [], stats: null })
  const [days, setDays] = useState(30)
  const [status, setStatus] = useState({ loading: true, busy: false, error: '' })

  // Results are applied from promise callbacks so the effect itself sets no state.
  const apply = useCallback(promise => promise.then(
    next => {
      setData(next)
      setStatus(current => ({ ...current, loading: false, busy: false }))
    },
    error => setStatus(current => ({ ...current, loading: false, busy: false, error: error.message }))
  ), [])

  const refresh = useCallback(() => {
    setStatus(current => ({ ...current, loading: true, error: '' }))
    apply(fetchAdminData(days))
  }, [apply, days])

  useEffect(() => {
    apply(fetchAdminData(30))
  }, [apply])

  function changeDays(next) {
    setDays(next)
    setStatus(current => ({ ...current, loading: true, error: '' }))
    apply(fetchAdminData(next))
  }

  function viewAs(userId) {
    setStatus(current => ({ ...current, busy: true, error: '' }))
    adminAction('admin:impersonate-start', { userId }).then(
      () => window.location.assign('/'),
      error => setStatus(current => ({ ...current, busy: false, error: error.message }))
    )
  }

  function runAction(type, values) {
    setStatus(current => ({ ...current, busy: true, error: '' }))
    apply(adminAction(type, values).then(() => fetchAdminData(days)))
  }

  return (
    <main className="app-shell admin-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="MineClank dashboard">
          <span className="brand-mark"><Bot size={19} strokeWidth={2.2} /></span>
          <span>MINECLANK<span className="brand-period">.</span></span>
        </a>
        <div className="topbar-meta">
          <UserMenu user={user} canSignOut={canSignOut} onAdminPage />
        </div>
      </header>
      <section className="page-heading">
        <div><div className="eyebrow"><ShieldCheck size={14} /> ADMINISTRATION</div><h1>Users and bots</h1></div>
        <button className="inventory-action-button" type="button" onClick={refresh} disabled={status.loading || status.busy}>
          <RefreshCw size={13} className={status.loading ? 'spin' : ''} /> Refresh
        </button>
      </section>
      {status.error && <div className="error-banner" role="alert">{status.error}</div>}
      <AdminStats stats={data.stats} days={days} onDaysChange={changeDays} loading={status.loading} />
      <UsersTable users={data.users} currentUserId={user.id} busy={status.busy} onAction={runAction} onViewAs={viewAs} />
      <BotsTable bots={data.bots} busy={status.busy} onAction={runAction} />
      <AuditLog entries={data.entries} />
      <ThemeToggle activeTheme={theme.activeTheme} onToggle={theme.toggleTheme} />
    </main>
  )
}
