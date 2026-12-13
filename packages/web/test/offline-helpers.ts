/** Shared seeding/reset helpers for offline-first tests (jsdom: the memory
 *  backend backs the module, so "IDB state" assertions go through the live
 *  backend accessor). Fact-row builders mirror the platform `/mg` wire rows
 *  the pull walk absorbs. */
import { __dbForTests, __resetOfflineForTests, __seedOfflineForTests, initOffline } from '../src/lib/offline.js'
import type { FactQueryPage, MemoFactRow } from '../src/lib/api.js'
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

// --- platform fact rows (/mg wire shape) -------------------------------------

/** Sequential realized_at stamps — 1s apart, newest last, so a list built in
 *  order is already newest-first-reversed predictably. Explicit stamps win. */
let factSeq = 0
const FACT_BASE_MS = Date.parse('2026-12-05T00:00:00.000Z')
function nextRealizedAt(): string {
  factSeq += 1
  return new Date(FACT_BASE_MS + factSeq * 1_000).toISOString()
}

export interface EntryFactOverrides {
  feed?: string
  feedTitle?: string | null
  entryId?: string
  title?: string
  link?: string | null
  published?: string | null
  author?: string | null
  description?: string
  realizedAt?: string
  canonicalAt?: string | null
}

/** One Entry fact row, matching what the /mg query op returns (full body —
 *  there is no field projection). Defaults mirror the StoredEntry builder:
 *  entryId `id-<uuid>`, description `body of <uuid>`, feed TEST_FEED_XML. */
export function entryFact(uuid: string, o: EntryFactOverrides = {}): MemoFactRow {
  return {
    uuid,
    type: 'Entry',
    data: {
      entry_id: o.entryId ?? `id-${uuid}`,
      title: o.title ?? uuid,
      link: o.link ?? null,
      published: o.published ?? null,
      author: o.author ?? null,
      description: o.description ?? `<p>body of ${uuid}</p>`,
      content_type: 'text/html',
    },
    metadata: { feed: o.feed ?? TEST_FEED_XML, feed_title: o.feedTitle ?? 'X' },
    realized_at: o.realizedAt ?? nextRealizedAt(),
    canonical_at: o.canonicalAt ?? null,
  }
}

/** One Subscription fact row. */
export function subscriptionFact(uuid = 'feed-uuid', xmlUrl = TEST_FEED_XML, title = 'X'): MemoFactRow {
  return {
    uuid,
    type: 'Subscription',
    data: { xml_url: xmlUrl, title, html_url: null, categories: [] },
    metadata: null,
    realized_at: nextRealizedAt(),
    canonical_at: null,
  }
}

/** A query page as the wire carries it (rows newest-first, total = all). */
export function page(rows: MemoFactRow[], total?: number): FactQueryPage {
  return { results: rows, total: total ?? rows.length }
}

/** Probe value as api.factProbe returns it. */
export function probe(total: number, newestUuid: string | null): { total: number; newestUuid: string | null } {
  return { total, newestUuid }
}

/** An api.queryFacts mock implementation: hands each page to onPage in
 *  order; an Error element throws when reached (mid-walk interruption). The
 *  caller's onPage return value drives early stops exactly like the real
 *  client, so stop-rule behavior stays under test. */
export function walkPages(
  pages: Array<FactQueryPage | Error>,
): (type: string, onPage: (p: FactQueryPage) => boolean | void) => Promise<number> {
  return async (_type, onPage) => {
    let total = 0
    for (const p of pages) {
      if (p instanceof Error) throw p
      total = p.total
      if (onPage(p) === false) return total
    }
    return total
  }
}

/** Reset module state, boot the orchestrator, and seed replica + store. */
export async function freshOffline(feeds: StoredFeed[] = [], entries: StoredEntry[] = []): Promise<void> {
  await __resetOfflineForTests()
  factSeq = 0
  setOnline(true)
  await initOffline()
  await __seedOfflineForTests(feeds, entries)
  await settle() // let the boot replay+pull chain finish before tests start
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
