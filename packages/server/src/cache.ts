/** In-memory entry/subscription cache over MemoGarden facts.
 *
 * The /mg query op has no metadata filters, no date ranges, and a 100/page
 * cap, and every row carries the full untruncated article body — so the
 * server keeps all entries in memory and serves trimmed list payloads to
 * the client. Entries are immutable facts (append-only ingest, revisions
 * come as separate Note facts which v1 ignores), so the cache only ever
 * grows: a refresh pages newest-first and stops at the first page made
 * entirely of known rows.
 */

import type { MemoFactRow, MemoSource } from './memo.js'

export interface ReadlyFeed {
  uuid: string
  xmlUrl: string
  title: string
  htmlUrl: string | null
  categories: string[]
}

export interface ReadlyEntry {
  uuid: string
  /** "<feed xml_url>\n<entry_id>" — the platform identity chain; see state.ts. */
  key: string
  /** Subscription xml_url (metadata.feed). */
  feed: string
  feedTitle: string | null
  entryId: string
  title: string
  link: string | null
  published: string | null
  author: string | null
  snippet: string
  canonicalAt: string
  /** When MemoGarden realized the fact — strictly new per row, so it is the
   *  honest incremental-sync cursor (canonicalAt can be decades old when a
   *  feed backfills). */
  realizedAt: string
  /** When THIS process absorbed the row into the cache. The incremental-sync
   *  cursor keys on this, not realizedAt: a row can be absorbed long after it
   *  was realized (MemoGarden sweeps hourly, readly tops up every 5 min), and
   *  a cursor that outruns absorption would skip such rows forever. */
  absorbedAt: string
  description: string
  contentType: string
}

export interface SyncStats {
  entries: number
  feeds: number
  freshEntries: number
  pages: number
}

/** Safety bound: 500 pages × 100/page = 50k entries before we stop trusting
 *  the top-up walk. At personal-feed scale this is years away. */
const MAX_PAGES = 500

const SNIPPET_LEN = 220

export function entryKey(feed: string, entryId: string): string {
  return `${feed}\n${entryId}`
}

/** Plain-text teaser for list rows — strip tags/scripts, unescape the
 *  handful of entities feeds actually use, collapse whitespace. */
export function snippetFrom(html: string): string {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > SNIPPET_LEN ? `${text.slice(0, SNIPPET_LEN - 1)}…` : text
}

function timestampOf(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? 0 : ms
}

/** Incremental-sync cursor for a row: realization time (always fresh per
 *  row), falling back to canonical time. Legacy: /api/sync now keys on
 *  absorbedAt (see ReadlyEntry.absorbedAt) — kept for callers/tests that
 *  reason about realization order. */
export function syncTimestampOf(e: ReadlyEntry): number {
  return timestampOf(e.realizedAt) || timestampOf(e.canonicalAt)
}

/** Absorption time as epoch ms — the /api/sync incremental filter compares
 *  on this. */
export function absorbedMsOf(e: ReadlyEntry): number {
  return timestampOf(e.absorbedAt)
}

/** Parse one Subscription fact. Rows without xml_url — e.g. the import's
 *  amend-to-empty tombstones for dropped feeds — are skipped. */
function feedFromRow(row: MemoFactRow): ReadlyFeed | null {
  const xmlUrl = row.data.xml_url
  if (typeof xmlUrl !== 'string' || !xmlUrl) return null
  const categories = Array.isArray(row.data.categories)
    ? row.data.categories.filter((c): c is string => typeof c === 'string')
    : []
  return {
    uuid: row.uuid,
    xmlUrl,
    title: typeof row.data.title === 'string' && row.data.title ? row.data.title : xmlUrl,
    htmlUrl: typeof row.data.html_url === 'string' ? row.data.html_url : null,
    categories,
  }
}

export class EntryCache {
  readonly entries = new Map<string, ReadlyEntry>()
  /** Rebuilt wholesale on every sync — subscriptions can vanish from the
   *  query results (the OPML import amends dropped feeds to empty), so the
   *  map must prune, not just upsert. */
  feeds: Map<string, ReadlyFeed> = new Map()
  private ordered: ReadlyEntry[] = []
  private syncInFlight: Promise<SyncStats> | null = null
  /** Wall clock, injectable so tests can rehearse late absorption and
   *  same-ms cursor edges deterministically. */
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /** Entries sorted canonical_at desc (published → updated → realized_at). */
  get list(): readonly ReadlyEntry[] {
    return this.ordered
  }

  /** Overlap-guarded: a sync in flight wins, callers join it. */
  sync(memo: MemoSource): Promise<SyncStats> {
    this.syncInFlight ??= this.doSync(memo).finally(() => {
      this.syncInFlight = null
    })
    return this.syncInFlight
  }

  private async doSync(memo: MemoSource): Promise<SyncStats> {
    // Subscriptions: a page or two at personal scale — always full refetch,
    // and wholesale replace (see the feeds field note above).
    const feeds = new Map<string, ReadlyFeed>()
    await memo.queryFacts('Subscription', ({ results }) => {
      for (const row of results) {
        const feed = feedFromRow(row)
        if (feed) feeds.set(feed.xmlUrl, feed)
      }
      return true
    })
    this.feeds = feeds

    const before = this.entries.size
    let pages = 0
    await memo.queryFacts('Entry', ({ results }) => {
      pages++
      let known = 0
      for (const row of results) {
        if (this.entries.has(row.uuid)) {
          known++
          continue
        }
        this.absorbEntry(row)
      }
      // Top-up stop: rows arrive newest-realized_at-first, so a page made
      // entirely of known rows means everything newer is already cached.
      if (results.length > 0 && known === results.length) return false
      return pages < MAX_PAGES
    })

    this.rebuild()
    return {
      entries: this.entries.size,
      feeds: this.feeds.size,
      freshEntries: this.entries.size - before,
      pages,
    }
  }

  /** Absorb one Entry fact. Rows without the identity chain (entry_id +
   *  metadata.feed) are skipped — the schema makes entry_id required but the
   *  wire is not trusted. */
  private absorbEntry(row: MemoFactRow): void {
    const entryId = row.data.entry_id
    const feed = row.metadata?.feed
    if (typeof entryId !== 'string' || !entryId || typeof feed !== 'string' || !feed) return
    const feedTitle =
      typeof row.metadata?.feed_title === 'string' && row.metadata.feed_title
        ? row.metadata.feed_title
        : (this.feeds.get(feed)?.title ?? null)
    const published = typeof row.data.published === 'string' ? row.data.published : null
    const description = typeof row.data.description === 'string' ? row.data.description : ''
    this.entries.set(row.uuid, {
      uuid: row.uuid,
      key: entryKey(feed, entryId),
      feed,
      feedTitle,
      entryId,
      title: typeof row.data.title === 'string' && row.data.title ? row.data.title : entryId,
      link: typeof row.data.link === 'string' ? row.data.link : null,
      published,
      author: typeof row.data.author === 'string' ? row.data.author : null,
      snippet: snippetFrom(description),
      canonicalAt:
        (typeof row.canonical_at === 'string' && row.canonical_at) || published || row.realized_at || '',
      realizedAt: (typeof row.realized_at === 'string' && row.realized_at) || row.canonical_at || '',
      absorbedAt: new Date(this.now()).toISOString(),
      description,
      contentType: typeof row.data.content_type === 'string' ? row.data.content_type : 'text/html',
    })
  }

  private rebuild(): void {
    this.ordered = [...this.entries.values()].sort(
      (a, b) => timestampOf(b.canonicalAt) - timestampOf(a.canonicalAt),
    )
  }
}
