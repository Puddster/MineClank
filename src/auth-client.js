export const authErrorMessages = {
  not_allowed: 'This account is not on the access list. Ask an administrator to add it.',
  blocked: 'This account has been blocked. Contact an administrator.',
  email_unverified: 'Your Google account email address is not verified.',
  invalid_identity: 'Google did not return the account details MineClank needs.',
  state_mismatch: 'The sign-in could not be verified. Please try again.',
  login_expired: 'The sign-in took too long. Please try again.',
  cancelled: 'Sign-in was cancelled.',
  sign_in_failed: 'Sign-in failed. Please try again.'
}

export async function fetchCurrentUser() {
  const response = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' })
  if (response.status === 401) {
    const body = await response.json().catch(() => ({}))
    return { status: 'signed-out', provider: body.provider || 'google' }
  }
  if (!response.ok) throw new Error(`Unable to load your session (${response.status})`)
  return { status: 'signed-in', ...await response.json() }
}

export async function signOut() {
  const response = await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' })
  if (!response.ok) throw new Error('Unable to sign out')
}

export function readAuthError(location = window.location) {
  const code = new URLSearchParams(location.search).get('auth_error')
  return code ? authErrorMessages[code] || authErrorMessages.sign_in_failed : ''
}

export function loginUrl(location = window.location) {
  const returnTo = `${location.pathname}${location.hash}`
  return `/auth/google?returnTo=${encodeURIComponent(returnTo)}`
}
