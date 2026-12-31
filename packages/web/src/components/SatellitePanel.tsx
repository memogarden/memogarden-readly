/** Satellite status panel (impl-spec phase3 §5.b item 3 + phase-4 enabler):
 *  the MG-satellite lane's metadata hideaway beside SyncStatus —
 *  recognition status (the §7 taxonomy rows + degraded/changed-key flags),
 *  the drain-state line (pending count + DEGRADED-STALE), and the manual
 *  actions ("Recognize now", "Mint capability", "Enqueue test record",
 *  "Flush now", "Refresh drain-state").
 *
 *  Visual-interaction rules: presence WITHOUT focus theft — a collapsed
 *  <details> docked bottom-left (mirroring the sync chip), closed by
 *  default; no silent failures — every action's outcome (or error) renders
 *  as a line; an ALARM verdict (first bad-signature per port per session)
 *  tints the summary so it is visible even while the panel stays closed.
 *  Plain CSS custom properties only (styles.css), no new deps.
 */
import { useCallback, useEffect, useState } from 'react'
import {
  enqueueTestRecord,
  flushNow,
  mintNow,
  recognizeNow,
  refreshDrainState,
  satelliteSnapshot,
  type SatelliteActionResult,
  type SatelliteSnapshot,
} from '../lib/satellite.js'

type ActionKind = 'recognize' | 'mint' | 'enqueue' | 'flush' | 'drain-state'

const ACTION_LABELS: Record<ActionKind, string> = {
  recognize: 'Recognize now',
  mint: 'Mint capability',
  enqueue: 'Enqueue test record',
  flush: 'Flush now',
  'drain-state': 'Refresh drain-state',
}

function resultLine(res: SatelliteActionResult): { testid: string; text: string; alarm?: boolean } | null {
  switch (res.kind) {
    case 'recognize':
      return {
        testid: 'satellite-recognize-line',
        text: `${res.description.label}${res.port !== null ? ` — 127.0.0.1:${res.port}` : ''}`,
        alarm: res.alarm,
      }
    case 'mint':
      return {
        testid: 'satellite-mint-line',
        text: `capability minted — participant ${res.participant}, expires ${res.expiresAt}${res.rotated ? ' (pin ROTATED from core evidence)' : ''}`,
      }
    case 'enqueue':
      return {
        testid: 'satellite-enqueue-line',
        text: `${res.queued} test record queued locally — delivery rides flush`,
      }
    case 'flush':
      return {
        testid: 'satellite-flush-line',
        text: `flush — accepted: ${res.accepted}, remaining: ${res.remaining}`,
      }
    case 'drain-state':
      return {
        testid: 'satellite-drain-line',
        text: `drain-state — pending ${res.state.pendingCount}, last drain ${res.state.lastSuccessfulDrainAt ?? 'never'}${res.state.errorState !== null ? `, error: ${res.state.errorState}` : ''}${res.state.degradedStale ? ' — DEGRADED-STALE' : ''}`,
      }
    case 'error':
      return null
  }
}

export function SatellitePanel() {
  const [snap, setSnap] = useState<SatelliteSnapshot | null>(null)
  const [last, setLast] = useState<SatelliteActionResult | null>(null)
  const [busy, setBusy] = useState<ActionKind | null>(null)

  const loadSnap = useCallback(() => {
    satelliteSnapshot()
      .then(setSnap)
      .catch((cause: unknown) =>
        setLast({ ok: false, kind: 'error', message: cause instanceof Error ? cause.message : String(cause) }),
      )
  }, [])

  useEffect(() => {
    loadSnap()
  }, [loadSnap])

  const run = useCallback(
    (kind: ActionKind, fn: () => Promise<SatelliteActionResult>) => {
      setBusy(kind)
      fn()
        .then((res) => {
          setLast(res)
          loadSnap()
        })
        .catch((cause: unknown) =>
          setLast({ ok: false, kind: 'error', message: cause instanceof Error ? cause.message : String(cause) }),
        )
        .finally(() => setBusy(null))
    },
    [loadSnap],
  )

  const alarm = last?.kind === 'recognize' && last.alarm === true
  const line = last !== null && last.kind !== 'error' ? resultLine(last) : null

  return (
    <details className="satellite-panel" data-kind={alarm ? 'alarm' : 'idle'} data-testid="satellite-panel">
      <summary data-testid="satellite-summary">
        {alarm ? 'Satellite — ALARM: signature verification failed' : 'Satellite'}
      </summary>
      <div className="satellite-body">
        <p className="satellite-line" data-testid="satellite-pin-line">
          {snap?.pin === null || snap === null
            ? 'pin: none — mint from MemoGarden to acquire'
            : `pin: instance ${snap.pin.instanceKeyId} · port ${snap.persistedPort ?? '—'} · outbox ${snap.pendingOutbox}`}
        </p>
        {snap?.pin != null && (
          <p className="satellite-line" data-testid="satellite-cap-line">
            capability: {snap.capabilityExpiresAt !== null ? `expires ${snap.capabilityExpiresAt}` : 'none — mint below'}
          </p>
        )}
        {last?.kind === 'error' && (
          <p className="satellite-line satellite-error" data-testid="satellite-error-line" role="alert">
            {last.message}
          </p>
        )}
        {line !== null && (
          <p
            className={`satellite-line${line.alarm === true ? ' satellite-error' : ''}`}
            data-testid={line.testid}
            role={line.alarm === true ? 'alert' : undefined}
          >
            {line.text}
          </p>
        )}
        <div className="satellite-actions">
          {(Object.keys(ACTION_LABELS) as ActionKind[]).map((kind) => (
            <button
              key={kind}
              type="button"
              data-testid={`satellite-${kind === 'drain-state' ? 'drain' : kind}`}
              disabled={busy !== null}
              onClick={() => {
                if (kind === 'recognize') run('recognize', recognizeNow)
                else if (kind === 'mint') run('mint', mintNow)
                else if (kind === 'enqueue') run('enqueue', enqueueTestRecord)
                else if (kind === 'flush') run('flush', flushNow)
                else run('drain-state', refreshDrainState)
              }}
            >
              {busy === kind ? '…' : ACTION_LABELS[kind]}
            </button>
          ))}
        </div>
      </div>
    </details>
  )
}
