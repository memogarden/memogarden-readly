/** Offline-first core — local replica + FIFO outbox + sync coordination.
 *
 * Layer 2 — an in-memory replica hydrated ONCE from `readly-offline` IDB on
 *   boot backs every read hook; background pulls merge server data in and
 *   never hide or wipe what's loaded.
 * Layer 3 — read/unread mutations enqueue to the IDB outbox BEFORE applying
 *   optimistically (IDB failure must never leave unsyncable ghost state),
 *   then drain FIFO under the `readly-outbox` Web Lock; permanent 4xx ops
 *   are quarantined so the queue keeps flowing.
 * Layer 4 — pulls defer while the outbox is live (drain first, then pull)
 *   and never clobber entries enqueued mid-pull.
 * Layer 5 — a dead Cloudflare Access session pauses sync (`auth-expired`)
 *   WITHOUT redirecting away from offline reading; throttled /health
 *   re-probes on focus/visibility/online clear the pause and flush the
 *   outbox automatically once the user re-signs-in.
 */

import { ApiError, api, type EntriesParams, type EntryDetail, type EntryRow, type FeedsPayload, type SyncPayload } from './api.js'
import { openOfflineDb, type OfflineBackend, type StoredEntry, type StoredFeed, type StoredOp } from './offline-db.js'
import { authSessionDead } from './session.js'

export type SyncStatus = 'booting' | 'idle' | 'syncing' | 'offline' | 'auth-expired' | 'error'

export interface OfflineSnapshot {
  hydrated: boolean
  status: SyncStatus
  /** Outbox ops awaiting their first (or retry) sync attempt. */
  pending: number
  /** Quarantined ops — permanent 4xx failures awaiting retry/dismissal. */
  quarantined: number
  quarantineMessage: string | null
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
let quarantined = 0
let quarantineMessage: string | null = null
let quarantineDismissed = false

let readyPromise: Promise<void> | null = null
let draining: Promise<void> | null = null
let pulling: Promise<void> | null = null
let mutationChain: Promise<void> = Promise.resolve()
let pullTimer: ReturnType<typeof setInterval> | null = null

let sortedCache: StoredEntry[] | null = null
let lastAuthProbe = 0
let listenersRegistered = false
let pullListener: (() => void) | null = null

const listeners = new Set<() => void>()
let snapshot: OfflineSnapshot = { hydrated: false, status, pending, quarantined, quarantineMessage }

function emit(): void {
  snapshot = {
    hydrated: replica.hydrated,
    status,
    pending,
    quarantined: quarantineDismissed ? 0 : quarantined,
    quarantineMessage: quarantineDismissed ? null : quarantineMessage,
  }
  for (const l of listeners) l()
}

function setStatus(next: SyncStatus): void {
  if (status === next) return
  status = next
  emit()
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
 *  listeners, drain the outbox, then pull. A failed boot (transient storage
 *  error) clears the memo so the next caller retries instead of wedging on a
 *  rejected promise forever. */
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
    await recountPending()
    setStatus(navigator.onLine ? 'idle' : 'offline')
    registerListeners()
    attachDebug()
    // drain first — pending local state must reach the server (or at least
    // fail cleanly) before a pull could stomp near it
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
  const live = ops.filter((o) => !o.quarantined).length
  const dead = ops.length - live
  const lastError = ops.filter((o) => o.quarantined).at(-1)?.error ?? null
  if (live !== pending || dead !== quarantined || lastError !== quarantineMessage) {
    pending = live
    quarantined = dead
    quarantineMessage = lastError
    quarantineDismissed = false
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

/** Enqueue to the IDB outbox BEFORE applying optimistically, update the
 *  replica + dirty IDB rows + feed counts, then drain. Works fully offline. */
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
    await store.enqueueOp(op)
    pending += 1
    await applyLocalMark(read, uuids)
    emit()
    void drainOutbox()
  })
}

/** Optimistic apply: in-memory replica first, then dirty-only IDB rows (only
 *  the touched entries + recomputed feed counts — never the whole store). */
async function applyLocalMark(read: boolean, uuids: string[]): Promise<void> {
  const touched: StoredEntry[] = []
  const affectedFeeds = new Set<string>()
  for (const uuid of uuids) {
    const e = replica.entriesById.get(uuid)
    if (!e || e.read === read) continue
    const next = { ...e, read }
    replica.entriesById.set(uuid, next)
    touched.push(next)
    affectedFeeds.add(e.feed)
  }
  sortedCache = null
  if (touched.length > 0 && db) await db.putEntries(touched)

  const touchedFeeds: StoredFeed[] = []
  for (const xmlUrl of affectedFeeds) {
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
  if (touchedFeeds.length > 0 && db) await db.putFeeds(touchedFeeds)
}

// --- outbox drain (Layer 3 + 5) ----------------------------------------------

/** Drain-until-empty; concurrent callers join the in-flight drain (the loop
 *  re-reads the queue, so ops enqueued mid-drain still get picked up). */
export function drainOutbox(): Promise<void> {
  draining ??= doDrain().finally(() => {
    draining = null
  })
  return draining
}

async function doDrain(): Promise<void> {
  if (!db) await whenOfflineReady()
  if (!navigator.onLine) {
    setStatus('offline')
    return
  }
  const locks = (navigator as { locks?: { request(name: string, cb: () => Promise<void>): Promise<void> } }).locks
  if (locks?.request) {
    // one drainer across tabs — a second tab waits, finds the queue empty
    await locks.request('readly-outbox', () => flushLoop())
  } else {
    await flushLoop() // Web Locks unavailable — best effort, same as before
  }
}

async function flushLoop(): Promise<void> {
  for (;;) {
    if (!db) return
    if (!navigator.onLine) {
      setStatus('offline')
      return
    }
    if (status === 'auth-expired') return // paused — no doomed POSTs until /health proves recovery
    const ops = await db.getAllOps()
    const op = ops.find((o) => !o.quarantined)
    if (!op) {
      await recountPending()
      setStatus('idle')
      return
    }
    setStatus('syncing')
    try {
      if (op.kind === 'read') await api.markRead(op.uuids)
      else await api.markUnread(op.uuids)
      await db.deleteOps([op.seq as number])
      pending = Math.max(0, pending - 1)
      emit()
    } catch (e) {
      op.attempts += 1
      if (await authSessionDead()) {
        setStatus('auth-expired')
        return // paused — offline reading and queued toggles stay alive
      }
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        // permanent — quarantine so the queue keeps flowing; banner offers retry.
        // The local optimistic mark is now a lie the server will never adopt:
        // drop the sync cursor so the next pull is a clean full resync that
        // converges the replica back to server truth.
        op.quarantined = true
        op.error = e.message
        await db.putOp(op)
        await db.setMeta('lastSyncAt', undefined)
        quarantined += 1
        quarantineMessage = e.message
        quarantineDismissed = false
        pending = Math.max(0, pending - 1)
        emit()
        continue
      }
      setStatus('error') // transient (network/5xx) — the next trigger retries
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
  return new Set(ops.filter((o) => !o.quarantined).flatMap((o) => o.uuids))
}

async function doPull(): Promise<void> {
  const store = db ?? (await whenOfflineReady(), db)
  if (!store) return // unreachable — whenOfflineReady assigns db
  if (status === 'auth-expired') return // paused until /health proves recovery
  if (!navigator.onLine) {
    setStatus('offline')
    return
  }
  // Layer 4: never pull over pending local state — flush first; if ops still
  // remain (went offline again, auth died), skip the pull entirely.
  if ((await liveOpUuids()).size > 0) await drainOutbox()
  if ((await liveOpUuids()).size > 0) return

  setStatus('syncing')
  try {
    const sinceRow = await store.getMeta('lastSyncAt')
    const since = typeof sinceRow === 'string' ? sinceRow : undefined
    const payload = await api.pull(since)
    const pendingIds = await liveOpUuids() // ops enqueued mid-pull
    const { changed, skipped } = await applyPull(payload, pendingIds)
    if (skipped) {
      // some rows were withheld for pending ops — hold the cursor at the
      // pre-pull instant so the next pull re-fetches that window (or stays
      // unset → the next pull is a full resync that converges 100%)
      await store.setMeta('lastSyncAt', since)
    } else {
      await store.setMeta('lastSyncAt', payload.syncCursor ?? payload.serverTime)
    }
    if (changed > 0) {
      emit()
      pullListener?.() // re-derive react-query caches from the replica
    }
    setStatus('idle')
  } catch (e) {
    if (await authSessionDead()) {
      setStatus('auth-expired')
      return
    }
    // first-boot 503 (MemoGarden sync still landing): normal while the
    // server boots — quiet, no sync-error chip
    if (e instanceof ApiError && e.status === 503 && e.code === 'booting') {
      setStatus('idle')
      return
    }
    setStatus(navigator.onLine ? 'error' : 'offline')
  }
}

function sameEntry(a: StoredEntry, b: StoredEntry): boolean {
  return (
    a.read === b.read &&
    a.feed === b.feed &&
    a.feedTitle === b.feedTitle &&
    a.entryId === b.entryId &&
    a.title === b.title &&
    a.link === b.link &&
    a.published === b.published &&
    a.author === b.author &&
    a.snippet === b.snippet &&
    a.canonicalAt === b.canonicalAt &&
    a.description === b.description &&
    a.contentType === b.contentType
  )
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

interface PullResult {
  /** Rows that actually changed — 0 means no invalidation, no emit, no writes. */
  changed: number
  /** Payload rows withheld because pending local ops still reference them —
   *  the caller must hold the sync cursor so the next pull re-fetches them. */
  skipped: boolean
}

/** Merge a sync payload into the replica + IDB. Dirty-only: identical rows
 *  are never rewritten. Entries queued mid-pull (`pendingIds`) are protected
 *  from stale server read flags — and so are cross-device `readChanges` —
 *  and their presence triggers a local recount of feed unread counts so the
 *  sidebar badges never regress to stale server numbers. */
async function applyPull(payload: SyncPayload, pendingIds: Set<string>): Promise<PullResult> {
  if (!db) return { changed: 0, skipped: false }
  let changed = 0
  let skipped = false
  let pruned = false

  const payloadIds = new Set<string>()
  const dirtyEntries = new Map<string, StoredEntry>()

  for (const row of payload.entries) {
    payloadIds.add(row.uuid)
    if (pendingIds.has(row.uuid)) {
      skipped = true // queued mid-pull — server flag is stale
      continue
    }
    const next: StoredEntry = {
      id: row.uuid,
      uuid: row.uuid,
      feed: row.feed,
      feedTitle: row.feedTitle,
      entryId: row.entryId,
      title: row.title,
      link: row.link,
      published: row.published,
      author: row.author,
      snippet: row.snippet,
      canonicalAt: row.canonicalAt,
      description: row.description,
      contentType: row.contentType,
      read: row.read,
    }
    const prev = replica.entriesById.get(next.id)
    if (prev && sameEntry(prev, next)) continue
    replica.entriesById.set(next.id, next)
    dirtyEntries.set(next.id, next)
    changed++
  }
  // a full snapshot also reveals server-side shrinkage — prune, but never
  // rows that pending ops still reference
  if (payload.reset) {
    for (const id of [...replica.entriesById.keys()]) {
      if (!payloadIds.has(id) && !pendingIds.has(id)) {
        replica.entriesById.delete(id)
        pruned = true
        changed++
      }
    }
  }

  // cross-device read changes (empty on full snapshots — rows carry their
  // flags). Pending local ops win here too: the outbox re-asserts the flag.
  for (const ch of payload.readChanges ?? []) {
    if (pendingIds.has(ch.uuid)) {
      skipped = true
      continue
    }
    const e = replica.entriesById.get(ch.uuid)
    if (!e || e.read === ch.read) continue
    const next = { ...e, read: ch.read }
    replica.entriesById.set(next.id, next)
    dirtyEntries.set(next.id, next)
    changed++
  }

  if (dirtyEntries.size > 0) await db.putEntries([...dirtyEntries.values()])

  // feeds: wholesale replace — subscriptions can vanish server-side. Counts
  // ride from the server EXCEPT while local ops are pending: the server
  // doesn't know them, so trusting its numbers would flicker the sidebar's
  // unread badges backwards — recompute from the replica instead.
  const recount = pendingIds.size > 0
  const nextFeeds = new Map<string, StoredFeed>()
  const dirtyFeeds: StoredFeed[] = []
  for (const f of payload.feeds) {
    let total = f.total
    let unread = f.unread
    if (recount) {
      total = 0
      unread = 0
      for (const e of replica.entriesById.values()) {
        if (e.feed !== f.xmlUrl) continue
        total++
        if (!e.read) unread++
      }
    }
    const next: StoredFeed = {
      id: f.xmlUrl,
      uuid: f.uuid,
      xmlUrl: f.xmlUrl,
      title: f.title,
      htmlUrl: f.htmlUrl,
      categories: [...f.categories],
      total,
      unread,
    }
    nextFeeds.set(next.id, next)
    const prev = replica.feedsById.get(next.id)
    if (!prev || !sameFeed(prev, next)) {
      changed++
      dirtyFeeds.push(next)
    }
  }
  if (nextFeeds.size !== replica.feedsById.size) {
    changed += Math.abs(nextFeeds.size - replica.feedsById.size)
  }
  replica.feedsById = nextFeeds

  // invalidate the sorted view only when entry rows actually moved — a
  // zero-change pull keeps the cache hot
  if (dirtyEntries.size > 0 || pruned) sortedCache = null

  if (dirtyFeeds.length > 0) await db.putFeeds(dirtyFeeds)
  return { changed, skipped }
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

/** Focus / visibility / online: if paused on auth-expired, re-probe /health
 *  (throttled ~5s) — signing in from another tab or returning via bfcache
 *  clears the pause and flushes the outbox automatically. Otherwise sync. */
async function recoverThenSync(): Promise<void> {
  if (status === 'auth-expired') {
    const now = Date.now()
    if (now - lastAuthProbe < AUTH_REPROBE_MS) return
    lastAuthProbe = now
    if (await authSessionDead()) return // still dead — banner stays
    setStatus('idle')
  }
  await drainOutbox()
  void pullSync()
}

/** Raised by the api layer's watchForAuthDeath: pause sync, keep offline
 *  reading and queued toggles alive, banner instead of redirecting. */
export function notifyAuthExpired(): void {
  lastAuthProbe = Date.now()
  setStatus('auth-expired')
}

// --- quarantine actions -------------------------------------------------------

/** Retry every quarantined op (banner button). */
export async function retryQuarantined(): Promise<void> {
  const store = db ?? (await whenOfflineReady(), db)
  if (!store) return
  const ops = await store.getAllOps()
  const dead = ops.filter((o) => o.quarantined)
  if (dead.length === 0) return
  for (const op of dead) {
    op.quarantined = false
    op.error = undefined
    op.attempts = 0
    await store.putOp(op)
  }
  quarantined = 0
  quarantineMessage = null
  quarantineDismissed = false
  pending += dead.length
  emit()
  void drainOutbox()
}

/** Hide the quarantine banner (ops stay parked until retried). The parked
 *  optimistic marks can never reach the server, so drop the sync cursor —
 *  the next pull is a full resync that converges the replica to server
 *  truth. */
export async function dismissQuarantine(): Promise<void> {
  const store = db ?? (await whenOfflineReady(), db)
  quarantineDismissed = true
  emit()
  await store?.setMeta('lastSyncAt', undefined)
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
  db = null
  replica = { hydrated: false, feedsById: new Map(), entriesById: new Map() }
  sortedCache = null
  status = 'booting'
  pending = 0
  quarantined = 0
  quarantineMessage = null
  quarantineDismissed = false
  lastAuthProbe = 0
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
