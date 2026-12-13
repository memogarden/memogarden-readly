/** Offline-first core — local replica + local-commit outbox + /mg top-up sync.
 *
 * Layer 2 — an in-memory replica hydrated ONCE from `readly-offline` IDB on
 *   boot backs every read hook; background pulls merge platform data in and
 *   never hide or wipe what's loaded.
 * Layer 3 — read/unread mutations enqueue to the IDB outbox BEFORE applying
 *   optimistically (IDB failure must never leave unsyncable ghost state),
 *   then commit LOCALLY: the IndexedDB replica is the authoritative read
 *   state (per device — other devices are simply not synced until read
 *   state has a Core schema home). A mark applies to the replica + store and deletes its own
 *   op — marks work fully offline. An op still in the outbox at boot means
 *   the process died between enqueue and apply, so boot replays it.
 *   Same-device tabs stay coherent via a BroadcastChannel (the committing
 *   tab already wrote IDB; the others mirror the flags into memory). The
 *   channel carries two message kinds: `read-state` mirrors a local mark
 *   commit, `data-changed` announces a pull that absorbed rows — receivers
 *   force one probe-bypassing re-pull, because the sender's walk already
 *   stamped the SHARED probe markers. Pre-union messages without `kind`
 *   read as read-state (mixed-version tolerance).
 * Layer 4 — pulls defer while the outbox is live (drain first, then pull)
 *   and never clobber entries touched mid-pull.
 * Layer 5 — a dead platform session pauses sync (`auth-expired`) WITHOUT
 *   kicking the user out; throttled /auth/session re-probes on
 *   focus/visibility/online clear the pause, and the banner's login panel
 *   calls resumeAfterLogin() to re-drain and re-pull immediately.
 *
 * The pull itself is a client-side port of the readly server's cache top-up:
 * probe each fact type with a one-row query, and only walk `/mg` pages when
 * the probe moved. Entries are immutable facts (append-only ingest), so the
 * replica only ever grows from pulls; read flags stay local and win.
 */

import { api, isSessionDeadError } from './api.js'
import type { EntriesParams, EntryDetail, EntryRow, FactQueryPage, FeedsPayload, MemoFactRow } from './api.js'
import { openOfflineDb } from './offline-db.js'
import type { OfflineBackend, StoredEntry, StoredFeed, StoredOp } from './offline-db.js'
import { authSessionDead } from './session.js'

export type SyncStatus = 'booting' | 'idle' | 'syncing' | 'offline' | 'auth-expired' | 'error'

export interface OfflineSnapshot {
  hydrated: boolean
  status: SyncStatus
  /** Crash-leftover ops awaiting their local replay (normally 0 — a mark
   *  applies and deletes its own op inline; >0 only between a crash and the
   *  next boot/trigger). */
  pending: number
}

const AUTH_REPROBE_MS = 5_000
const PULL_INTERVAL_MS = 60_000

// --- module state ----------------------------------------------------------

let db: OfflineBackend | null = null
let replica: { hydrated: boolean; feedsById: Map<string, StoredFeed>; entriesById: Map<string, StoredEntry> } = {
  hydrated: false,
  feedsById: new Map(),
  entriesById: new Map(),
}

let status: SyncStatus = 'booting'
let pending = 0

let readyPromise: Promise<void> | null = null
let draining: Promise<void> | null = null
let pulling: Promise<void> | null = null
let mutationChain: Promise<void> = Promise.resolve()
let pullTimer: ReturnType<typeof setInterval> | null = null

let sortedCache: StoredEntry[] | null = null
let lastAuthProbe = 0
let listenersRegistered = false
let pullListener: (() => void) | null = null
let channel: BroadcastChannel | null = null
/** Set by a sibling's data-changed ping: the next syncFromPlatform skips the
 *  probe short-circuit once (the sender's walk stamped the shared probes). */
let forcedPullNext = false

const listeners = new Set<() => void>()
let snapshot: OfflineSnapshot = { hydrated: false, status, pending }

function emit(): void {
  snapshot = {
    hydrated: replica.hydrated,
    status,
    pending,
  }
  for (const l of listeners) l()
}

function setStatus(next: SyncStatus): void {
  if (status === next) return
  status = next
  emit()
}

/** Read the live status. A function call on purpose: TS flow-narrows the
 *  module variable after doPull's own auth-expired gate, but the api-layer
 *  signal (notifyAuthExpired) can flip it mid-pull — reads that must see the
 *  CURRENT value go through here. */
function currentStatus(): SyncStatus {
  return status
}

export function subscribeOffline(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getOfflineSnapshot(): OfflineSnapshot {
  return snapshot
}

// --- boot / hydration (Layer 2) --------------------------------------------

/** Idempotent boot: open IDB, hydrate the replica once, register lifecycle
 *  listeners, replay crash leftovers, then pull. A failed boot (transient
 *  storage error) clears the memo so the next caller retries instead of
 *  wedging on a rejected promise forever. */
export function initOffline(): Promise<void> {
  readyPromise ??= (async () => {
    db = await openOfflineDb()
    const [feeds, entries] = await Promise.all([db.getAllFeeds(), db.getAllEntries()])
    replica = {
      hydrated: true,
      feedsById: new Map(feeds.map((f) => [f.id, f])),
      entriesById: new Map(entries.map((e) => [e.id, e])),
    }
    sortedCache = null
    // Counts mirrored in by another tab can be stale relative to the
    // persisted read flags — hydration is the convergence point: recompute
    // every feed from the hydrated entries and persist whatever drifted.
    const persisted = new Map(feeds.map((f) => [f.id, f]))
    const healed = recountFeeds([...replica.feedsById.keys()])
    const drifted = healed.filter((f) => {
      const before = persisted.get(f.id)
      return !!before && (before.total !== f.total || before.unread !== f.unread)
    })
    if (drifted.length > 0) await db.putFeeds(drifted)
    await recountPending()
    await db.setMeta('lastSyncAt', undefined) // legacy server-sync cursor — retired with the old client/server split
    setStatus(navigator.onLine ? 'idle' : 'offline')
    registerListeners()
    attachBroadcastChannel()
    attachDebug()
    // replay crash leftovers first — pending local state must be applied
    // before a pull walks past it
    void drainOutbox().finally(() => {
      void pullSync()
    })
  })()
  const booting = readyPromise
  booting.catch(() => {
    if (readyPromise === booting) readyPromise = null
  })
  return booting
}

export function whenOfflineReady(): Promise<void> {
  return readyPromise ?? initOffline()
}

async function recountPending(): Promise<void> {
  if (!db) return
  const ops = await db.getAllOps()
  if (ops.length !== pending) {
    pending = ops.length
    emit()
  }
}

// --- replica reads (the hydrated snapshot feeds every read hook) ------------

function entryTimestamp(iso: string | null): number {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isNaN(ms) ? 0 : ms
}

function sortedEntries(): StoredEntry[] {
  sortedCache ??= [...replica.entriesById.values()].sort(
    (a, b) => entryTimestamp(b.canonicalAt) - entryTimestamp(a.canonicalAt),
  )
  return sortedCache
}

function toEntryRow(e: StoredEntry): EntryRow {
  return {
    uuid: e.uuid,
    feed: e.feed,
    feedTitle: e.feedTitle,
    entryId: e.entryId,
    title: e.title,
    link: e.link,
    published: e.published,
    author: e.author,
    snippet: e.snippet,
    canonicalAt: e.canonicalAt,
    read: e.read,
  }
}

export function replicaFeedsPayload(): FeedsPayload {
  const feeds = [...replica.feedsById.values()]
    .map((f) => ({
      uuid: f.uuid,
      xmlUrl: f.xmlUrl,
      title: f.title,
      htmlUrl: f.htmlUrl,
      categories: [...f.categories],
      total: f.total,
      unread: f.unread,
    }))
    .sort((a, b) => a.title.localeCompare(b.title))
  const unread = sortedEntries().reduce((n, e) => n + (e.read ? 0 : 1), 0)
  return { feeds, totals: { feeds: feeds.length, entries: replica.entriesById.size, unread } }
}

export function replicaEntries(params: EntriesParams & { limit: number; offset: number }): {
  entries: EntryRow[]
  total: number
  offset: number
  limit: number
} {
  let rows = sortedEntries()
  if (params.feed) rows = rows.filter((e) => e.feed === params.feed)
  if (params.unread) rows = rows.filter((e) => !e.read)
  return {
    entries: rows.slice(params.offset, params.offset + params.limit).map(toEntryRow),
    total: rows.length,
    offset: params.offset,
    limit: params.limit,
  }
}

/** Full detail incl. body — offline article opens never touch the network. */
export function replicaEntryDetail(uuid: string): EntryDetail | null {
  const e = replica.entriesById.get(uuid)
  return e ? { ...toEntryRow(e), description: e.description, contentType: e.contentType } : null
}

export function replicaSearch(query: string): { entries: EntryRow[]; query: string } {
  const q = query.toLowerCase()
  const hits = sortedEntries().filter(
    (e) =>
      e.title.toLowerCase().includes(q) ||
      e.snippet.toLowerCase().includes(q) ||
      (e.author ?? '').toLowerCase().includes(q) ||
      (e.feedTitle ?? '').toLowerCase().includes(q) ||
      e.description.toLowerCase().includes(q),
  )
  return { entries: hits.map(toEntryRow), query }
}

// --- mutations (Layer 3) -----------------------------------------------------

/** Serialize ALL mutations behind one chain: enqueue → optimistic apply, in
 *  replica-consistent order. */
function inMutationChain<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationChain.then(fn, fn)
  mutationChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function newOpId(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined
  return c?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** Enqueue to the IDB outbox BEFORE applying optimistically, commit the mark
 *  to the replica + dirty IDB rows + feed counts, then delete the op — the
 *  replica is the sink, nothing leaves the device. The outbox row is pure
 *  crash insurance: if the process dies between enqueue and apply, boot
 *  replays it (see flushLoop). Works fully offline; a dead session never
 *  blocks a mark. */
export function markOffline(read: boolean, uuids: string[]): Promise<void> {
  return inMutationChain(async () => {
    const store = db ?? (await whenOfflineReady(), db)
    if (!store) return // unreachable — whenOfflineReady assigns db
    const op: Omit<StoredOp, 'seq'> = {
      opId: newOpId(),
      kind: read ? 'read' : 'unread',
      uuids: [...uuids],
      enqueuedAt: new Date().toISOString(),
      attempts: 0,
      quarantined: false,
    }
    const seq = await store.enqueueOp(op)
    pending += 1
    emit()
    await applyLocalMark(read, uuids)
    await store.deleteOps([seq]) // applied — the journal row was only insurance
    pending = Math.max(0, pending - 1)
    emit()
    broadcastReadState(read, uuids) // same-device tabs mirror the flags
  })
}

/** Optimistic apply: in-memory replica first, then dirty-only IDB rows (only
 *  the touched entries + recomputed feed counts — never the whole store).
 *  `force` (crash replay) re-persists rows whose memory flag already matches:
 *  a prior attempt may have flipped memory and then failed the store write,
 *  and skipping the write would strand the flag out of the durable copy. */
async function applyLocalMark(read: boolean, uuids: string[], { force = false }: { force?: boolean } = {}): Promise<void> {
  const touched: StoredEntry[] = []
  const affectedFeeds = new Set<string>()
  for (const uuid of uuids) {
    const e = replica.entriesById.get(uuid)
    if (!e || (!force && e.read === read)) continue
    const next = { ...e, read }
    replica.entriesById.set(uuid, next)
    touched.push(next)
    affectedFeeds.add(e.feed)
  }
  sortedCache = null
  if (touched.length > 0 && db) await db.putEntries(touched)
  const touchedFeeds = recountFeeds(affectedFeeds)
  if (touchedFeeds.length > 0 && db) await db.putFeeds(touchedFeeds)
}

/** Recompute total/unread from the replica for the given feeds (read state is
 *  local, so counts are always a local fold). Updates the in-memory map and
 *  returns the touched rows for the caller to persist. */
function recountFeeds(xmlUrls: Iterable<string>): StoredFeed[] {
  const touchedFeeds: StoredFeed[] = []
  for (const xmlUrl of xmlUrls) {
    const f = replica.feedsById.get(xmlUrl)
    if (!f) continue
    let total = 0
    let unread = 0
    for (const e of replica.entriesById.values()) {
      if (e.feed !== xmlUrl) continue
      total++
      if (!e.read) unread++
    }
    const next = { ...f, total, unread }
    replica.feedsById.set(xmlUrl, next)
    touchedFeeds.push(next)
  }
  return touchedFeeds
}

// --- same-device cross-tab read flags (Layer 3) ------------------------------

const READ_STATE_CHANNEL = 'readly-read-state'

/** Cross-tab messages: `read-state` mirrors a local mark commit (the sender
 *  already wrote IDB); `data-changed` announces a pull that absorbed rows —
 *  the sender's walk stamped the SHARED probe markers, so receivers must
 *  bypass the probe short-circuit once. Messages without `kind` are
 *  pre-union read-state payloads (mixed-version tolerance). */
type ChannelMessage = { kind: 'read-state'; read: boolean; uuids: string[] } | { kind: 'data-changed' }

function attachBroadcastChannel(): void {
  if (channel || typeof BroadcastChannel === 'undefined') return // jsdom / old browsers
  channel = new BroadcastChannel(READ_STATE_CHANNEL)
  channel.onmessage = (ev: MessageEvent) => {
    const kind = (ev.data as { kind?: unknown } | null | undefined)?.kind
    if (kind === 'data-changed') {
      forcedPullNext = true
      void pullSync() // a sibling pulled new data — catch up immediately
      return
    }
    applyRemoteReadState(ev.data)
  }
}

/** Announce a local commit to the other tabs on this device. */
function broadcastReadState(read: boolean, uuids: string[]): void {
  if (!channel) return
  try {
    channel.postMessage({ kind: 'read-state', read, uuids: [...uuids] } satisfies ChannelMessage)
  } catch {
    /* structured-clone edge — the flags still live in this tab's IDB */
  }
}

/** Announce a pull that changed data: the sibling tabs' probes live in the
 *  same IDB and were stamped by THIS walk, so their probe-equal pull would
 *  short-circuit and never see the new rows. */
function broadcastDataChanged(): void {
  if (!channel) return
  try {
    channel.postMessage({ kind: 'data-changed' } satisfies ChannelMessage)
  } catch {
    /* structured-clone edge — the next data-changing pull pings again */
  }
}

/** Another tab committed read flags (it already wrote IDB): mirror them into
 *  THIS tab's in-memory replica, recount the affected feeds, re-derive the
 *  caches. Memory-only on purpose — writing IDB here would race the tab that
 *  owns the commit. Pre-union payloads without `kind` land here too and are
 *  validated the same way. */
function applyRemoteReadState(msg: unknown): void {
  if (!msg || typeof msg !== 'object') return
  const m = msg as { read?: unknown; uuids?: unknown }
  if (typeof m.read !== 'boolean' || !Array.isArray(m.uuids)) return
  const affectedFeeds = new Set<string>()
  for (const uuid of m.uuids) {
    if (typeof uuid !== 'string') continue
    const e = replica.entriesById.get(uuid)
    if (!e || e.read === m.read) continue
    replica.entriesById.set(uuid, { ...e, read: m.read })
    affectedFeeds.add(e.feed)
  }
  if (affectedFeeds.size === 0) return
  sortedCache = null
  recountFeeds(affectedFeeds) // memory only — the sender tab owns the IDB write
  emit()
  pullListener?.()
}

// --- outbox replay (Layer 3 + 4) ----------------------------------------------

/** Drain-until-empty; concurrent callers join the in-flight drain (the loop
 *  re-reads the queue, so leftovers enqueued mid-drain still get picked up).
 *  There is no remote drain any more — this replays crash leftovers, so it
 *  has no navigator.onLine gate and a dead session never blocks it. */
export function drainOutbox(): Promise<void> {
  draining ??= doDrain().finally(() => {
    draining = null
  })
  return draining
}

async function doDrain(): Promise<void> {
  if (!db) await whenOfflineReady()
  const locks = (navigator as { locks?: { request(name: string, cb: () => Promise<void>): Promise<void> } }).locks
  if (locks?.request) {
    // one re-player across tabs — a second tab waits, finds the queue empty
    await locks.request('readly-outbox', () => flushLoop())
  } else {
    await flushLoop() // Web Locks unavailable — best effort, same as before
  }
}

/** Replay crash leftovers: an op still in the outbox means the process died
 *  between enqueue and apply — re-apply locally, delete, continue. Every row
 *  is replayed regardless of a legacy `quarantined` flag (rows parked by the
 *  OLD server drain before the webapp cutover included). */
async function flushLoop(): Promise<void> {
  for (;;) {
    if (!db) return
    try {
      const op = (await db.getAllOps())[0]
      if (!op) {
        await recountPending()
        return
      }
      await applyLocalMark(op.kind === 'read', op.uuids, { force: true })
      await db.deleteOps([op.seq as number])
      pending = Math.max(0, pending - 1)
      emit()
      broadcastReadState(op.kind === 'read', op.uuids)
    } catch {
      // storage failure (queue read or apply) — leave the op in place; the
      // next trigger retries. Inside the try so a failing getAllOps surfaces
      // here instead of rejecting drainOutbox into void-ed chains.
      setStatus('error')
      return
    }
  }
}

// --- sync pull (Layer 4 + 5) -------------------------------------------------

export function pullSync(): Promise<void> {
  pulling ??= doPull().finally(() => {
    pulling = null
  })
  return pulling
}

/** Fired (from main.tsx) after a pull changed data, so react-query re-derives
 *  from the replica. Zero-change pulls never fire it. */
export function setPullListener(fn: (() => void) | null): void {
  pullListener = fn
}

async function liveOpUuids(): Promise<Set<string>> {
  if (!db) return new Set()
  const ops = await db.getAllOps()
  return new Set(ops.flatMap((o) => o.uuids))
}

async function doPull(): Promise<void> {
  const store = db ?? (await whenOfflineReady(), db)
  if (!store) return // unreachable — whenOfflineReady assigns db
  if (status === 'auth-expired') return // paused until /auth/session proves recovery
  if (!navigator.onLine) {
    setStatus('offline')
    return
  }
  // Layer 4: never pull over pending local state — replay first; if ops still
  // remain (storage failing), skip the pull entirely.
  if ((await liveOpUuids()).size > 0) await drainOutbox()
  if ((await liveOpUuids()).size > 0) return

  setStatus('syncing')
  try {
    const changed = await syncFromPlatform(store)
    if (changed > 0) {
      emit()
      broadcastDataChanged() // siblings must re-pull — this walk stamped the shared probes
      pullListener?.() // re-derive react-query caches from the replica
    }
    setStatus('idle')
  } catch (e) {
    if (isSessionDeadError(e)) {
      setStatus('auth-expired') // the platform itself said so — show login
      return
    }
    // Another request may have paused us auth-expired while THIS pull died
    // with a plain failure (e.g. an explicit 401 on the csrf-refresh path in
    // api.ts raised the api-layer signal mid-flight) — never downgrade that
    // verdict to a generic error.
    if (currentStatus() === 'auth-expired') return
    setStatus(navigator.onLine ? 'error' : 'offline')
  }
}

// --- /mg top-up walk (the pull's engine) ---------------------------------------

/** Last-seen probe per fact type, persisted in meta. Comparing the newest
 *  uuid too catches a supersede-and-replace, which leaves total unchanged. */
interface ProbeState {
  total: number
  newestUuid: string | null
}

function probeSame(stored: unknown, probe: ProbeState): boolean {
  const o = stored as Partial<ProbeState> | null | undefined
  return !!o && o.total === probe.total && o.newestUuid === probe.newestUuid
}

/** Safety bound: 500 pages × 100/page = 50k entries before we stop trusting
 *  the walk. At personal-feed scale this is years away. */
const MAX_PAGES = 500

const SNIPPET_LEN = 220

/** Plain-text teaser for list rows — strip tags/scripts, unescape the
 *  handful of entities feeds actually use, collapse whitespace. (Port of the
 *  server cache's snippetFrom.) */
function snippetFrom(html: string): string {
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

interface ParsedFeed {
  uuid: string
  xmlUrl: string
  title: string
  htmlUrl: string | null
  categories: string[]
}

/** Parse one Subscription fact. Rows without xml_url — e.g. the import's
 *  amend-to-empty tombstones for dropped feeds — are skipped. (Port of the
 *  server cache's feedFromRow.) */
function feedFromRow(row: MemoFactRow): ParsedFeed | null {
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

/** "<feed xml_url>\n<entry_id>" — the platform identity chain. The \n join
 *  can theoretically alias two chains if a feed's xml_url contained a
 *  newline — practically impossible (URLs), noted for completeness. */
function entryKey(feed: string, entryId: string): string {
  return `${feed}\n${entryId}`
}

/** Map one Entry fact row onto a StoredEntry. Rows without the identity
 *  chain (entry_id + metadata.feed) are skipped — the schema makes entry_id
 *  required but the wire is not trusted. `keyIndex` maps the identity chain
 *  to the row currently holding it, so a re-created fact for the same
 *  article inherits that row's LOCAL read flag instead of resurfacing as
 *  unread. (Port of the server cache's absorbEntry, plus local read state.) */
function absorbEntry(
  row: MemoFactRow,
  keyIndex: Map<string, StoredEntry>,
): StoredEntry | null {
  const entryId = row.data.entry_id
  const feed = row.metadata?.feed
  if (typeof entryId !== 'string' || !entryId || typeof feed !== 'string' || !feed) return null
  const feedTitle =
    typeof row.metadata?.feed_title === 'string' && row.metadata.feed_title
      ? row.metadata.feed_title
      : (replica.feedsById.get(feed)?.title ?? null)
  const published = typeof row.data.published === 'string' ? row.data.published : null
  const description = typeof row.data.description === 'string' ? row.data.description : ''
  return {
    id: row.uuid,
    uuid: row.uuid,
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
    description,
    contentType: typeof row.data.content_type === 'string' ? row.data.content_type : 'text/html',
    read: keyIndex.get(entryKey(feed, entryId))?.read ?? false,
  }
}

/** The pull engine: probe both fact types (one-row queries — no article
 *  bodies move until something actually changed), and only when a probe
 *  moved, walk that type. Returns the number of changed rows (0 ⇒ no
 *  invalidation, no emit, no writes). */
async function syncFromPlatform(store: OfflineBackend): Promise<number> {
  let changed = 0

  // A sibling's data-changed ping: its walk already stamped the shared probe
  // markers, so read-and-clear the force flag and skip the probe short-
  // circuit once — the walks themselves still respect the high-water stop
  // rule, so a forced round with nothing new stays cheap.
  const forced = forcedPullNext
  forcedPullNext = false

  // Subscriptions: a page or two at personal scale — full refetch whenever
  // the probe moved, and wholesale replace (subscriptions can vanish).
  const feedProbe = await api.factProbe('Subscription')
  if (forced || !probeSame(await store.getMeta('feedProbe'), feedProbe)) {
    changed += await replaceFeeds(store)
    await store.setMeta('feedProbe', feedProbe)
  }

  // Entries: newest-first top-up walk under a persisted high-water mark.
  const entryProbe = await api.factProbe('Entry')
  if (forced || !probeSame(await store.getMeta('entryProbe'), entryProbe)) {
    const walk = await topUpEntries(store)
    changed += walk.absorbed
    // Only a COMPLETED walk may persist the probe: an interrupted or
    // MAX_PAGES-cut walk leaves it untouched so the next pull walks again.
    if (walk.completed) await store.setMeta('entryProbe', entryProbe)
  }

  return changed
}

/** Fetch every Subscription page and REPLACE the feed map wholesale — the
 *  map must prune, not just upsert, because subscriptions can vanish from
 *  the query results (the OPML import amends dropped feeds to empty).
 *  total/unread on every feed are computed from the replica in one pass:
 *  read state is local now, so the platform never supplies counts. */
async function replaceFeeds(store: OfflineBackend): Promise<number> {
  const parsed = new Map<string, ParsedFeed>()
  await api.queryFacts('Subscription', ({ results }) => {
    for (const row of results) {
      const f = feedFromRow(row)
      if (f) parsed.set(f.xmlUrl, f)
    }
  })
  const next = new Map<string, StoredFeed>()
  const dirty: StoredFeed[] = []
  for (const f of parsed.values()) {
    let total = 0
    let unread = 0
    for (const e of replica.entriesById.values()) {
      if (e.feed !== f.xmlUrl) continue
      total++
      if (!e.read) unread++
    }
    const sf: StoredFeed = {
      id: f.xmlUrl,
      uuid: f.uuid,
      xmlUrl: f.xmlUrl,
      title: f.title,
      htmlUrl: f.htmlUrl,
      categories: f.categories,
      total,
      unread,
    }
    next.set(sf.id, sf)
    const prev = replica.feedsById.get(sf.id)
    if (!prev || !sameFeed(prev, sf)) dirty.push(sf)
  }
  const vanished = [...replica.feedsById.keys()].filter((id) => !next.has(id))
  replica.feedsById = next
  if (dirty.length > 0) await store.putFeeds(dirty)
  if (vanished.length > 0) await store.deleteFeeds(vanished) // or a cold boot resurrects them
  return dirty.length + vanished.length
}

/** Newest-first top-up walk over Entry facts. Absorbs every UNKNOWN row into
 *  the replica (+ dirty-only IDB writes — the flush runs in `finally`, so an
 *  interrupted walk still persists what it absorbed); KNOWN rows are skipped
 *  and keep their LOCAL read flag (Entry facts are immutable; read state
 *  lives here).
 *
 *  Stop rule — a persisted high-water mark, NOT "stop at the first
 *  all-known page". That server rule is only sound for an in-memory cache:
 *  IndexedDB survives an interrupted walk, and an all-known page at the top
 *  does not prove deeper new rows were absorbed. A walk stops early only
 *  when it reaches a row whose realized_at is strictly older than the
 *  current high-water mark (everything at or below was covered by the last
 *  COMPLETE walk; rows equal to the mark are still examined — microsecond
 *  timestamps make ties practically absent, and a tie is just a known row).
 *  With no high-water yet (first webapp-mode pull on a device) the walk runs
 *  to exhaustion: a one-time full verification. Both timestamps are
 *  server-side, so no client/server clock skew.
 *
 *  Entry rows are never pruned by a pull (append-only ingest). */
async function topUpEntries(store: OfflineBackend): Promise<{ absorbed: number; completed: boolean }> {
  const highWaterRow = await store.getMeta('entryHighWater')
  const highWaterMs = typeof highWaterRow === 'string' ? entryTimestamp(highWaterRow) : 0

  // identity-chain index — O(replica) once per walk, so inheritance checks
  // and post-absorb updates stay O(1)
  const keyIndex = new Map<string, StoredEntry>()
  for (const e of replica.entriesById.values()) keyIndex.set(entryKey(e.feed, e.entryId), e)

  let pages = 0
  let cutByPageBound = false
  let absorbed = 0
  let newestSeenMs = 0
  let newestSeen = '' // realized_at of the newest row examined (the walk's head)
  const dirtyEntries = new Map<string, StoredEntry>()
  const affectedFeeds = new Set<string>()

  let walkError: unknown = null
  let flushError: unknown = null
  try {
    await api.queryFacts('Entry', ({ results }: FactQueryPage) => {
      pages++
      for (const row of results) {
        const realized = typeof row.realized_at === 'string' ? row.realized_at : ''
        const ts = realized ? entryTimestamp(realized) : 0
        if (ts > newestSeenMs) {
          newestSeenMs = ts
          newestSeen = realized
        }
        // ts=0 (realized_at absent/unparseable) never stops the walk: the
        // platform orders NULLs last in a DESC query, so such a row is the
        // tail and absorbing it is strictly safer than stopping on it.
        // (Platform timestamps are ISO — isodatetime — so ts=0 is defensive
        // only.)
        if (ts !== 0 && ts < highWaterMs) return false // strictly older — the rest was covered
        if (replica.entriesById.has(row.uuid)) continue // known — local read flag wins
        const next = absorbEntry(row, keyIndex)
        if (!next) continue
        replica.entriesById.set(next.uuid, next)
        keyIndex.set(entryKey(next.feed, next.entryId), next)
        dirtyEntries.set(next.uuid, next)
        affectedFeeds.add(next.feed)
        absorbed++
      }
      if (pages >= MAX_PAGES) {
        cutByPageBound = true
        return false
      }
      return true
    })
  } catch (e) {
    walkError = e
  } finally {
    // The flush must run even when the walk threw mid-flight: rows absorbed
    // before the throw are already in the replica, and leaving them
    // memory-only would lose them on reload while the retry walk treats
    // them as known and stamps the probe. The write set is rebuilt from the
    // LIVE replica (not the absorb-time captures) so a mark committed
    // mid-walk — whose object is fresher — is never reverted by a stale row.
    if (dirtyEntries.size > 0) {
      try {
        const rows = [...dirtyEntries.keys()]
          .map((id) => replica.entriesById.get(id))
          .filter((e): e is StoredEntry => Boolean(e))
        if (rows.length > 0) {
          sortedCache = null
          if (db) await db.putEntries(rows)
        }
        const touchedFeeds = recountFeeds(affectedFeeds)
        if (db && touchedFeeds.length > 0) await db.putFeeds(touchedFeeds)
      } catch (e) {
        flushError = e
      }
    }
  }

  // A COMPLETED walk (reached old rows, exhausted, or no entries at all —
  // and with a successful flush) stamps the high-water with the newest
  // realized_at seen; an interrupted, MAX_PAGES-cut, or unpersisted walk
  // leaves it so the next pull walks again. A probe move caused by a
  // DELETION (total drops, newest row unchanged or gone) must never rewind
  // the mark — stamp only when it would move forward.
  const completed = !walkError && !flushError && !cutByPageBound
  if (completed && newestSeenMs >= highWaterMs) {
    await store.setMeta('entryHighWater', newestSeen || undefined)
  }
  if (walkError !== null) throw walkError
  if (flushError !== null) throw flushError
  return { absorbed, completed }
}

function sameFeed(a: StoredFeed, b: StoredFeed): boolean {
  return (
    a.uuid === b.uuid &&
    a.title === b.title &&
    a.htmlUrl === b.htmlUrl &&
    a.total === b.total &&
    a.unread === b.unread &&
    a.categories.length === b.categories.length &&
    a.categories.every((c, i) => c === b.categories[i])
  )
}

// --- lifecycle triggers (Layer 5) -------------------------------------------

function registerListeners(): void {
  if (listenersRegistered) return
  listenersRegistered = true
  window.addEventListener('online', onOnlineEvent)
  window.addEventListener('offline', onOfflineEvent)
  window.addEventListener('focus', onFocusEvent)
  document.addEventListener('visibilitychange', onVisibilityEvent)
  pullTimer = setInterval(() => void pullSync(), PULL_INTERVAL_MS)
}

function onOnlineEvent(): void {
  void recoverThenSync()
}

function onOfflineEvent(): void {
  setStatus('offline')
}

function onFocusEvent(): void {
  void recoverThenSync()
}

function onVisibilityEvent(): void {
  if (document.visibilityState === 'visible') void recoverThenSync()
}

/** Focus / visibility / online: if paused on auth-expired, re-probe the
 *  session (throttled ~5s) — signing in from another tab or returning via
 *  bfcache clears the pause and resumes sync automatically. */
async function recoverThenSync(): Promise<void> {
  if (status === 'auth-expired') {
    const now = Date.now()
    if (now - lastAuthProbe < AUTH_REPROBE_MS) return
    lastAuthProbe = now
    if (await authSessionDead()) return // still dead — the login banner stays
    setStatus('idle')
  }
  await drainOutbox()
  void pullSync()
}

/** Raised by the api layer on an explicit 401 (or a probe-confirmed
 *  network-level death): pause sync, keep offline reading and local commits
 *  alive, banner + login panel instead of kicking the user out. */
export function notifyAuthExpired(): void {
  lastAuthProbe = Date.now()
  setStatus('auth-expired')
}

/** Login-view hook: the user just signed in successfully — clear the
 *  re-probe throttle, leave the auth-expired pause, replay any crash
 *  leftovers, then pull. A failing pull re-pauses on a fresh 401. */
export async function resumeAfterLogin(): Promise<void> {
  lastAuthProbe = 0
  setStatus('idle')
  await drainOutbox()
  void pullSync()
}

// --- test + tooling surface ----------------------------------------------------

/** Reset all module state between tests (jsdom memory backend). */
export async function __resetOfflineForTests(): Promise<void> {
  if (listenersRegistered) {
    window.removeEventListener('online', onOnlineEvent)
    window.removeEventListener('offline', onOfflineEvent)
    window.removeEventListener('focus', onFocusEvent)
    document.removeEventListener('visibilitychange', onVisibilityEvent)
    listenersRegistered = false
  }
  if (pullTimer !== null) {
    clearInterval(pullTimer) // the 60s pull interval must not outlive the test
    pullTimer = null
  }
  if (channel) {
    channel.close() // cross-tab listeners must not leak across tests
    channel = null
  }
  db = null
  replica = { hydrated: false, feedsById: new Map(), entriesById: new Map() }
  sortedCache = null
  status = 'booting'
  pending = 0
  lastAuthProbe = 0
  forcedPullNext = false
  readyPromise = null
  draining = null
  pulling = null
  mutationChain = Promise.resolve()
  emit()
}

/** Test surface: the live backend (jsdom = memory). */
export function __dbForTests(): OfflineBackend | null {
  return db
}

/** Seed the replica + IDB directly (tests). */
export async function __seedOfflineForTests(feeds: StoredFeed[], entries: StoredEntry[]): Promise<void> {
  await whenOfflineReady()
  for (const f of feeds) replica.feedsById.set(f.id, f)
  for (const e of entries) replica.entriesById.set(e.id, e)
  sortedCache = null
  if (db) {
    await db.putFeeds(feeds)
    await db.putEntries(entries)
  }
  emit()
}

function attachDebug(): void {
  ;(window as unknown as Record<string, unknown>).__readlyOffline = {
    status: () => status,
    pending: () => pending,
    counts: () => ({ feeds: replica.feedsById.size, entries: replica.entriesById.size }),
  }
}
