/** The webapp-mode login form, hosted by the auth-expired banner: the
 *  platform BFF session is dead (or was never established), and this is how
 *  it comes back. Credentials go straight to POST /auth/session and are
 *  never persisted — the only thing kept is the rolling csrf token cache.
 *  Non-blocking by design: cached articles stay readable underneath. */
import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, api } from '../lib/api.js'
import { resumeAfterLogin } from '../lib/offline.js'

export function LoginPanel() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.login(username, password)
      await resumeAfterLogin()
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Invalid username or password.'
          : "Couldn't reach MemoGarden, try again.",
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="login-panel" data-testid="login-panel" onSubmit={onSubmit}>
      <label className="login-field">
        Username
        <input
          id="login-username"
          name="username"
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
      </label>
      <label className="login-field">
        Password
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <button className="text-btn" type="submit" disabled={busy || username.length === 0}>
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
      {error && (
        <span className="login-error" data-testid="login-error" role="alert">
          {error}
        </span>
      )}
    </form>
  )
}
