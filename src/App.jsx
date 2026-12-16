import { useCallback, useEffect, useState } from 'react'
import Dashboard from './Dashboard.jsx'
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
    return <Dashboard user={session.user} canSignOut={session.canSignOut} theme={theme} onConnectionLost={refreshSession} />
  }
  return <LoginPage session={session} error={authError} theme={theme} onRetry={refreshSession} />
}
