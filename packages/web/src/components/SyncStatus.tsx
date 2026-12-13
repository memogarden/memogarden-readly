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
            {/* marks commit locally (nothing queues behind auth), so pending
                > 0 here means crash leftovers or wedged storage — replay,
                not queued changes */}
            {snap.pending > 0
              ? ` — ${snap.pending} local change${snap.pending === 1 ? '' : 's'} to replay.`
              : ' — reading offline.'}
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
