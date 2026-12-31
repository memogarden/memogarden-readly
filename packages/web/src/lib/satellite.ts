/** Satellite lane composition (impl-spec phase3 §5.b item 2): the ONE module
 *  readly code imports to talk to the on-device MG satellite. Builds the
 *  vendored facade (`src/vendor/satellite-client/` — see its PROVENANCE.md)
 *  with B's `discoverSatellite` as the discovery function, the same-origin
 *  BFF mint URL, and readly's session CSRF token. This surface is SEPARATE
 *  from and ADDITIVE to readly's own server-direct offline stack
 *  (lib/offline-db.ts + lib/offline.ts), which it never touches.
 *
 *  Lanes (recon:598-604):
 *   - mint  → CORE lane, same-origin `POST /mg/satellite-capability`,
 *     cookies INCLUDED (BFF session) + X-MG-CSRF from cachedCsrfToken().
 *     The minted capability doc IS the pin source (delivered over the
 *     verified core lane) — the facade persists pin + capability; satellite
 *     evidence NEVER re-pins.
 *   - discover/flush/drain-state → SATELLITE lane, cross-origin loopback
 *     `https://127.0.0.1:<port>` with the §1.2 fetch profile (credentials
 *     omitted).
 *
 *  Composition decisions owned here (D-layer, per impl-spec §1's seam note):
 *   - Facade↔B adapter: the facade's injectable discovery takes
 *     `lastSeenKeyIdsByPort` as a plain record; B's discoverSatellite takes
 *     a `Map<number, string>` — this module converts, dropping non-port
 *     keys defensively.
 *   - Persisted-port derivation: the pin store has no separate port field
 *     (impl-spec §1.3), so the SINGLE port key in `lastSeenKeyIdsByPort`
 *     (when there is exactly one) doubles as the remembered handshake port
 *     (discovery's second candidate and the flush/drain-state origin).
 *   - Changed-key NOTICE arming: after ANY recognized handshake this module
 *     writes the seen app key_id into `lastSeenKeyIdsByPort` for that port
 *     via savePin. `provisional(2026-12-31):` the seam note pins the
 *     store-update to the changedKeyValidChain case (which the facade does);
 *     this baseline write on first contact is what makes a LATER rotation
 *     comparable — without it the NOTICE can never fire. Ratify-by-diff.
 *   - ALARM dedup (spec:663-665, once per (port, key_id) per session): a
 *     bad-signature verdict carries no parsed key_id (verification refused
 *     the document), so this module dedups ALARM-per-port in a session set
 *     and only the FIRST bad-signature per port per session carries
 *     `alarm: true` (the panel surfaces it immediately, non-blocking).
 *     Ratify-by-diff.
 *
 *  The manual test record (§2a.5 shape, impl:608-628 grammar as mirrored by
 *  the lib's guard): a plausible Entry amend —
 *  `{internal_uuid: <uuid>, type: 'Entry', op: 'amend', payload: {uuid,
 *  read, occurred_at}}`. The satellite is a QUEUE, not a validator of record
 *  semantics (impl:2c.3); the shape passes the lib's light guard (object,
 *  string internal_uuid/type/op, object payload) and the mock rig accepts
 *  it verbatim.
 */

import {
  createSatelliteClient,
  type DiscoverFn,
  type SatelliteClient,
} from '../vendor/satellite-client/facade.js'
import { discoverSatellite, type DiscoveryResult } from '../vendor/satellite-client/client/discovery.js'
import {
  dropSatPortFragment,
  parseSatPortFragment,
} from '../vendor/satellite-client/client/fragment.js'
import { describeOutcome, type OutcomeDescription } from '../vendor/satellite-client/client/taxonomy.js'
import { savePin } from '../vendor/satellite-client/store/storage.js'
import type { StoredPin } from '../vendor/satellite-client/store/storage.js'
import type { TypedDrainState } from '../vendor/satellite-client/store/outbox.js'
import type { DrainRecord } from '../vendor/satellite-client/store/outbox.js'
import { cachedCsrfToken } from './session.js'

/** The same-origin BFF mint route (impl-spec §5.b item 2, pinned). */
export const SATELLITE_MINT_URL = '/mg/satellite-capability'

/** Facade↔B adapter (see module docstring): record → Map over valid ports.
 *  The facade's discovery RESULT type trims `perCandidate`, so the full
 *  B result (with every candidate's taxonomy outcome) is stashed here for
 *  recognizeNow's terminal-outcome read — one scan, no re-dial. */
let lastDiscovery: DiscoveryResult | null = null

const readlyDiscovery: DiscoverFn = async (args) => {
  const lastSeen = new Map<number, string>()
  for (const [key, keyId] of Object.entries(args.lastSeenKeyIdsByPort ?? {})) {
    const port = Number(key)
    if (Number.isInteger(port) && port >= 1 && port <= 65535) lastSeen.set(port, keyId)
  }
  const full = await discoverSatellite({
    pinned: args.pinned,
    fragmentPort: args.fragmentPort,
    storedPort: args.storedPort,
    lastSeenKeyIdsByPort: lastSeen,
    timeoutMs: args.timeoutMs,
  })
  lastDiscovery = full
  return full
}

/** The full discovery result of the most recent facade discover() call
 *  (null before the first, or if it never reached the adapter). */
function lastDiscoveryResult(): DiscoveryResult | null {
  return lastDiscovery
}

let client: SatelliteClient | null = null

/** The composed client (memoized — one facade instance per page session). */
export function getSatelliteClient(): SatelliteClient {
  client ??= createSatelliteClient({
    discoveryFn: readlyDiscovery,
    mintUrl: SATELLITE_MINT_URL,
  })
  return client
}

// --- status snapshot -------------------------------------------------------

export interface SatelliteSnapshot {
  pin: StoredPin | null
  pendingOutbox: number
  capabilityExpiresAt: string | null
  /** The remembered handshake port (exactly-one key_id port), else null. */
  persistedPort: number | null
}

/** The single port key in the pin's last-seen map, else null. */
export function persistedPortFromPin(pin: StoredPin | null): number | null {
  if (pin === null) return null
  const ports = Object.keys(pin.lastSeenKeyIdsByPort ?? {})
    .map(Number)
    .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
  return ports.length === 1 ? ports[0] : null
}

export async function satelliteSnapshot(): Promise<SatelliteSnapshot> {
  const st = await getSatelliteClient().status()
  return {
    pin: st.pin,
    pendingOutbox: st.pendingOutbox,
    capabilityExpiresAt: st.capability?.doc.expires_at ?? null,
    persistedPort: persistedPortFromPin(st.pin),
  }
}

// --- the manual actions ----------------------------------------------------

export type SatelliteActionResult =
  | {
      ok: true
      kind: 'recognize'
      description: OutcomeDescription
      port: number | null
      degraded: boolean
      changedKey: boolean
      /** True only on the FIRST bad-signature per port per session. */
      alarm: boolean
    }
  | { ok: true; kind: 'mint'; participant: string; expiresAt: string; rotated: boolean }
  | { ok: true; kind: 'enqueue'; queued: number }
  | { ok: true; kind: 'flush'; accepted: number; remaining: number }
  | { ok: true; kind: 'drain-state'; state: TypedDrainState }
  | { ok: false; kind: 'error'; message: string }

function asError(cause: unknown): SatelliteActionResult {
  const message = cause instanceof Error ? cause.message : String(cause)
  return { ok: false, kind: 'error', message }
}

/** Session-scoped ALARM dedup (module docstring): first bad-signature per
 *  port per page session surfaces as an alarm; repeats stay plain status. */
const alarmedPorts = new Set<number>()

/** The origin of the most recently recognized satellite (session memory). */
let lastRecognizedPort: number | null = null

/** "Recognize now": run the pinned candidate scan (fragment → persisted →
 *  default `provisional(2026-12-28):` 7401) and map the terminal outcome to
 *  its taxonomy row. Requires a pin (mint first — the pin comes from the
 *  core, never from satellite evidence). On recognition: drops a consumed
 *  `#sat-port=` fragment (a failed handshake persists nothing) and arms the
 *  changed-key baseline. */
export async function recognizeNow(): Promise<SatelliteActionResult> {
  try {
    const st = await getSatelliteClient().status()
    if (st.pin === null) {
      return {
        ok: false,
        kind: 'error',
        message:
          'not pinned yet — Mint capability first (the pin is delivered over the verified core lane; satellite evidence never re-pins)',
      }
    }
    const fragmentPort = typeof window !== 'undefined' ? parseSatPortFragment(window.location.hash) : null
    const storedPort = persistedPortFromPin(st.pin)
    lastDiscovery = null
    const result = await getSatelliteClient().discover({ fragmentPort, storedPort })
    const full = lastDiscoveryResult()
    const terminal = full?.perCandidate[full.perCandidate.length - 1]
    if (terminal === undefined) {
      return { ok: false, kind: 'error', message: 'discovery produced no candidate outcomes' }
    }
    const description = describeOutcome(terminal.outcome)
    let alarm = false
    if (result.recognized) {
      if (fragmentPort !== null) dropSatPortFragment()
      if (result.port !== undefined && result.doc !== undefined) {
        lastRecognizedPort = result.port
        // arm the changed-key baseline (module docstring, ratify-by-diff)
        await savePin({
          ...st.pin,
          lastSeenKeyIdsByPort: {
            ...st.pin.lastSeenKeyIdsByPort,
            [String(result.port)]: result.doc.key_id,
          },
        })
      }
    } else if (terminal.outcome.kind === 'bad-signature' && terminal.port !== undefined) {
      alarm = !alarmedPorts.has(terminal.port)
      alarmedPorts.add(terminal.port)
    }
    return {
      ok: true,
      kind: 'recognize',
      description,
      port: result.port ?? null,
      degraded: result.degraded ?? false,
      changedKey: result.changedKeyValidChain ?? false,
      alarm,
    }
  } catch (cause) {
    return asError(cause)
  }
}

/** "Mint capability": core-lane mint over the BFF session. Throws (as an
 *  error result) when there is no CSRF token — the session lane is dead or
 *  the user is signed out; never a silent failure. */
export async function mintNow(): Promise<SatelliteActionResult> {
  try {
    const csrfToken = cachedCsrfToken()
    if (csrfToken === null) {
      return {
        ok: false,
        kind: 'error',
        message:
          'no CSRF token — sign in to MemoGarden first (the mint rides the BFF session cookie lane)',
      }
    }
    const res = await getSatelliteClient().mint({ csrfToken })
    return {
      ok: true,
      kind: 'mint',
      participant: res.doc.participant,
      expiresAt: res.doc.expires_at,
      rotated: res.rotated,
    }
  } catch (cause) {
    return asError(cause)
  }
}

/** The manual test drain record (shape documented in the module docstring). */
export function buildTestDrainRecord(): DrainRecord {
  return {
    internal_uuid: crypto.randomUUID(),
    type: 'Entry',
    op: 'amend',
    payload: {
      uuid: crypto.randomUUID(),
      read: true,
      occurred_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    },
  }
}

/** "Enqueue test record": persist ONE §2a.5-shaped record to the local
 *  outbox (durability first). Delivery happens at flush — see flushNow. */
export async function enqueueTestRecord(): Promise<SatelliteActionResult> {
  try {
    const res = await getSatelliteClient().enqueue([buildTestDrainRecord()])
    return { ok: true, kind: 'enqueue', queued: res.queued }
  } catch (cause) {
    return asError(cause)
  }
}

/** "Flush now": deliver the queued records to the recognized satellite
 *  (the lib's flushOutbox path — batches of `DEFAULT_FLUSH_BATCH_SIZE`
 *  until the outbox is empty, Authorization = the stored capability
 *  document; the facade owns that plumbing and never silently re-mints).
 *  Needs a recognized origin (this session's, or the persisted port in the
 *  pin) and a stored capability — honest typed errors otherwise. Entries
 *  stay queued on any failure (offline posture); the error result carries
 *  the typed cause + what remains. */
export async function flushNow(): Promise<SatelliteActionResult> {
  try {
    const st = await getSatelliteClient().status()
    const port = lastRecognizedPort ?? persistedPortFromPin(st.pin)
    if (port === null) {
      return {
        ok: false,
        kind: 'error',
        message: 'no recognized satellite origin — Recognize now first',
      }
    }
    const res = await getSatelliteClient().flush({
      satelliteOrigin: `https://127.0.0.1:${port}`,
    })
    if (res.ok) {
      return { ok: true, kind: 'flush', accepted: res.accepted, remaining: res.remaining }
    }
    return {
      ok: false,
      kind: 'error',
      message: `flush failed (${res.error.kind}${res.error.status !== undefined ? `, HTTP ${res.error.status}` : ''}): ${res.error.message} — ${res.remaining} record(s) remain queued`,
    }
  } catch (cause) {
    // FacadeError('no-capability') lands here with its own message —
    // surfaced verbatim (mint first), never swallowed.
    return asError(cause)
  }
}

/** "Refresh drain-state": capability-gated read from the recognized
 *  satellite origin. Needs a recognition (this session's, or the persisted
 *  port remembered in the pin). */
export async function refreshDrainState(): Promise<SatelliteActionResult> {
  try {
    const st = await getSatelliteClient().status()
    const port = lastRecognizedPort ?? persistedPortFromPin(st.pin)
    if (port === null) {
      return {
        ok: false,
        kind: 'error',
        message: 'no recognized satellite origin — Recognize now first',
      }
    }
    const state = await getSatelliteClient().drainState({
      satelliteOrigin: `https://127.0.0.1:${port}`,
    })
    return { ok: true, kind: 'drain-state', state }
  } catch (cause) {
    // FacadeError('no-capability') lands here with its own message — surfaced
    // verbatim (mint first), never swallowed.
    return asError(cause)
  }
}
