/** Shared seeding/reset helpers for offline-first tests (jsdom: the memory
 *  backend backs the module, so "IDB state" assertions go through the live
 *  backend accessor). */
import { __dbForTests, __resetOfflineForTests, __seedOfflineForTests, initOffline } from '../src/lib/offline.js'
import type { SyncPayload } from '../src/lib/api.js'
import type { StoredEntry, StoredFeed } from '../src/lib/offline-db.js'

/** jsdom's navigator.onLine is a prototype accessor; shadow it with an own
 *  property so the orchestrator's online checks see the test value. */
export function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    value: online,
    configurable: true,
    writable: true,
  })
}

export const TEST_FEED_XML = 'https://x/feed.xml'

export function feed(overrides: Partial<StoredFeed> = {}): StoredFeed {
  return {
    id: TEST_FEED_XML,
    uuid: 'feed-uuid',
    xmlUrl: TEST_FEED_XML,
    title: 'X',
    htmlUrl: null,
    categories: [],
    total: 0,
    unread: 0,
    ...overrides,
  }
}

export function entry(uuid: string, overrides: Partial<StoredEntry> = {}): StoredEntry {
  return {
    id: uuid,
    uuid,
    feed: TEST_FEED_XML,
    feedTitle: 'X',
    entryId: `id-${uuid}`,
    title: uuid,
    link: null,
    published: null,
    author: null,
    snippet: '',
    // equal timestamps keep the sort stable → seed order is list order
    canonicalAt: '2026-12-01T00:00:00.000Z',
    description: `<p>body of ${uuid}</p>`,
    contentType: 'text/html',
    read: false,
    ...overrides,
  }
}

/** Reset module state, boot the orchestrator, and seed replica + store. */
export async function freshOffline(feeds: StoredFeed[] = [], entries: StoredEntry[] = []): Promise<void> {
  await __resetOfflineForTests()
  setOnline(true)
  await initOffline()
  await __seedOfflineForTests(feeds, entries)
  await settle() // let the boot drain+pull chain finish before tests start
}

/** Let microtask/timer chains settle (drain loops, emit cascades). */
export async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0))
}

export function deferred<T>(): { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void } {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A well-formed sync payload builder for pull tests. */
export function syncPayload(overrides: Partial<SyncPayload> = {}): SyncPayload {
  return {
    version: 'test',
    serverTime: '2026-12-04T00:00:00.000Z',
    reset: false,
    feeds: [],
    totals: { feeds: 0, entries: 0, unread: 0 },
    entries: [],
    ...overrides,
  }
}
