import { Bot, LogIn, RefreshCw } from 'lucide-react'
import { loginUrl } from './auth-client.js'
import ThemeToggle from './ThemeToggle.jsx'

export default function LoginPage({ session, error, theme, onRetry }) {
  const loading = session.status === 'loading'
  return (
    <main className="login-shell">
      <section className="login-card panel" aria-labelledby="login-title">
        <span className="brand-mark login-mark"><Bot size={22} strokeWidth={2.2} /></span>
        <span className="panel-kicker">MINECLANK CONTROL</span>
        <h1 id="login-title">{loading ? 'Checking your session…' : 'Sign in to continue'}</h1>
        {session.status === 'error' && (
          <>
            <div className="error-banner" role="alert">{session.error}</div>
            <button className="inventory-action-button login-button" type="button" onClick={onRetry}>
              <RefreshCw size={14} /> Try again
            </button>
          </>
        )}
        {session.status === 'signed-out' && (
          <>
            {error && <div className="error-banner" role="alert">{error}</div>}
            {session.provider === 'google' ? (
              <a className="inventory-action-button saved-message-save login-button" href={loginUrl()}>
                <LogIn size={14} /> Sign in with Google
              </a>
            ) : (
              <p className="login-help">Your reverse proxy did not identify you. Sign in through the proxy and reload this page.</p>
            )}
          </>
        )}
      </section>
      <ThemeToggle activeTheme={theme.activeTheme} onToggle={theme.toggleTheme} />
    </main>
  )
}
