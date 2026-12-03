import { watchForAuthDeath } from './session.js'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export interface Feed {
  uuid: string
  xmlUrl: string
  title: string
  htmlUrl: string | null
  categories: string[]
  total: number
  unread: number
}

export interface FeedsPayload {
  feeds: Feed[]
  totals: { feeds: number; entries: number; unread: number }
}

export interface EntryRow {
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
  read: boolean
}

export interface EntriesPayload {
  entries: EntryRow[]
  total: number
  offset: number
  limit: number
}

export interface EntryDetail extends EntryRow {
  description: string
  contentType: string
}

/** GET /api/sync — offline-replica pull: feeds + FULL entries (bodies), with
 *  read flags on every row. `reset` is true when this was a full snapshot
 *  (no `since` cursor) as opposed to an incremental slice. `syncCursor` is
 *  the instant the next pull should pass as `since` (server-side it is
 *  captured before the slice is computed); `readChanges` carries cross-device
 *  read/unread toggles (empty on full snapshots — rows already carry their
 *  flags). */
export interface SyncPayload {
  version: string
  serverTime: string
  syncCursor?: string
  reset: boolean
  feeds: Feed[]
  totals: { feeds: number; entries: number; unread: number }
  entries: EntryDetail[]
  readChanges?: Array<{ uuid: string; read: boolean }>
}

export interface EntriesParams {
  unread?: boolean
  feed?: string
  limit?: number
  offset?: number
}

async function get<T>(path: string): Promise<T> {
  let res: Response
  try {
    res = await fetch(path)
  } catch (e) {
    // network-level death: offline, tunnel down — or a dead Cloudflare
    // Access session, which the probe detects and surfaces
    watchForAuthDeath(e)
    throw e
  }
  const body = (await res.json().catch(() => null)) as ({ ok: true } & T) | { ok: false; error: string; code?: string } | null
  if (!res.ok || !body || body.ok !== true) {
    throw new ApiError(
      body && 'error' in body ? body.error : res.statusText,
      res.status,
      (body as { code?: string } | null)?.code ?? 'http',
    )
  }
  return body as T
}

async function post<T>(path: string, payload: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch (e) {
    watchForAuthDeath(e)
    throw e
  }
  const body = (await res.json().catch(() => null)) as ({ ok: true } & T) | { ok: false; error: string; code?: string } | null
  if (!res.ok || !body || body.ok !== true) {
    throw new ApiError(
      body && 'error' in body ? body.error : res.statusText,
      res.status,
      (body as { code?: string } | null)?.code ?? 'http',
    )
  }
  return body as T
}

export function entriesParamsQuery(params: EntriesParams): string {
  const q = new URLSearchParams()
  if (params.unread) q.set('unread', '1')
  if (params.feed) q.set('feed', params.feed)
  if (params.limit !== undefined) q.set('limit', String(params.limit))
  if (params.offset !== undefined) q.set('offset', String(params.offset))
  const s = q.toString()
  return s ? `?${s}` : ''
}

/** Typed thin client over the readly server API. */
export const api = {
  feeds: () => get<FeedsPayload>('/api/feeds'),
  entries: (params: EntriesParams = {}) => get<EntriesPayload>(`/api/entries${entriesParamsQuery(params)}`),
  entry: (uuid: string) => get<{ entry: EntryDetail }>(`/api/entries/${encodeURIComponent(uuid)}`).then((b) => b.entry),
  markRead: (uuids: string[]) => post<{ marked: number; unknown: number }>('/api/read', { uuids }),
  markUnread: (uuids: string[]) => post<{ marked: number; unknown: number }>('/api/unread', { uuids }),
  search: (q: string) => get<{ entries: EntryRow[]; query: string }>(`/api/search?q=${encodeURIComponent(q)}`),
  /** Replica pull — full snapshot, or an incremental slice since an ISO
   *  instant (server keys it on realization time). */
  pull: (since?: string) =>
    get<SyncPayload>(`/api/sync${since ? `?since=${encodeURIComponent(since)}` : ''}`),
  sync: () => post<{ ok: true }>('/api/sync', {}),
}
