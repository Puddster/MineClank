import { Eye, LoaderCircle, X } from 'lucide-react'
import { useState } from 'react'
import { adminAction } from './admin-client.js'

// Shown on every page while an admin views as another user. The server refuses all changes in this mode.
export default function ImpersonationBanner({ impersonating }) {
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const name = impersonating.displayName ? `${impersonating.displayName} (${impersonating.email})` : impersonating.email

  async function stop() {
    setStopping(true)
    setError('')
    try {
      await adminAction('admin:impersonate-stop')
      window.location.assign('/admin')
    } catch (stopError) {
      setError(stopError.message)
      setStopping(false)
    }
  }

  return (
    <div className="impersonation-banner" role="status">
      <Eye size={15} />
      <span>Viewing as <strong>{name}</strong>. Read-only; they are not notified, and this is recorded in the audit log.</span>
      {error && <span className="impersonation-error">{error}</span>}
      <button type="button" onClick={stop} disabled={stopping}>
        {stopping ? <LoaderCircle size={13} className="spin" /> : <X size={13} />} Stop viewing
      </button>
    </div>
  )
}
