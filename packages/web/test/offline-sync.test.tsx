/** Offline-first integration tests — replica hydration, local-commit marks,
 *  crash-leftover replay, cross-tab mirroring, probe-guarded /mg top-up
 *  pulls with the high-water stop rule, and the auth-expired pause + login
 *  resume (Layers 2–5). The api module is mocked at the boundary and the
 *  IDB backend is swapped for a shared in-memory instance so cold-boot
 *  hydration from persisted state is genuinely testable; the session probe
 *  rides the global fetch stub. */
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
      factProbe: vi.fn(),
      queryFacts: vi.fn(),
      searchFactUuids: vi.fn(),
      introspect: vi.fn(),
      login: vi.fn(),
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

import { ApiError, api } from '../src/lib/api.js'
import type { FactQueryPage } from '../src/lib/api.js'
import {
  __dbForTests,
  __resetOfflineForTests,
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
  resumeAfterLogin,
  setPullListener,
} from '../src/lib/offline.js'
import type { MemoryBackend, OfflineBackend, StoredOp } from '../src/lib/offline-db.js'
import {
  deferred,
  entry,
  entryFact,
  feed,
  freshOffline,
  page,
  probe,
  settle,
  setOnline,
  subscriptionFact,
  walkPages,
  TEST_FEED_XML,
} from './offline-helpers.js'

const sharedDb = () => hoisted.shared as unknown as MemoryBackend

const seededFeeds = () => [feed({ total: 2, unread: 2 })]
const seededEntries = () => [entry('a'), entry('b')]

function outboxOps() {
  return (sharedDb() as unknown as OfflineBackend).getAllOps()
}

function enqueueRawOp(op: Omit<StoredOp, 'seq'>) {
  return (sharedDb() as unknown as OfflineBackend).enqueueOp(op)
}

/** Probe answers for both fact types. */
function mockProbes(subscription: { total: number; newestUuid: string | null }, entries: { total: number; newestUuid: string | null }) {
  vi.mocked(api.factProbe).mockImplementation(async (type) => (type === 'Subscription' ? subscription : entries))
}

/** Walk pages per type: subs pages for 'Subscription', entry pages for 'Entry'. */
function mockWalk(subs: FactQueryPage[], entries: FactQueryPage[]) {
  vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) =>
    type === 'Subscription' ? walkPages(subs)(type, onPage) : walkPages(entries)(type, onPage),
  )
}

/** Stamp constants for walk rows (newest last-built, but rows are passed
 *  newest-first explicitly). */
const T1 = '2026-12-05T00:00:01.000Z'
const T2 = '2026-12-05T00:00:02.000Z'
const T3 = '2026-12-05T00:00:03.000Z'
const T4 = '2026-12-05T00:00:04.000Z'
const T6 = '2026-12-05T00:00:06.000Z'

/** A minimal BroadcastChannel double so cross-tab mirroring is testable in
 *  jsdom (which has no BroadcastChannel); messages fan out to every other
 *  live instance, exactly like the browser primitive. */
class FakeChannel {
  static all: FakeChannel[] = []
  onmessage: ((ev: { data: unknown }) => void) | null = null
  constructor(public name: string) {
    FakeChannel.all.push(this)
  }
  postMessage(data: unknown): void {
    for (const c of [...FakeChannel.all]) if (c !== this) c.onmessage?.({ data })
  }
  close(): void {
    FakeChannel.all = FakeChannel.all.filter((c) => c !== this)
  }
}

beforeEach(async () => {
  // session probes fail as network errors by default (outage, not session death)
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  FakeChannel.all = []
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  hoisted.failNextOpen = false
  await sharedDb().__clearForTests()
  await __resetOfflineForTests()
  setOnline(true)
  vi.mocked(api.factProbe).mockReset().mockRejectedValue(new TypeError('offline in tests'))
  vi.mocked(api.queryFacts).mockReset().mockRejectedValue(new TypeError('offline in tests'))
  vi.mocked(api.searchFactUuids).mockReset().mockResolvedValue([])
  vi.mocked(api.introspect).mockReset()
  vi.mocked(api.login).mockReset()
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

  it('cold-boots offline straight from the store, replaying crash leftovers', async () => {
    await freshOffline(seededFeeds(), [{ ...entry('a'), read: true }, entry('b')])
    // a crash happened after this enqueue but before its apply
    await enqueueRawOp({ opId: 'crash-1', kind: 'read', uuids: ['b'], enqueuedAt: 't', attempts: 0, quarantined: false })

    // simulate a hard reload: module state resets, the backend persists
    await __resetOfflineForTests()
    setOnline(false)
    await initOffline()
    await settle()

    expect(getOfflineSnapshot().hydrated).toBe(true)
    expect(getOfflineSnapshot().status).toBe('offline')
    expect(replicaFeedsPayload().totals).toMatchObject({ feeds: 1, entries: 2, unread: 0 }) // the leftover replayed even offline
    expect(replicaEntryDetail('b')?.description).toContain('body of b')
    expect(replicaEntryDetail('b')?.read).toBe(true)
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().pending).toBe(0)
  })

  it('serves unread filters and replica search offline', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await markOffline(true, ['a'])

    expect(replicaEntries({ unread: true, limit: 100, offset: 0 }).entries.map((e) => e.uuid)).toEqual(['b'])
    expect(replicaEntries({ feed: TEST_FEED_XML, limit: 100, offset: 0 }).total).toBe(2)
    expect(replicaEntries({ feed: 'https://other/feed', limit: 100, offset: 0 }).total).toBe(0)

    const hits = replicaSearch('body of b')
    expect(hits.query).toBe('body of b')
    expect(hits.entries.map((e) => e.uuid)).toEqual(['b'])
  })
})

describe('Layer 3 — marks commit locally', () => {
  it('marks read with no network call, even offline, and the flags persist', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.factProbe).mockClear()
    vi.mocked(api.queryFacts).mockClear()
    setOnline(false)
    window.dispatchEvent(new Event('offline')) // the chip flips with the browser

    const putEntries = vi.spyOn(sharedDb(), 'putEntries')
    await markOffline(true, ['a'])

    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 2, unread: 1 })
    // dirty-only: exactly one entry row written
    expect(putEntries).toHaveBeenCalledTimes(1)
    expect(putEntries.mock.calls[0]?.[0].map((e) => e.id)).toEqual(['a'])
    // nothing left the device: no probes, no walk, no outbox row, no pending
    expect(api.factProbe).not.toHaveBeenCalled()
    expect(api.queryFacts).not.toHaveBeenCalled()
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().pending).toBe(0)
    expect(getOfflineSnapshot().status).toBe('offline')

    // flags survive a reload with the network still down
    await __resetOfflineForTests()
    setOnline(false)
    window.dispatchEvent(new Event('offline'))
    await initOffline()
    await settle() // let the boot replay+pull chain finish before the test ends
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(getOfflineSnapshot().status).toBe('offline')
    putEntries.mockRestore() // don't leak call history into later re-spies
  })

  it('mark-unread restores counts and commits locally too', async () => {
    await freshOffline([feed({ total: 1, unread: 0 })], [{ ...entry('a'), read: true }])
    setOnline(false)
    await markOffline(false, ['a'])

    expect(replicaEntryDetail('a')?.read).toBe(false)
    expect(replicaFeedsPayload().feeds[0].unread).toBe(1)
    expect(await outboxOps()).toHaveLength(0)
  })

  it('an enqueue failure never touches the replica and rejects', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const db = __dbForTests() as OfflineBackend
    const enqueueSpy = vi.spyOn(db, 'enqueueOp').mockRejectedValueOnce(new Error('idb full'))

    await expect(markOffline(true, ['a'])).rejects.toThrow('idb full')
    expect(replicaEntryDetail('a')?.read).toBe(false)
    expect(await outboxOps()).toHaveLength(0)
    enqueueSpy.mockRestore()
  })

  it('replays a crash leftover at boot (the process died between enqueue and apply)', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await enqueueRawOp({ opId: 'crash-2', kind: 'read', uuids: ['a'], enqueuedAt: 't', attempts: 0, quarantined: false })
    await __resetOfflineForTests()
    await initOffline()
    await settle()

    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().pending).toBe(0)
  })

  it('replays legacy quarantined rows (parked by the old server drain)', async () => {
    await freshOffline(seededFeeds(), [{ ...entry('a'), read: true }, entry('b')])
    await enqueueRawOp({
      opId: 'old-1',
      kind: 'unread',
      uuids: ['a'],
      enqueuedAt: 't',
      attempts: 3,
      quarantined: true,
      error: '4xx from the retired server drain',
    })
    await __resetOfflineForTests()
    await initOffline()
    await settle()

    expect(replicaEntryDetail('a')?.read).toBe(false) // the parked unread replayed
    expect(await outboxOps()).toHaveLength(0)
  })

  it('a replay storage failure leaves the op and surfaces the sync error', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await enqueueRawOp({ opId: 'crash-3', kind: 'read', uuids: ['a'], enqueuedAt: 't', attempts: 0, quarantined: false })
    const putEntries = vi.spyOn(sharedDb(), 'putEntries').mockRejectedValueOnce(new Error('idb wedged'))

    await drainOutbox()
    expect(getOfflineSnapshot().status).toBe('error')
    expect(await outboxOps()).toHaveLength(1)
    // the optimistic flip stands in memory even though the store write failed
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect((await sharedDb().getAllEntries()).find((r) => r.id === 'a')?.read).toBe(false)

    putEntries.mockRestore()
    await drainOutbox() // the next trigger retries once storage recovers
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect((await sharedDb().getAllEntries()).find((r) => r.id === 'a')?.read).toBe(true)
    expect(await outboxOps()).toHaveLength(0)
    expect(getOfflineSnapshot().status).toBe('error') // stays until a pull resolves it
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'b'))
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('idle')
  })
})

describe('same-device cross-tab read flags', () => {
  it('broadcasts a local commit and mirrors a sibling tab into memory (no IDB write)', async () => {
    await freshOffline(seededFeeds(), seededEntries())

    // send side: the module's own channel (attached at boot) announces marks
    const received: Array<{ kind?: string; read?: boolean; uuids?: string[] }> = []
    const sibling = new FakeChannel('readly-read-state')
    sibling.onmessage = (ev) => received.push(ev.data as { kind?: string; read?: boolean; uuids?: string[] })
    await markOffline(true, ['a'])
    expect(received).toEqual([{ kind: 'read-state', read: true, uuids: ['a'] }])
    sibling.close()

    // receive side: a sibling tab committed 'b' read (it wrote its IDB) —
    // this tab mirrors the flags into memory and recounts, without writing
    const putEntries = vi.spyOn(sharedDb(), 'putEntries')
    const listener = vi.fn()
    setPullListener(listener)
    const mirror = new FakeChannel('readly-read-state')
    mirror.postMessage({ read: true, uuids: ['b'] })
    await settle()

    expect(replicaEntryDetail('b')?.read).toBe(true)
    expect(replicaEntryDetail('a')?.read).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 2, unread: 0 })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(putEntries).not.toHaveBeenCalled() // memory-only: the sender owns IDB
    mirror.close()
  })

  it('ignores malformed and no-op mirror messages', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    const listener = vi.fn()
    setPullListener(listener)
    const mirror = new FakeChannel('readly-read-state')
    mirror.postMessage({ nope: true })
    mirror.postMessage({ read: 'yes', uuids: ['a'] })
    mirror.postMessage({ read: false, uuids: ['not-in-replica'] })
    mirror.postMessage({ read: false, uuids: ['a'] }) // already unread — no-op
    await settle()
    expect(listener).not.toHaveBeenCalled()
    expect(replicaEntryDetail('a')?.read).toBe(false)
    mirror.close()
  })

  it('a sibling data-changed ping forces a walk the same probe would short-circuit', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('b')])
    // the sibling tab walked first: its absorbed row AND both markers live
    // in the SHARED store, so this tab's probes read "same" — without the
    // ping this tab would short-circuit forever and never see the new row
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(3, 'c'))
    await sharedDb().setMeta('entryHighWater', T3)
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'c'))
    mockWalk([page([subscriptionFact()], 1)], [page([entryFact('c', { realizedAt: T3 })], 3)])

    await pullSync()
    expect(api.queryFacts).not.toHaveBeenCalled() // probe-equal pull short-circuited

    const listener = vi.fn()
    setPullListener(listener)
    const mirror = new FakeChannel('readly-read-state')
    mirror.postMessage({ kind: 'data-changed' }) // the sibling's pull announces itself
    await settle()

    expect(getOfflineSnapshot().status).toBe('idle')
    expect(vi.mocked(api.queryFacts).mock.calls.length).toBeGreaterThan(0) // forced past the short-circuit
    expect(replicaEntryDetail('c')).not.toBeNull() // the sibling's row is now local too
    expect((await sharedDb().getAllEntries()).some((r) => r.id === 'c')).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 3, unread: 3 })
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(3, 'c'))
    // the forced walk still respected the high-water stop rule (row at the
    // mark) and re-stamped the same markers
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T3)
    expect(listener).toHaveBeenCalledTimes(1)
    mirror.close()
  })
})

describe('pull — probe-guarded top-up walk', () => {
  it('unchanged probes mean no walk, no writes, no emit', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'b'))

    const putEntries = vi.spyOn(sharedDb(), 'putEntries').mockClear() // drop history from earlier suites' spies
    const putFeeds = vi.spyOn(sharedDb(), 'putFeeds').mockClear()
    const deleteFeeds = vi.spyOn(sharedDb(), 'deleteFeeds').mockClear()
    const listener = vi.fn()
    setPullListener(listener)

    await pullSync()
    expect(api.queryFacts).not.toHaveBeenCalled()
    expect(putEntries).not.toHaveBeenCalled()
    expect(putFeeds).not.toHaveBeenCalled()
    expect(deleteFeeds).not.toHaveBeenCalled()
    expect(listener).not.toHaveBeenCalled()
    expect(getOfflineSnapshot().status).toBe('idle')
  })

  it('replaces feeds wholesale and recounts totals from the replica', async () => {
    await freshOffline(
      [feed(), feed({ id: 'https://z/feed.xml', uuid: 'z-uuid', xmlUrl: 'https://z/feed.xml', title: 'Z' })],
      [{ ...entry('a'), read: true }, entry('b')],
    )
    await sharedDb().setMeta('feedProbe', probe(2, 'z-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b')) // entries unchanged
    mockProbes(probe(1, 'feed-uuid-2'), probe(2, 'b'))
    // the walk returns ONLY feed X — re-created (new uuid, new title), and Z
    // has vanished (dropped subscriptions amend to nothing)
    mockWalk([page([subscriptionFact('feed-uuid-2', TEST_FEED_XML, 'Y')], 1)], [])

    const listener = vi.fn()
    setPullListener(listener)
    await pullSync()

    const payload = replicaFeedsPayload()
    expect(payload.feeds.map((f) => f.xmlUrl)).toEqual([TEST_FEED_XML]) // wholesale replace: Z is gone
    expect(payload.feeds[0]).toMatchObject({ uuid: 'feed-uuid-2', title: 'Y', total: 2, unread: 1 }) // local counts
    expect(payload.totals).toMatchObject({ feeds: 1, entries: 2, unread: 1 })
    expect(listener).toHaveBeenCalledTimes(1)
    // the vanished subscription is deleted from the store too — a cold boot
    // must not resurrect it
    expect((await sharedDb().getAllFeeds()).map((f) => f.xmlUrl)).toEqual([TEST_FEED_XML])
  })

  it('absorbs new entries unread, keeps local read flags on known rows, persists probe + high-water', async () => {
    await freshOffline([feed({ total: 2, unread: 1 })], [{ ...entry('a'), read: true }, entry('b')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid')) // feeds unchanged this pull
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'c'))
    // newest-first: c (new), a (known, read:true locally), b (known)
    mockWalk([], [page([entryFact('c', { realizedAt: T3 }), entryFact('a', { realizedAt: T1 }), entryFact('b', { realizedAt: T2 })], 3)])

    const listener = vi.fn()
    setPullListener(listener)
    await pullSync()

    expect(replicaEntryDetail('c')).toMatchObject({ read: false, title: 'c', snippet: 'body of c', canonicalAt: T3 })
    expect(replicaEntryDetail('a')?.read).toBe(true) // local flag stands
    expect(replicaEntryDetail('b')?.read).toBe(false)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 3, unread: 2 }) // recounted locally
    expect(listener).toHaveBeenCalledTimes(1)
    // completed walk stamps both markers
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(3, 'c'))
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T3) // newest row seen
    const rows = await sharedDb().getAllEntries()
    expect(rows.find((r) => r.id === 'c')?.read).toBe(false) // dirty-only IDB write
  })

  it('inherits the local read flag when a re-created fact carries the same identity chain', async () => {
    await freshOffline([feed({ total: 1, unread: 0 })], [{ ...entry('old'), read: true }])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid')) // feeds unchanged this pull
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'recreated'))
    mockWalk([], [page([entryFact('recreated', { entryId: 'id-old', realizedAt: T2 })], 2)])

    await pullSync()
    expect(replicaEntryDetail('recreated')?.read).toBe(true) // must not resurface unread
    expect(replicaEntryDetail('old')?.read).toBe(true) // untouched
  })

  it('a completed walk stops at the high-water mark and still persists the probe', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('t4'), entry('t3')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid')) // feeds unchanged this pull
    await sharedDb().setMeta('entryHighWater', T4) // a previous complete walk saw up to T4
    await sharedDb().setMeta('entryProbe', probe(2, 't4'))
    mockProbes(probe(1, 'feed-uuid'), probe(3, 't6'))
    // page 1: the new row above the mark + the equal-to-mark known row;
    // page 2: a NEW uuid realized strictly below the mark — the stop rule
    // must end the walk on it (strictly-older ⇒ everything below is covered)
    const page1 = page([entryFact('t6', { realizedAt: T6 }), entryFact('t4', { realizedAt: T4 })], 3)
    const page2 = page([entryFact('t3new', { realizedAt: T3 })], 3)
    let page2Completed = false
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') {
        await onPage(page([subscriptionFact()], 1))
        return 1
      }
      for (const p of [page1, page2]) {
        if (onPage(p) === false) return 3
        page2Completed = p === page2
      }
      return 3
    })

    await pullSync()
    expect(replicaEntryDetail('t6')).not.toBeNull() // above the mark: absorbed
    expect(replicaEntryDetail('t3new')).toBeNull() // strictly below: never absorbed
    expect(page2Completed).toBe(false) // the stop rule ended the walk mid-page
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T6)
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(3, 't6')) // stop-rule walks count as complete
  })

  it('an interrupted walk persists neither marker, and the next walk still reaches the deeper rows', async () => {
    await freshOffline([feed({ total: 1, unread: 1 })], [entry('a')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(1, 'a'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'a')) // total moved: a new row landed deeper

    // pull 1: page 1 is all-known, then the walk dies mid-flight
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') return 2
      await onPage(page([entryFact('a', { realizedAt: T2 })], 2))
      throw new TypeError('mid-walk death')
    })
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('error')
    // nothing persisted — the next pull must walk again
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(1, 'a'))
    expect(await sharedDb().getMeta('entryHighWater')).toBeUndefined()

    // pull 2: both pages served — the deeper new row is reached
    mockWalk(
      [page([subscriptionFact()], 1)],
      [page([entryFact('a', { realizedAt: T2 })], 2), page([entryFact('deep', { realizedAt: T1 })], 2)],
    )
    await pullSync()
    expect(replicaEntryDetail('deep')).not.toBeNull()
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(2, 'a'))
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T2) // newest row seen, not the deep one
  })

  it('an interrupted walk still persists the rows it absorbed (flush runs in finally)', async () => {
    await freshOffline([feed({ total: 1, unread: 1 })], [entry('a')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(1, 'a'))
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'c')) // probe moved — walk starts
    // page 1 absorbs TWO new rows, then the page-2 fetch dies mid-walk
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') return 3
      await onPage(page([entryFact('c', { realizedAt: T3 }), entryFact('d', { realizedAt: T2 })], 3))
      throw new TypeError('mid-walk death')
    })

    await pullSync()
    expect(getOfflineSnapshot().status).toBe('error')
    // the flush ran despite the throw: both absorbed rows are durable, and
    // the affected feed was recounted — the old flush-after-await skipped
    // all of this, and the retry walk then stamped the probe over memory-
    // only rows that a reload wiped
    const rows = await sharedDb().getAllEntries()
    expect(rows.find((r) => r.id === 'c')).toMatchObject({ read: false })
    expect(rows.find((r) => r.id === 'd')).toMatchObject({ read: false })
    expect((await sharedDb().getAllFeeds())[0]).toMatchObject({ total: 3, unread: 3 })
    expect(await sharedDb().getMeta('entryHighWater')).toBeUndefined() // not completed — no stamp
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(1, 'a'))

    // the retry walk sees the rows as known, completes, and stamps the probe
    mockWalk(
      [page([subscriptionFact()], 3)],
      [page([entryFact('c', { realizedAt: T3 }), entryFact('d', { realizedAt: T2 })], 3)],
    )
    await pullSync()
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(3, 'c'))
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T3)

    // reload: the rows survive because they came from IDB, not the old
    // walk's memory
    await __resetOfflineForTests()
    await initOffline()
    await settle()
    expect(replicaEntryDetail('c')).not.toBeNull()
    expect(replicaEntryDetail('d')).not.toBeNull()
    expect(replicaFeedsPayload().totals).toMatchObject({ feeds: 1, entries: 3 })
  })

  it('the walk-end flush rebuilds from the live replica — a mid-walk mark is not reverted', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('b')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'c'))
    const gate = deferred<void>()
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') return 3
      await onPage(page([entryFact('c', { realizedAt: T3 })], 3)) // c absorbed into the replica
      await gate.promise // hold the walk before page 2 resolves
      await onPage(page([entryFact('a', { realizedAt: T1 })], 3))
      return 3
    })

    const pulling = pullSync()
    await settle() // page 1 absorbed; the walk is parked on the gate
    await markOffline(true, ['c']) // flips c in the replica AND persists it read:true
    gate.resolve()
    await pulling

    // the flush rebuilt the write set from the LIVE replica — c's fresher
    // object (read:true) went to IDB, not the stale absorb-time capture
    expect(replicaEntryDetail('c')?.read).toBe(true)
    expect((await sharedDb().getAllEntries()).find((r) => r.id === 'c')?.read).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 3, unread: 2 }) // c read, a+b unread
  })

  it('a deletion-shaped probe move never rewinds the high-water mark', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('b')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryHighWater', T2) // a previous complete walk saw up to b@T2
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    // the platform DELETED the newest row: total dropped AND the newest uuid
    // moved back — the probe moved, but stamping the walk head would rewind
    // the mark behind already-covered rows
    mockProbes(probe(1, 'feed-uuid'), probe(1, 'a'))
    mockWalk([], [page([entryFact('a', { realizedAt: T1 })], 1)])

    await pullSync()
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(1, 'a')) // completed walk stamps the probe
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T2) // never rewinds
    expect(getOfflineSnapshot().status).toBe('idle')
  })

  it('a row without a usable realized_at is absorbed, not treated as past the mark', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('b')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryHighWater', T2)
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    // a NEW row with no realized_at (ts=0): the platform orders NULLs last
    // in a DESC query, so it is the tail — the stop rule must absorb it, not
    // end the walk on it
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'b'))
    mockWalk([], [page([entryFact('b', { realizedAt: T2 }), { ...entryFact('tail'), realized_at: null }], 3)])

    await pullSync()
    expect(replicaEntryDetail('tail')).not.toBeNull()
    expect((await sharedDb().getAllEntries()).some((r) => r.id === 'tail')).toBe(true)
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 3, unread: 3 })
    expect(await sharedDb().getMeta('entryHighWater')).toBe(T2) // the ts=0 tail never became the walk head
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(3, 'b'))
  })

  it('the first pull with no high-water mark walks to exhaustion', async () => {
    await freshOffline([feed()], [])
    const all = Array.from({ length: 237 }, (_, i) => entryFact(`f${i}`))
    const pages = [page(all.slice(0, 100), 237), page(all.slice(100, 200), 237), page(all.slice(200), 237)]
    mockProbes(probe(1, 'feed-uuid'), probe(237, 'f236'))
    let onPageCalls = 0
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') {
        await onPage(page([subscriptionFact()], 1))
        return 1
      }
      for (const p of pages) {
        onPageCalls++
        if (onPage(p) === false) break // a stop here would under-absorb
      }
      return 237
    })

    await pullSync()
    expect(onPageCalls).toBe(3) // every page consumed — no early stop
    expect(replicaEntries({ limit: 500, offset: 0 }).total).toBe(237)
    expect(await sharedDb().getMeta('entryProbe')).toEqual(probe(237, 'f236'))
  })

  it('a pull never prunes entries (append-only ingest)', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('gone')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    mockProbes(probe(1, 'feed-uuid'), probe(1, 'a')) // the platform now reports ONE entry
    mockWalk([], [page([entryFact('a', { realizedAt: T1 })], 1)])

    await pullSync()
    expect(replicaEntryDetail('gone')).not.toBeNull() // pulls only ever append
    expect(replicaEntries({ limit: 100, offset: 0 }).total).toBe(2)
  })

  it('never clobbers a mark enqueued mid-walk (known rows keep local flags)', async () => {
    await freshOffline([feed({ total: 2, unread: 2 })], [entry('a'), entry('b')])
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    mockProbes(probe(1, 'feed-uuid'), probe(3, 'c'))
    const walkGate = deferred<void>()
    vi.mocked(api.queryFacts).mockImplementation(async (type, onPage) => {
      if (type !== 'Entry') return 3
      await onPage(page([entryFact('a', { realizedAt: T1 }), entryFact('b', { realizedAt: T2 })], 3))
      await walkGate.promise // hold the walk mid-flight
      await onPage(page([entryFact('c', { realizedAt: T3 })], 3))
      return 3
    })

    const pulling = pullSync()
    await settle()
    await markOffline(true, ['a']) // enqueued mid-walk
    walkGate.resolve()
    await pulling

    expect(replicaEntryDetail('a')?.read).toBe(true) // the local mark stands
    expect(replicaEntryDetail('c')).not.toBeNull() // the walk still completed
    expect(replicaFeedsPayload().feeds[0]).toMatchObject({ total: 3, unread: 2 }) // a read, b+c unread
  })

  it('defers the pull while crash leftovers await replay (drain first)', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.factProbe).mockClear() // drop the boot pull's probe calls
    await enqueueRawOp({ opId: 'leftover', kind: 'read', uuids: ['a'], enqueuedAt: 't', attempts: 0, quarantined: false })
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'b'))
    mockWalk([], [])

    const gate = deferred<void>()
    const putEntries = vi.spyOn(sharedDb(), 'putEntries').mockImplementation(() => gate.promise)
    const pulling = pullSync()
    await settle()
    expect(api.factProbe).not.toHaveBeenCalled() // pending local state blocks the pull

    gate.resolve()
    await pulling
    await settle()
    expect(vi.mocked(api.factProbe).mock.calls.length).toBeGreaterThan(0) // sync resumed after the replay
    expect(await outboxOps()).toHaveLength(0)
    putEntries.mockRestore()
  })

  it('maps pull failures: auth pause on 401, error online, offline offline', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.factProbe).mockClear().mockRejectedValue(new TypeError('Failed to fetch'))
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('error')
    expect(replicaEntries({ limit: 100, offset: 0 }).total).toBe(2) // the replica is never wiped

    setOnline(false)
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('offline')
  })
})

describe('Layer 5 — auth-expired pause + login resume', () => {
  async function pauseOn401() {
    await freshOffline(seededFeeds(), seededEntries())
    vi.mocked(api.factProbe).mockClear().mockRejectedValue(new ApiError('sign in', 401, 'missing_auth'))
    await pullSync()
    expect(getOfflineSnapshot().status).toBe('auth-expired')
  }

  it('pauses on an explicit 401 pull and stays paused', async () => {
    await pauseOn401()
    expect(replicaEntries({ limit: 100, offset: 0 }).total).toBe(2) // offline reading unaffected
    const calls = vi.mocked(api.factProbe).mock.calls.length
    await pullSync()
    expect(vi.mocked(api.factProbe).mock.calls.length).toBe(calls) // no doomed probes while paused
  })

  it('resumeAfterLogin leaves the pause, replays leftovers, and pulls', async () => {
    await pauseOn401()
    await enqueueRawOp({ opId: 'leftover', kind: 'read', uuids: ['a'], enqueuedAt: 't', attempts: 0, quarantined: false })
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'b'))
    mockWalk([], [])

    await resumeAfterLogin()
    await settle()
    expect(getOfflineSnapshot().status).toBe('idle')
    expect(await outboxOps()).toHaveLength(0) // the leftover replayed
    expect(replicaEntryDetail('a')?.read).toBe(true)
  })

  it('the focus re-probe clears the pause once the session is alive again', async () => {
    await pauseOn401()
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, type: 'default' }))) // /auth/session says: alive
    await sharedDb().setMeta('feedProbe', probe(1, 'feed-uuid'))
    await sharedDb().setMeta('entryProbe', probe(2, 'b'))
    mockProbes(probe(1, 'feed-uuid'), probe(2, 'b'))
    mockWalk([], [])

    window.dispatchEvent(new Event('focus'))
    await settle(8)
    expect(getOfflineSnapshot().status).toBe('idle')
  })

  it('notifyAuthExpired pauses pulls from the api-layer signal', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    notifyAuthExpired()
    expect(getOfflineSnapshot().status).toBe('auth-expired')
    vi.mocked(api.factProbe).mockClear()
    await pullSync()
    expect(api.factProbe).not.toHaveBeenCalled()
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

  it('closes the broadcast channel on test reset', async () => {
    await freshOffline(seededFeeds(), seededEntries())
    expect(FakeChannel.all.length).toBe(1) // the module's own channel
    await __resetOfflineForTests()
    expect(FakeChannel.all.length).toBe(0)
  })
})
