/** Offline-first integration tests — replica hydration, offline mutations,
 *  FIFO outbox drain, quarantine isolation, pull coordination, auth-expired
 *  recovery (Layers 2–5). The api module is mocked at the boundary and the
 *  IDB backend is swapped for a shared in-memory instance so cold-boot
 *  hydration from persisted state is genuinely testable; the auth probe rides
 *  the global fetch stub. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const hoisted = vi.hoisted(() => ({
  shared: null as null | { __clearForTests(): Promise<void> },
  failNextOpen: false,
}))

vi.mock('../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.js')>()
  return {
    ...actual,
    api: {
      feeds: vi.fn(),
      entries: vi.fn(),
      entry: vi.fn(),
      markRead: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      markUnread: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      search: vi.fn(),
      pull: vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
      sync: vi.fn(),
    },
  }
})

vi.mock('../src/lib/offline-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/offline-db.js')>()
  hoisted.shared ??= new actual.MemoryBackend() as unknown as { __clearForTests(): Promise<void> }
  return {
    ...actual,
    openOfflineDb: async () => {
      if (hoisted.failNextOpen) {
        hoisted.failNextOpen = false
        throw new Error('idb wedged')
      }
      return hoisted.shared!
    },
  }
})

import { ApiError, api, type SyncPayload } from '../src/lib/api.js'
import {
  __dbForTests,
  __resetOfflineForTests,
  dismissQuarantine,
  drainOutbox,
  getOfflineSnapshot,
  initOffline,
  markOffline,
  notifyAuthExpired,
  pullSync,
  replicaEntries,
  replicaEntryDetail,
  replicaFeedsPayload,
  replicaSearch,
  retryQuarantined,
  setPullListener,
} from '../src/lib/offline.js'
import type { MemoryBackend } from '../src/lib/offline-db.js'
import { deferred, entry, feed, freshOffline, settle, setOnline, syncPayload, TEST_FEED_XML } from './offline-helpers.js'

const sharedDb = () => hoisted.shared as unknown as MemoryBackend

const seededFeeds = () => [feed({ total: 2, unread: 2 })]
const seededEntries = () => [entry('a'), entry('b')]

function outboxOps() {
  return (sharedDb() as unknown as import('../src/lib/offline-db.js').OfflineBackend).getAllOps()
}

beforeEach(async () => {
  // auth probes fail as network errors by default (outage, not session death)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  hoisted.failNextOpen = false
  await sharedDb().__clearForTests()
  await __resetOfflineForTests()
  setOnline(true)
  vi.mocked(api.markRead).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
  vi.mocked(api.markUnread).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
  vi.mocked(api.pull).mockClear().mockImplementation(async () => {
    throw new TypeError('Failed to fetch')
  })
  setPullListener(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Layer 2 — replica hydration + reads', () => {
  it('hydrates feeds, entries, and full article bodies from the store', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    expect(getOfflineSnapshot().hydrated).toBe(true)

    const feedsPayload = replicaFeedsPayload()
    expect(feedsPayload.feeds).toHaveLength(1)
    expect(feedsPayload.feeds[0]).toMatchObject({ xmlUrl: TEST_FEED_XML, total: 2, unread: 2 })
    expect(feedsPayload.totals).toMatchObject({ feeds: 1, entries: 2, unread: 2 })

    const list = replicaEntries({ limit: 100, offset: 0 })
    expect(list.total).toBe(2)
    expect(list.entries.map((e) => e.uuid)).toEqual(['a', 'b'])
    expect(list.entries[0].description).toBeUndefined() // list rows stay trimmed

    const detail = replicaEntryDetail('a')
    expect(detail?.description).toContain('body of a')
    expect(detail?.contentType).toBe('text/html')
  })

  it('cold-boots offline straight from the store: feeds, bodies, read state', async () => {
    await freshOffline(seededFeeds(), [{ ...entry('a'), read: true }, entry('b')])

    // simulate a hard reload: module state resets, the backend persists
    await __resetOfflineForTests()
    setOnline(false)
    await initOffline()

    expect(getOfflineSnapshot().hydrated).toBe(true)
    expect(getOfflineSnapshot().status).toBe('offline')
    expect(replicaFeedsPayload().totals).toMatchObject({ feeds: 1, entries: 2, unread: 1 })
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(replicaEntryDetail('b')?.description).toContain('body of b')

    // and a queued op survives the reload too (offline mark, then reload)
    await markOffline(true, ['b']) // stays queued: offline
    expect(await outboxOps()).toHaveLength(1)
    await __resetOfflineForTests()
    await initOffline()
    expect(await outboxOps()).toHaveLength(1)
    expect(replicaEntryDetail('b')?.read).toBe(true)
    expect(getOfflineSnapshot().pending).toBe(1)
  })

  it('serves unread filters and replica search offline', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await markOffline(true, ['a'])
    await drainOutbox()

    expect(replicaEntries({ unread: true, limit: 100, offset: 0 }).entries.map((e) => e.uuid)).toEqual(['b'])
    expect(replicaEntries({ feed: TEST_FEED_XML, limit: 100, offset: 0 }).total).toBe(2)
    expect(replicaEntries({ feed: 'https://other/feed', limit: 100, offset: 0 }).total).toBe(0)

    const hits = replicaSearch('body of b')
    expect(hits.query).toBe('body of b')
    expect(hits.entries.map((e) => e.uuid)).toEqual(['b'])
  })
})

describe('Layer 3 — offline mutations + FIFO outbox', () => {
  it('marks read offline: replica, dirty IDB rows, feed counts, pending op', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    setOnline(false)

    const putEntries = vi.spyOn(sharedDb(), 'putEntries')
    await markOffline(true, ['a'])

    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 2, unread: 1 })
    // dirty-only: exactly one entry row written
    expect(putEntries).toHaveBeenCalledTimes(1)
    expect(putEntries.mock.calls[0]?.[0].map((e) => e.id)).toEqual(['a'])

    const ops = await outboxOps()
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: 'read', uuids: ['a'], quarantined: false })
    expect(getOfflineSnapshot().pending).toBe(1)
    expect(getOfflineSnapshot().status).toBe('offline')
  })

  it('mark-unread restores counts and queues an unread op', async () => {
    await freshOffline([feed({ total: 1, unread: 0 })], [{ ...entry('a'), read: true }])
    setOnline(false)
    await markOffline(false, ['a'])

    expect(replicaEntryDetail('a')?.read).toBe(false)
    expect(replicaFeedsPayload().feeds[0].unread).toBe(1)
    const ops = await outboxOps()
    expect(ops[0]).toMatchObject({ kind: 'unread', uuids: ['a'] })
  })

  it('drains the queue FIFO when back online', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    setOnline(false)
    await markOffline(true, ['a'])
    await markOffline(false, ['b'])

    setOnline(true)
    const order: string[] = []
    vi.mocked(api.markRead).mockImplementation(async (uuids) => {
      order.push(`read:${uuids.join(',')}`)
      return { marked: 1, unknown: 0 }
    })
    vi.mocked(api.markUnread).mockImplementation(async (uuids) => {
      order.push(`unread:${uuids.join(',')}`)
      return { marked: 1, unknown: 0 }
    })

    await drainOutbox()
    expect(order).toEqual(['read:a', 'unread:b'])
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().pending).toBe(0)
  })

  it('quarantines permanent 4xx ops without wedging the queue', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.markRead).mockImplementation(async (uuids) => {
      if (uuids.includes('a')) throw new ApiError('unknown entry', 400, 'validation')
      return { marked: 1, unknown: 0 }
    })

    await markOffline(true, ['a'])
    await markOffline(true, ['b'])
    await drainOutbox()

    const ops = await outboxOps()
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: 'read', uuids: ['a'], quarantined: true, error: 'unknown entry' })

    const snap = getOfflineSnapshot()
    expect(snap.pending).toBe(0)
    expect(snap.quarantined).toBe(1)
    expect(snap.quarantineMessage).toBe('unknown entry')
    // local state stays applied (optimistic), even though the op was parked
    expect(replicaEntryDetail('a')?.read).toBe(true)

    // the retry button re-queues; with the failure gone it drains clean
    vi.mocked(api.markRead).mockResolvedValue({ marked: 1, unknown: 0 })
    await retryQuarantined()
    await drainOutbox()
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().quarantined).toBe(0)
  })

  it('dismisses the quarantine banner without retrying', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.markRead).mockRejectedValue(new ApiError('gone', 404, 'not_found'))
    await markOffline(true, ['a'])
    await drainOutbox()
    expect(getOfflineSnapshot().quarantined).toBe(1)

    dismissQuarantine()
    expect(getOfflineSnapshot().quarantined).toBe(0)
    expect(getOfflineSnapshot().quarantineMessage).toBeNull()
    // still parked for a later retry
    expect(await outboxOps()).toHaveLength(1)
  })

  it('keeps transient (5xx) failures pending and surfaces sync error', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.markRead).mockRejectedValue(new ApiError('upstream down', 502, 'memo_error'))

    await markOffline(true, ['a'])
    await drainOutbox()
    expect(getOfflineSnapshot().status).toBe('error')
    expect(getOfflineSnapshot().pending).toBe(1)
    expect((await outboxOps())[0].quarantined).toBe(false)

    vi.mocked(api.markRead).mockResolvedValue({ marked: 1, unknown: 0 })
    await drainOutbox()
    expect(getOfflineSnapshot().status).toBe('idle')
    expect(await outboxOps()).toHaveLength(0)
  })
})

describe('Layer 4 — pull coordination', () => {
  it('defers the pull until the outbox drains', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const markGate = deferred<{ marked: number; unknown: number }>()
    vi.mocked(api.markRead).mockImplementation(() => markGate.promise)
    vi.mocked(api.pull).mockClear()

    await markOffline(true, ['a']) // drain in flight, blocked on the gate
    const pulling = pullSync()
    await settle()
    expect(api.pull).not.toHaveBeenCalled() // pending ops block the pull

    markGate.resolve({ marked: 1, unknown: 0 })
    await pulling
    await settle()
    expect(api.pull).toHaveBeenCalledTimes(1)
  })

  it('never clobbers entries enqueued mid-pull', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const pullGate = deferred<SyncPayload>()
    vi.mocked(api.pull).mockClear().mockImplementation(() => pullGate.promise)

    const pulling = pullSync()
    await settle()
    expect(api.pull).toHaveBeenCalledTimes(1) // pull in flight, outbox empty

    const markGate = deferred<{ marked: number; unknown: number }>()
    vi.mocked(api.markRead).mockImplementation(() => markGate.promise)
    void markOffline(true, ['a']) // enqueued mid-pull
    await settle()

    // stale server answer says 'a' is unread — the pending op must win
    pullGate.resolve(
      syncPayload({
        feeds: [feed({ total: 2, unread: 2 })],
        entries: [entry('a', { read: false }), entry('b')],
      }),
    )
    await pulling
    expect(replicaEntryDetail('a')?.read).toBe(true)

    markGate.resolve({ marked: 1, unknown: 0 })
    await settle()
  })

  it('skips invalidation and writes on zero-change pulls', async () => {
    const feeds = seededFeeds()
    const entries = seededEntries()
    await freshOffline(feeds, entries)
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({ feeds, entries, totals: { feeds: 1, entries: 2, unread: 2 } }),
    )
    const listener = vi.fn()
    setPullListener(listener)

    await pullSync()
    expect(listener).not.toHaveBeenCalled()
    expect(await sharedDb().getMeta('lastSyncAt')).toBe('2026-12-04T00:00:00.000Z')

    // the next pull carries the cursor (incremental slice)
    await pullSync()
    expect(api.pull).toHaveBeenLastCalledWith('2026-12-04T00:00:00.000Z')
  })

  it('merges changed rows and fires invalidation once per pull', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({
        feeds: [feed({ total: 3, unread: 2 })],
        entries: [{ ...entry('a', { read: true }) }, entry('b'), entry('c')],
      }),
    )
    const listener = vi.fn()
    setPullListener(listener)

    await pullSync()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(replicaEntryDetail('c')).not.toBeNull()
    expect(replicaFeedsPayload().totals).toMatchObject({ entries: 3, unread: 2 })

    // the changed rows (only) landed in the store
    const rows = await outboxEntries()
    expect(rows.find((r) => r.id === 'c')?.uuid).toBe('c')
    expect(rows.find((r) => r.id === 'b')?.read).toBe(false)
  })

  it('prunes rows the server dropped on a full (reset) snapshot', async () => {
    await freshOffline(seededFeeds(), [entry('a'), entry('b'), entry('gone')])
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({ reset: true, feeds: seededFeeds(), entries: seededEntries() }),
    )
    await pullSync()
    expect(replicaEntryDetail('gone')).toBeNull()
    expect(replicaEntryDetail('a')).not.toBeNull()
  })

  it('never wipes the replica on a failed or booting pull', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.pull).mockRejectedValue(new ApiError('booting', 503, 'booting'))
    await pullSync()
    expect(replicaEntries({ limit: 100, offset: 0 }).total).toBe(2)
    expect(replicaFeedsPayload().feeds).toHaveLength(1)
  })

  it('treats a booting 503 pull quietly (no sync-error chip)', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.pull).mockRejectedValueOnce(new ApiError('booting', 503, 'booting'))
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('idle') // quiet — server is just booting

    // a real failure still surfaces the error chip
    vi.mocked(api.pull).mockRejectedValueOnce(new ApiError('tunnel down', 502, 'memo_error'))
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('error')
  })
})

describe('cross-device read-state sync (M1)', () => {
  it('applies readChanges to the replica, IDB rows, and unread counts', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const listener = vi.fn()
    setPullListener(listener)
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({
        feeds: [feed({ total: 2, unread: 1 })],
        totals: { feeds: 1, entries: 2, unread: 1 },
        entries: [entry('a'), entry('b')], // no content changes in this slice
        readChanges: [{ uuid: 'b', read: true }], // device A marked b read
        serverTime: '2026-12-04T12:00:00.000Z',
      }),
    )

    await pullSync()
    expect(replicaEntryDetail('b')?.read).toBe(true)
    expect(replicaEntryDetail('a')?.read).toBe(false)
    expect(replicaFeedsPayload().totals).toMatchObject({ entries: 2, unread: 1 })
    expect(listener).toHaveBeenCalledTimes(1) // a read-flag flip invalidates
    const rows = await outboxEntries()
    expect(rows.find((r) => r.id === 'b')?.read).toBe(true) // dirty row landed in IDB
  })

  it('stores syncCursor (not raw serverTime) as the next pull cursor', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({
        feeds: seededFeeds(),
        entries: seededEntries(),
        serverTime: '2026-12-04T12:00:00.000Z',
        syncCursor: '2026-12-04T11:59:59.000Z', // captured before the slice
      }),
    )
    await pullSync()
    expect(await sharedDb().getMeta('lastSyncAt')).toBe('2026-12-04T11:59:59.000Z')
  })

  it('protects readChanges for pending ops too (no clobber, no cursor advance)', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await sharedDb().setMeta('lastSyncAt', '2026-12-03T00:00:00.000Z')
    const pullGate = deferred<SyncPayload>()
    vi.mocked(api.pull).mockClear().mockImplementation(() => pullGate.promise)

    const pulling = pullSync()
    await settle()
    const markGate = deferred<{ marked: number; unknown: number }>()
    vi.mocked(api.markRead).mockImplementation(() => markGate.promise)
    void markOffline(true, ['a']) // enqueued mid-pull — server state is stale for 'a'
    await settle()

    pullGate.resolve(
      syncPayload({
        feeds: [feed({ total: 2, unread: 2 })], // stale server counts (knows nothing of the op)
        entries: [entry('a', { read: false })], // 'a' withheld for the pending op
        readChanges: [{ uuid: 'b', read: true }], // 'b' is not pending — applies
        serverTime: '2026-12-04T12:00:00.000Z',
      }),
    )
    await pulling

    expect(replicaEntryDetail('a')?.read).toBe(true) // optimistic state survives
    expect(replicaEntryDetail('b')?.read).toBe(true) // cross-device change applied
    // recounted locally: the server's stale counts said 2 unread, but both
    // entries are read in the replica (a via the pending op, b via readChanges)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 2, unread: 0 })
    // S1: a skipped row holds the cursor at the pre-pull instant
    expect(await sharedDb().getMeta('lastSyncAt')).toBe('2026-12-03T00:00:00.000Z')

    // the held cursor makes the next pull re-fetch the withheld window
    markGate.resolve({ marked: 1, unknown: 0 })
    await settle()
    vi.mocked(api.pull).mockClear().mockResolvedValue(
      syncPayload({ feeds: seededFeeds(), entries: seededEntries() }),
    )
    await pullSync()
    expect(api.pull).toHaveBeenLastCalledWith('2026-12-03T00:00:00.000Z')
  })
})

describe('quarantine → cursor reset → full resync (S1)', () => {
  it('clears the sync cursor when an op is quarantined', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await sharedDb().setMeta('lastSyncAt', '2026-12-03T00:00:00.000Z')
    vi.mocked(api.markRead).mockRejectedValue(new ApiError('gone', 404, 'not_found'))
    await markOffline(true, ['a'])
    await drainOutbox()
    expect(getOfflineSnapshot().quarantined).toBe(1)
    expect(await sharedDb().getMeta('lastSyncAt')).toBeUndefined()
  })

  it('dismissQuarantine clears the cursor too, forcing a full resync pull', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.markRead).mockRejectedValue(new ApiError('gone', 404, 'not_found'))
    await markOffline(true, ['a'])
    await drainOutbox()
    await sharedDb().setMeta('lastSyncAt', '2026-12-04T00:00:00.000Z') // a pull happened meanwhile
    await dismissQuarantine()
    expect(await sharedDb().getMeta('lastSyncAt')).toBeUndefined()

    vi.mocked(api.pull).mockClear().mockResolvedValue(
      syncPayload({ feeds: seededFeeds(), entries: seededEntries() }),
    )
    await pullSync()
    expect(api.pull).toHaveBeenLastCalledWith(undefined) // full snapshot, converges 100%
  })
})

describe('boot resilience (S4) + test hygiene', () => {
  it('retries boot after a transient storage failure instead of wedging', async () => {
    hoisted.failNextOpen = true
    await expect(initOffline()).rejects.toThrow('idb wedged')
    // the rejected readyPromise was discarded — the next call boots fresh
    await initOffline()
    expect(getOfflineSnapshot().hydrated).toBe(true)
    expect(replicaEntryDetail('a')).toBeNull() // nothing seeded — clean boot, not a stale half-state
  })

  it('clears the 60s pull interval on test reset', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    await __resetOfflineForTests()
    expect(clearSpy).toHaveBeenCalled()
    clearSpy.mockRestore()
  })
})

describe('Layer 5 — auth-expired pause + recovery', () => {
  it('pauses sync on a dead Access session without redirecting', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    // dead-session fetch signature + opaque /health probe
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 0, type: 'opaqueredirect' })))
    vi.mocked(api.markRead).mockRejectedValue(new TypeError('Failed to fetch'))

    await markOffline(true, ['a'])
    await drainOutbox()
    expect(getOfflineSnapshot().status).toBe('auth-expired')

    // the op stays queued; offline reading is unaffected
    expect(await outboxOps()).toHaveLength(1)
    expect(replicaEntryDetail('a')?.read).toBe(true)

    // pulls stay paused while the session is dead
    vi.mocked(api.pull).mockClear()
    await pullSync()
    expect(api.pull).not.toHaveBeenCalled()
  })

  it('recovers via the throttled /health re-probe and flushes the outbox', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    let healthy = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        healthy ? { status: 200, type: 'default' } : { status: 0, type: 'opaqueredirect' },
      ),
    )
    vi.mocked(api.markRead).mockRejectedValue(new TypeError('Failed to fetch'))
    await markOffline(true, ['a'])
    await drainOutbox()
    expect(getOfflineSnapshot().status).toBe('auth-expired')

    // sign-in happened in another tab; focus/visibility triggers the re-probe
    healthy = true
    vi.mocked(api.markRead).mockResolvedValue({ marked: 1, unknown: 0 })
    vi.mocked(api.pull).mockResolvedValue(
      syncPayload({ feeds: seededFeeds(), entries: seededEntries(), totals: { feeds: 1, entries: 2, unread: 1 } }),
    )
    vi.mocked(api.pull).mockClear()
    window.dispatchEvent(new Event('focus'))
    await settle(8)

    expect(getOfflineSnapshot().status).toBe('idle')
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().pending).toBe(0)
    expect(api.pull).toHaveBeenCalledTimes(1) // sync resumes after recovery
  })

  it('notifyAuthExpired pauses pulls from the api-layer signal', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    notifyAuthExpired()
    expect(getOfflineSnapshot().status).toBe('auth-expired')
    vi.mocked(api.pull).mockClear()
    await pullSync()
    expect(api.pull).not.toHaveBeenCalled()
  })
})

/** Entry rows straight from the store (drained-write assertions). */
function outboxEntries() {
  return (sharedDb() as unknown as import('../src/lib/offline-db.js').OfflineBackend).getAllEntries()
}
