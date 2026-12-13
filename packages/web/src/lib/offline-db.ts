/** Local IndexedDB replica storage — the `readly-offline` database.
 *
 * Stores:
 *   feeds   (keyPath 'id' — the subscription xml_url)
 *   entries (keyPath 'id' — the entry fact uuid, full row incl. body)
 *   meta    (keyPath 'key' — sync cursors)
 *   outbox  (keyPath 'seq', autoIncrement, unique opId index — pending
 *            read/unread mutations, FIFO by seq)
 *
 * jsdom has no indexedDB and some browsers run in contexts where it is
 * unavailable, so a plain in-memory backend with the identical interface
 * backs those cases. Both backends serialize the same rows, so the sync
 * orchestrator never branches on which one is live.
 */

export interface StoredFeed {
  id: string
  uuid: string
  xmlUrl: string
  title: string
  htmlUrl: string | null
  categories: string[]
  total: number
  unread: number
}

export interface StoredEntry {
  id: string
  uuid: string
  feed: string
  feedTitle: string | null
  entryId: string
  title: string
  link: string | null
  published: string | null
  author: string | null
  snippet: string
  canonicalAt: string
  description: string
  contentType: string
  read: boolean
}

export interface StoredOp {
  /** Assigned by the store on enqueue (outbox keyPath, autoIncrement). */
  seq?: number
  opId: string
  kind: 'read' | 'unread'
  uuids: string[]
  enqueuedAt: string
  attempts: number
  /** Permanent (4xx) failures park here so the queue keeps flowing. */
  quarantined: boolean
  error?: string
}

export interface OfflineBackend {
  readonly kind: 'idb' | 'memory'
  getAllFeeds(): Promise<StoredFeed[]>
  putFeeds(feeds: StoredFeed[]): Promise<void>
  /** Remove exactly the rows passed (a wholesale feed replacement must also
   *  persist its vanishings, or a cold boot resurrects dropped feeds). */
  deleteFeeds(ids: string[]): Promise<void>
  getAllEntries(): Promise<StoredEntry[]>
  /** Dirty-only write: exactly the rows passed, nothing else. */
  putEntries(entries: StoredEntry[]): Promise<void>
  getMeta(key: string): Promise<unknown>
  setMeta(key: string, value: unknown): Promise<void>
  /** FIFO append; resolves with the assigned seq. */
  enqueueOp(op: Omit<StoredOp, 'seq'>): Promise<number>
  /** All ops, seq ascending (drain order). */
  getAllOps(): Promise<StoredOp[]>
  putOp(op: StoredOp): Promise<void>
  deleteOps(seqs: number[]): Promise<void>
}

const DB_NAME = 'readly-offline'
const DB_VERSION = 1

function requestAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('indexedDB request failed'))
  })
}

class IdbBackend implements OfflineBackend {
  readonly kind = 'idb' as const

  private constructor(private readonly db: IDBDatabase) {}

  static open(): Promise<IdbBackend> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains('feeds')) db.createObjectStore('feeds', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' })
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' })
        if (!db.objectStoreNames.contains('outbox')) {
          const store = db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true })
          store.createIndex('opId', 'opId', { unique: true })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        // another tab upgrading later must not leave us holding a closed db
        db.onversionchange = () => db.close()
        resolve(new IdbBackend(db))
      }
      req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'))
      req.onblocked = () => reject(new Error('indexedDB open blocked'))
    })
  }

  private async tx<T>(stores: string[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => T | Promise<T>): Promise<T> {
    const t = this.db.transaction(stores, mode)
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve()
      t.onabort = () => reject(t.error ?? new Error('indexedDB transaction aborted'))
      t.onerror = () => reject(t.error ?? new Error('indexedDB transaction failed'))
    })
    const value = await fn(t)
    await done
    return value
  }

  getAllFeeds(): Promise<StoredFeed[]> {
    return this.tx(['feeds'], 'readonly', (t) => requestAsPromise(t.objectStore('feeds').getAll() as IDBRequest<StoredFeed[]>))
  }

  putFeeds(feeds: StoredFeed[]): Promise<void> {
    return this.tx(['feeds'], 'readwrite', async (t) => {
      const store = t.objectStore('feeds')
      for (const f of feeds) store.put(f)
    })
  }

  deleteFeeds(ids: string[]): Promise<void> {
    return this.tx(['feeds'], 'readwrite', async (t) => {
      const store = t.objectStore('feeds')
      for (const id of ids) store.delete(id)
    })
  }

  getAllEntries(): Promise<StoredEntry[]> {
    return this.tx(['entries'], 'readonly', (t) =>
      requestAsPromise(t.objectStore('entries').getAll() as IDBRequest<StoredEntry[]>),
    )
  }

  putEntries(entries: StoredEntry[]): Promise<void> {
    return this.tx(['entries'], 'readwrite', async (t) => {
      const store = t.objectStore('entries')
      for (const e of entries) store.put(e)
    })
  }

  getMeta(key: string): Promise<unknown> {
    return this.tx(['meta'], 'readonly', async (t) => {
      const row = (await requestAsPromise(t.objectStore('meta').get(key) as IDBRequest<{ key: string; value: unknown } | undefined>)) as
        | { key: string; value: unknown }
        | undefined
      return row?.value
    })
  }

  setMeta(key: string, value: unknown): Promise<void> {
    return this.tx(['meta'], 'readwrite', (t) => {
      t.objectStore('meta').put({ key, value })
    })
  }

  enqueueOp(op: Omit<StoredOp, 'seq'>): Promise<number> {
    return this.tx(['outbox'], 'readwrite', async (t) => {
      const seq = await requestAsPromise(t.objectStore('outbox').add(op) as IDBRequest<number>)
      return seq
    })
  }

  getAllOps(): Promise<StoredOp[]> {
    // getAll on a keyPath store returns rows in primary-key (seq) order
    return this.tx(['outbox'], 'readonly', (t) => requestAsPromise(t.objectStore('outbox').getAll() as IDBRequest<StoredOp[]>))
  }

  putOp(op: StoredOp): Promise<void> {
    return this.tx(['outbox'], 'readwrite', (t) => {
      t.objectStore('outbox').put(op)
    })
  }

  deleteOps(seqs: number[]): Promise<void> {
    return this.tx(['outbox'], 'readwrite', async (t) => {
      const store = t.objectStore('outbox')
      for (const seq of seqs) store.delete(seq)
    })
  }
}

export class MemoryBackend implements OfflineBackend {
  readonly kind = 'memory' as const
  private readonly feeds = new Map<string, StoredFeed>()
  private readonly entries = new Map<string, StoredEntry>()
  private readonly meta = new Map<string, unknown>()
  private ops: StoredOp[] = []
  private nextSeq = 1

  getAllFeeds(): Promise<StoredFeed[]> {
    return Promise.resolve([...this.feeds.values()])
  }

  async putFeeds(feeds: StoredFeed[]): Promise<void> {
    for (const f of feeds) this.feeds.set(f.id, { ...f })
  }

  async deleteFeeds(ids: string[]): Promise<void> {
    for (const id of ids) this.feeds.delete(id)
  }

  getAllEntries(): Promise<StoredEntry[]> {
    return Promise.resolve([...this.entries.values()])
  }

  async putEntries(entries: StoredEntry[]): Promise<void> {
    for (const e of entries) this.entries.set(e.id, { ...e })
  }

  async getMeta(key: string): Promise<unknown> {
    return this.meta.get(key)
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    this.meta.set(key, value)
  }

  async enqueueOp(op: Omit<StoredOp, 'seq'>): Promise<number> {
    const seq = this.nextSeq++
    this.ops.push({ ...op, uuids: [...op.uuids], seq })
    return seq
  }

  async getAllOps(): Promise<StoredOp[]> {
    return this.ops.map((o) => ({ ...o, uuids: [...o.uuids] })).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  }

  async putOp(op: StoredOp): Promise<void> {
    this.ops = this.ops.map((o) => (o.seq === op.seq ? { ...op, uuids: [...op.uuids] } : o))
  }

  async deleteOps(seqs: number[]): Promise<void> {
    const gone = new Set(seqs)
    this.ops = this.ops.filter((o) => !gone.has(o.seq as number))
  }

  /** Test isolation: wipe everything (the IDB backend is per-origin and
   *  survives reloads; tests reset instead). */
  async __clearForTests(): Promise<void> {
    this.feeds.clear()
    this.entries.clear()
    this.meta.clear()
    this.ops = []
    this.nextSeq = 1
  }
}

/** Best-effort durability: ask the browser to keep the replica across
 *  eviction pressure. Silently ignored where unsupported. */
function requestPersistentStorage(): void {
  try {
    navigator.storage?.persist?.().catch(() => {})
  } catch {
    /* ignore */
  }
}

/** Open readly-offline; falls back to memory when indexedDB is absent
 *  (jsdom, lock-down browsers) or fails to open. */
export async function openOfflineDb(): Promise<OfflineBackend> {
  requestPersistentStorage()
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB
  if (!factory) return new MemoryBackend()
  try {
    return await IdbBackend.open()
  } catch {
    return new MemoryBackend()
  }
}
