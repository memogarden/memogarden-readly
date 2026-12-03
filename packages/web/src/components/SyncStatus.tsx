import { useSyncExternalStore } from 'react'
import { dismissQuarantine, getOfflineSnapshot, retryQuarantined, subscribeOffline } from '../lib/offline.js'
import { ACCESS_LOGIN_URL } from '../lib/session.js'

/** Sync status chip + non-blocking banners (Layer 5). The chip is hidden in
 *  the normal online-synced state; the auth-expired banner links the Access
 *  login — user-initiated navigation only, never an auto-redirect. */
export function SyncStatus() {
  const snap = useSyncExternalStore(subscribeOffline, getOfflineSnapshot)
  const pendingNote = snap.pending > 0 ? ` · ${snap.pending} pending` : ''

  const chip =
    snap.status === 'offline'
      ? { cls: 'offline', label: `Offline${pendingNote}` }
      : snap.status === 'syncing'
        ? { cls: 'syncing', label: 'Syncing…' }
        : snap.status === 'error'
          ? { cls: 'error', label: `Sync error${pendingNote}` }
          : null

  return (
    <>
      {snap.status === 'auth-expired' && (
        <div className="sync-banner" data-kind="auth" role="status">
          <span className="sync-banner-text">
            Session expired
            {snap.pending > 0 ? ` — ${snap.pending} change${snap.pending === 1 ? '' : 's'} queued.` : ' — reading offline.'}
          </span>
          <a className="text-btn" href={ACCESS_LOGIN_URL}>
            Sign in to sync
          </a>
        </div>
      )}
      {snap.quarantined > 0 && (
        <div className="sync-banner" data-kind="quarantine" role="status">
          <span className="sync-banner-text">
            Couldn't sync {snap.quarantined} change{snap.quarantined === 1 ? '' : 's'}
            {snap.quarantineMessage ? `: ${snap.quarantineMessage}` : ''}
          </span>
          <button className="text-btn" onClick={() => void retryQuarantined()}>
            Retry
          </button>
          <button className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={dismissQuarantine}>
            ×
          </button>
        </div>
      )}
      {chip && (
        <div className={`sync-chip`} data-kind={chip.cls} role="status">
          {chip.label}
        </div>
      )}
    </>
  )
}
