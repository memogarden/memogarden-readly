import { describe, expect, it } from 'vitest'
import { absorbedMsOf, EntryCache, entryKey, snippetFrom, syncTimestampOf, type ReadlyEntry } from '../src/cache.js'
import type { MemoFactRow, MemoSource, QueryPage } from '../src/memo.js'

function entryRow(overrides: Partial<MemoFactRow> & { uuid: string }): MemoFactRow {
  return {
    type: 'Entry',
    data: {
      entry_id: `https://example.org/${overrides.uuid}`,
      title: `Entry ${overrides.uuid}`,
      link: `https://example.org/${overrides.uuid}`,
      published: '2026-11-15T10:00:00+00:00',
      description: '<p>Body text</p>',
      content_type: 'text/html',
    },
    metadata: { source: 'rss', feed: 'https://example.org/feed.xml', feed_title: 'Example' },
    realized_at: '2026-11-16T01:00:00+00:00',
    canonical_at: '2026-11-15T10:00:00+00:00',
    ...overrides,
  }
}

/** Fake MemoSource: rows newest-first, sliced into pages like the real API.
 *  pagesSeen tracks Entry pages only (Subscription pages pollute assertions). */
function fakeMemo(rows: MemoFactRow[], pageSize: number, pagesSeen: number[] = []): MemoSource {
  return {
    baseUrl: 'fake://memo',
    async queryFacts(type, onPage) {
      const pool = rows.filter((r) => r.type === type)
      let start = 0
      let total = pool.length
      for (;;) {
        const slice = pool.slice(start, start + pageSize)
        if (type === 'Entry') pagesSeen.push(slice.length)
        const page: QueryPage = { results: slice, total }
        if (onPage(page) === false) return total
        if (slice.length < pageSize) return total
        start += pageSize
      }
    },
    async searchFactUuids() {
      return []
    },
  }
}

describe('snippetFrom', () => {
  it('strips tags and unescapes entities', () => {
    const out = snippetFrom('<p>Hello &amp; <b>world</b><script>alert(1)</script></p>')
    expect(out).toBe('Hello & world')
  })

  it('truncates long text with an ellipsis', () => {
    const out = snippetFrom('x'.repeat(500))
    expect(out.length).toBe(220)
    expect(out.endsWith('…')).toBe(true)
  })
})

describe('EntryCache.sync', () => {
  it('loads all rows on first sync and sorts canonical_at desc', async () => {
    const cache = new EntryCache()
    const rows = [
      entryRow({ uuid: 'e1', canonical_at: '2026-11-01T00:00:00+00:00' }),
      entryRow({ uuid: 'e2', canonical_at: '2026-11-03T00:00:00+00:00' }),
      entryRow({ uuid: 'e3', canonical_at: '2026-11-02T00:00:00+00:00' }),
    ]
    const stats = await cache.sync(fakeMemo(rows, 2))
    expect(stats.entries).toBe(3)
    expect(stats.pages).toBe(2)
    expect(cache.list.map((e) => e.uuid)).toEqual(['e2', 'e3', 'e1'])
    expect(cache.list[0].key).toBe(entryKey('https://example.org/feed.xml', 'https://example.org/e2'))
    expect(cache.list[0].feedTitle).toBe('Example')
  })

  it('absorbs subscriptions and falls back to their titles for entries', async () => {
    const cache = new EntryCache()
    const subs: MemoFactRow[] = [
      {
        uuid: 's1',
        type: 'Subscription',
        data: { xml_url: 'https://example.org/feed.xml', title: 'The Feed', html_url: 'https://example.org', categories: ['tech'] },
        metadata: {},
      },
    ]
    const rows = [entryRow({ uuid: 'e1', metadata: { source: 'rss', feed: 'https://example.org/feed.xml' } })]
    await cache.sync(fakeMemo([...rows, ...subs], 100))
    const feed = cache.feeds.get('https://example.org/feed.xml')
    expect(feed?.title).toBe('The Feed')
    expect(feed?.categories).toEqual(['tech'])
    expect(cache.entries.get('e1')?.feedTitle).toBe('The Feed')
  })

  it('top-up stops at the first all-known page', async () => {
    const cache = new EntryCache()
    const old = [1, 2, 3, 4].map((n) => entryRow({ uuid: `k${n}` }))
    await cache.sync(fakeMemo(old, 2))

    const pagesSeen: number[] = []
    const fresh = entryRow({ uuid: 'new' })
    const stats = await cache.sync(fakeMemo([fresh, ...old], 2, pagesSeen))
    // page 1 = [new, k1] (not all known), page 2 = [k2, k3] (all known) → stop
    expect(pagesSeen).toEqual([2, 2])
    expect(stats.freshEntries).toBe(1)
    expect(stats.entries).toBe(5)
    expect(cache.entries.has('new')).toBe(true)
  })

  it('skips rows lacking the identity chain', async () => {
    const cache = new EntryCache()
    const bad: MemoFactRow[] = [
      { uuid: 'bad1', type: 'Entry', data: { title: 'no entry_id' }, metadata: { feed: 'x' } },
      { uuid: 'bad2', type: 'Entry', data: { entry_id: 'y' }, metadata: {} },
    ]
    const stats = await cache.sync(fakeMemo(bad, 100))
    expect(stats.entries).toBe(0)
    expect(cache.entries.size).toBe(0)
  })

  it('joins concurrent syncs into one', async () => {
    const cache = new EntryCache()
    const memo = fakeMemo([entryRow({ uuid: 'e1' })], 100)
    const [a, b] = await Promise.all([cache.sync(memo), cache.sync(memo)])
    expect(a.entries).toBe(1)
    expect(b.entries).toBe(1)
  })

  it('prunes feeds that vanish from the subscription results', async () => {
    const cache = new EntryCache()
    const sub = (uuid: string, xmlUrl: string, title: string): MemoFactRow => ({
      uuid,
      type: 'Subscription',
      data: { xml_url: xmlUrl, title },
      metadata: {},
    })
    await cache.sync(
      fakeMemo(
        [
          sub('s1', 'https://a.example/feed.xml', 'A'),
          sub('s2', 'https://dead.example/feed.xml', 'Dead'),
        ],
        100,
      ),
    )
    expect(cache.feeds.size).toBe(2)

    // the import amends dropped feeds to empty data → they leave the query
    const emptied: MemoFactRow = { uuid: 's2', type: 'Subscription', data: {}, metadata: {} }
    await cache.sync(fakeMemo([sub('s1', 'https://a.example/feed.xml', 'A'), emptied], 100))
    expect(cache.feeds.size).toBe(1)
    expect(cache.feeds.has('https://dead.example/feed.xml')).toBe(false)
  })
})

describe('ReadlyEntry shape', () => {
  it('falls back through canonical_at → published → realized_at', async () => {
    const cache = new EntryCache()
    await cache.sync(
      fakeMemo(
        [
          entryRow({ uuid: 'e1', canonical_at: '', realized_at: '2026-11-10T00:00:00+00:00', data: { entry_id: 'https://example.org/e1' } }),
          entryRow({ uuid: 'e2', canonical_at: undefined, realized_at: undefined, data: { entry_id: 'https://example.org/e2', published: '2026-11-11T00:00:00+00:00' } }),
        ],
        100,
      ),
    )
    const e1 = cache.entries.get('e1') as ReadlyEntry
    const e2 = cache.entries.get('e2') as ReadlyEntry
    expect(e1.canonicalAt).toBe('2026-11-10T00:00:00+00:00')
    expect(e2.canonicalAt).toBe('2026-11-11T00:00:00+00:00')
  })

  it('stamps absorbedAt from the injected clock', async () => {
    let t = 1_000_000
    const cache = new EntryCache(() => t)
    await cache.sync(fakeMemo([entryRow({ uuid: 'e1' })], 100))
    expect(cache.entries.get('e1')?.absorbedAt).toBe(new Date(1_000_000).toISOString())
    t = 2_000_000
    await cache.sync(fakeMemo([entryRow({ uuid: 'e2' }), entryRow({ uuid: 'e1' })], 100))
    expect(cache.entries.get('e2')?.absorbedAt).toBe(new Date(2_000_000).toISOString())
    expect(cache.entries.get('e1')?.absorbedAt).toBe(new Date(1_000_000).toISOString()) // kept, not re-stamped
  })
})

describe('incremental-sync cursor (absorbedAt + overlap)', () => {
  /** The exact predicate GET /api/sync applies, with the 60s overlap margin. */
  const kept = (rows: ReadlyEntry[], sinceMs: number, overlapMs = 60_000) =>
    rows.filter((e) => absorbedMsOf(e) >= sinceMs - overlapMs).map((e) => e.uuid)

  it('never misses a late-absorbed row (realized long before the cursor)', async () => {
    let t = Date.parse('2026-12-04T10:00:00.000Z')
    const cache = new EntryCache(() => t)

    // boot: a row absorbed at t0; the client pulls and its cursor becomes t0
    const old = entryRow({ uuid: 'old', realized_at: '2026-11-01T00:00:00+00:00' })
    await cache.sync(fakeMemo([old], 100))
    const cursor = t

    // MemoGarden realized a fact BEFORE the cursor (hourly sweep, readly's
    // 5-min top-up absorbs it two minutes later) — absorption lags the cursor
    t += 120_000
    const late = entryRow({ uuid: 'late', realized_at: '2026-12-04T09:55:00.000Z' })
    await cache.sync(fakeMemo([late, old], 100))
    expect(cache.entries.has('late')).toBe(true)

    // realizedAt-keyed filtering (the old bug) would skip it forever…
    expect(syncTimestampOf(cache.entries.get('late')!)).toBeLessThan(cursor)
    // …the absorbedAt + overlap predicate delivers it
    expect(kept(cache.list, cursor)).toContain('late')
  })

  it('same-ms timestamps are never skipped (inclusive comparison)', async () => {
    const t = Date.parse('2026-12-04T10:00:00.000Z')
    const cache = new EntryCache(() => t)
    await cache.sync(fakeMemo([entryRow({ uuid: 'a' }), entryRow({ uuid: 'b' })], 100))
    // rows absorbed at exactly t; a pull handled at exactly t (cursor = t)
    // must still deliver them, and a later pull from the same cursor must
    // re-deliver (clients dedupe identical rows into zero dirty writes)
    const keptRows = kept(cache.list, t)
    expect(keptRows).toEqual(expect.arrayContaining(['a', 'b']))
    expect(keptRows).toEqual(['a', 'b'])
  })
})
