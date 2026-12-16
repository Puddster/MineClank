import { LayoutDashboard, LogOut, ShieldCheck, UserRound } from 'lucide-react'
import { useState } from 'react'
import { signOut } from './auth-client.js'

export default function UserMenu({ user, canSignOut, onAdminPage = false }) {
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState('')
  const name = user.displayName || user.email

  async function handleSignOut() {
    setSigningOut(true)
    setError('')
    try {
      await signOut()
      window.location.assign('/')
    } catch (signOutError) {
      setError(signOutError.message)
      setSigningOut(false)
    }
  }

  return (
    <div className="user-menu">
      <span className="user-avatar" aria-hidden="true">
        {user.avatarUrl ? <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" /> : <UserRound size={14} />}
      </span>
      <span className="user-name" title={user.email}>
        {name}{user.role === 'admin' && <span className="user-role">ADMIN</span>}
      </span>
      {user.role === 'admin' && (onAdminPage ? (
        <a className="user-menu-link" href="/" title="Back to the dashboard"><LayoutDashboard size={14} /> Dashboard</a>
      ) : (
        <a className="user-menu-link" href="/admin" title="Users, bots and audit log"><ShieldCheck size={14} /> Admin</a>
      ))}
      {canSignOut && (
        <button className="user-sign-out" type="button" onClick={handleSignOut} disabled={signingOut}
          aria-label="Sign out" title={error || 'Sign out'}>
          <LogOut size={14} />
        </button>
      )}
    </div>
  )
}
