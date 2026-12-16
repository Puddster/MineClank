import { useCallback, useEffect, useState } from 'react'
import AdminPage from './AdminPage.jsx'
import Dashboard from './Dashboard.jsx'
import ImpersonationBanner from './ImpersonationBanner.jsx'
import LoginPage from './LoginPage.jsx'
import { fetchCurrentUser, readAuthError } from './auth-client.js'
import { useDashboardTheme } from './useDashboardTheme.js'

export default function App() {
  const theme = useDashboardTheme()
  const [session, setSession] = useState({ status: 'loading' })
  const [authError] = useState(readAuthError)

  // A failed check keeps an existing session on screen; the socket's own reconnect handles brief outages.
  const applyResult = useCallback(promise => promise.then(
    next => {
      setSession(next)
      return next
    },
    error => {
      setSession(current => current.status === 'signed-in' ? current : { status: 'error', error: error.message })
      return null
    }
  ), [])
  const refreshSession = useCallback(() => applyResult(fetchCurrentUser()), [applyResult])

  useEffect(() => {
    if (authError) window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash}`)
    applyResult(fetchCurrentUser())
  }, [authError, applyResult])

  if (session.status === 'signed-in') {
    const banner = session.impersonating && <ImpersonationBanner impersonating={session.impersonating} />
    // The server checks every admin request; this only decides which page to draw.
    if (window.location.pathname === '/admin' && session.user.role === 'admin') {
      return <>{banner}<AdminPage user={session.user} canSignOut={session.canSignOut} theme={theme} /></>
    }
    return <>{banner}<Dashboard user={session.user} canSignOut={session.canSignOut} theme={theme} onConnectionLost={refreshSession} /></>
  }
  return <LoginPage session={session} error={authError} theme={theme} onRetry={refreshSession} />
}
