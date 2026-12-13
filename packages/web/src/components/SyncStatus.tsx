import { useSyncExternalStore } from 'react'
import { getOfflineSnapshot, subscribeOffline } from '../lib/offline.js'
import { LoginPanel } from './LoginPanel.js'

/** Sync status chip + non-blocking banners. The auth-expired banner hosts
 *  the MemoGarden login panel (the platform BFF session is dead or missing)
 *  — user-initiated sign-in only, never an auto-redirect, and cached
 *  articles stay readable underneath. The chip is hidden in the normal
 *  online-synced state. */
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
            Sign in to MemoGarden
            {snap.pending > 0 ? ` — ${snap.pending} change${snap.pending === 1 ? '' : 's'} queued.` : ' — reading offline.'}
          </span>
          <LoginPanel />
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
