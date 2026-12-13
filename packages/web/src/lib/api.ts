/** MemoGarden platform client — the webapp-mode slice of the Semantic API
 *  (client-platform spec §11.2/§11.4): the app is served at `/apps/readly/`
 *  on the platform origin and talks to the platform directly — `POST /mg`
 *  for data, `/auth/session` for the BFF cookie session. No API key, no
 *  readly server: the browser IS the client.
 *
 * Transport is `POST /mg` with the session cookie + X-MG-CSRF (double-submit;
 * see session.ts). Query results come newest-`realized_at` first with a hard
 * 100/page cap and NO field projection — every Entry row carries the full
 * article body — so callers page via `start_index` and request as few rows
 * as possible; that ordering is what makes the offline orchestrator's
 * newest-first top-up walk (and its high-water stop rule) work.
 */

import { AUTH_SESSION_PATH, cachedCsrfToken, raiseSessionDead, setCachedCsrfToken, watchForAuthDeath } from './session.js'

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

// --- view-model types (the replica reads depend on these shapes) ------------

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

export interface EntriesParams {
  unread?: boolean
  feed?: string
  limit?: number
  offset?: number
}

// --- platform wire types -----------------------------------------------------

/** One MemoGarden fact row (query op). No field projection: `data` carries
 *  the whole article body for Entry facts. */
export interface MemoFactRow {
  uuid: string
  type: string
  data: Record<string, unknown>
  metadata?: Record<string, unknown> | null
  realized_at?: string | null
  canonical_at?: string | null
}

/** One page of a fact query — `total` is the count of ALL matching rows. */
export interface FactQueryPage {
  results: MemoFactRow[]
  total: number
}

/** The BFF session user (GET/POST /auth/session). */
export interface SessionUser {
  id: string | number
  username: string
  is_admin: boolean
  [key: string]: unknown
}

export interface SessionInfo {
  user: SessionUser
  /** Rolling double-submit token; absent when the platform declined to
   *  renew it (the csrf cookie is the other half of the pair). */
  csrf_token?: string
}

export const MG_PATH = '/mg'
export const MG_TIMEOUT_MS = 60_000
export const MAX_PAGE_SIZE = 100

// --- error parsing -----------------------------------------------------------

/** The error envelope comes in three shapes and this must tolerate all of
 *  them: (a) `{ok: false, error: {type, message}}` (semantic level), (b)
 *  `{error: {type, message, details: {code}}}` with no `ok` (raised from
 *  before_request — 401 AuthenticationError, 403 PermissionDenied), (c)
 *  non-JSON / empty body. Code falls out as details.code ?? error.code ??
 *  top-level code ?? 'http'. */
export function parseApiError(body: unknown, res: Response): ApiError {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const err =
    o && typeof o.error === 'object' && o.error !== null ? (o.error as Record<string, unknown>) : null
  const details =
    err && typeof err.details === 'object' && err.details !== null
      ? (err.details as Record<string, unknown>)
      : null
  const message = (typeof err?.message === 'string' && err.message) || `${res.status} ${res.statusText}`
  const code =
    (typeof details?.code === 'string' && details.code) ||
    (typeof err?.code === 'string' && err.code) ||
    (typeof o?.code === 'string' && o.code) ||
    'http'
  return new ApiError(message, res.status, code)
}

/** An explicit 401 from the platform — the session is dead (login time). */
export function isSessionDeadError(e: unknown): e is ApiError {
  return e instanceof ApiError && e.status === 401
}

/** 403 PermissionDenied with the csrf before_request code — the double-submit
 *  pair went stale; refresh via /auth/session and retry once. */
export function isCsrfError(e: unknown): e is ApiError {
  return e instanceof ApiError && e.status === 403 && e.code === 'csrf_failed'
}

// --- transport -----------------------------------------------------------------

interface RawOpts {
  method?: 'GET' | 'POST'
  json?: unknown
  /** An explicit 401 normally raises the session-dead handler (the platform
   *  itself says the session is gone). Suppressed for the login call — a bad
   *  credentials 401 is a form error, not a dead session. */
  raiseOn401?: boolean
}

interface RawReply {
  res: Response
  body: unknown
}

async function raw(path: string, opts: RawOpts = {}): Promise<RawReply> {
  const unsafe = opts.method === 'POST'
  const headers: Record<string, string> = {}
  if (unsafe) {
    headers['content-type'] = 'application/json'
    const csrf = cachedCsrfToken()
    if (csrf) headers['X-MG-CSRF'] = csrf
  }
  let res: Response
  try {
    res = await fetch(path, {
      method: opts.method ?? 'GET',
      headers,
      body: unsafe ? JSON.stringify(opts.json ?? {}) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(MG_TIMEOUT_MS),
    })
  } catch (e) {
    // network-level death: offline, platform down — or a dead session, which
    // the probe detects and surfaces as the auth-expired pause
    watchForAuthDeath(e)
    throw e
  }
  const body: unknown = await res.json().catch(() => null) // shape (c): non-JSON / empty
  return { res, body }
}

function throwIfHttpError(reply: RawReply, raiseOn401: boolean): void {
  if (reply.res.ok) return
  const err = parseApiError(reply.body, reply.res)
  if (err.status === 401 && raiseOn401) raiseSessionDead()
  throw err
}

/** One /mg op attempt: POST the op JSON, require `{ok: true}` on a 2xx, and
 *  return `result`. An explicit 401 raises the session-dead handler. */
async function mgAttempt<T>(op: Record<string, unknown>): Promise<T> {
  const reply = await raw(MG_PATH, { method: 'POST', json: op })
  throwIfHttpError(reply, true)
  const env = reply.body as { ok?: unknown; result?: unknown } | null
  if (!env || env.ok !== true) {
    // 2xx but not the /mg envelope — malformed; fall back to status text
    throw new ApiError(`${reply.res.status} ${reply.res.statusText}`, reply.res.status, 'http')
  }
  return env.result as T
}

/** One /mg op with the csrf stale-token dance: on `403 csrf_failed`, refresh
 *  the double-submit pair via GET /auth/session and retry ONCE. If the
 *  refresh fails or cannot yield a token, rethrow the original error. */
async function mg<T>(op: Record<string, unknown>): Promise<T> {
  try {
    return await mgAttempt<T>(op)
  } catch (e) {
    if (!isCsrfError(e)) throw e
    try {
      await introspect()
    } catch {
      throw e // refresh failed (likely a dead session) — surface the original
    }
    if (!cachedCsrfToken()) throw e // refresh yielded no token — same call
    return await mgAttempt<T>(op) // a second csrf_failed propagates: no loops
  }
}

async function sessionCall(method: 'GET' | 'POST', opts: RawOpts & { json?: unknown } = {}): Promise<SessionInfo> {
  const reply = await raw(AUTH_SESSION_PATH, { ...opts, method })
  throwIfHttpError(reply, opts.raiseOn401 ?? true)
  const info = reply.body as SessionInfo | null
  if (!info || typeof info !== 'object' || !info.user || typeof info.user !== 'object') {
    throw new ApiError(`${reply.res.status} ${reply.res.statusText}`, reply.res.status, 'http')
  }
  setCachedCsrfToken(typeof info.csrf_token === 'string' && info.csrf_token ? info.csrf_token : null)
  return info
}

/** Who am I — also the session probe and the csrf refresher (the retry path
 *  in `mg` uses the standalone fn). */
function introspect(): Promise<SessionInfo> {
  return sessionCall('GET')
}

// --- typed client ----------------------------------------------------------------

/** Typed client over the MemoGarden platform (the browser-side port of the
 *  readly server's MemoClient). */
export const api = {
  /** Page through facts of one type newest-first, handing each page to
   *  `onPage`. `onPage` returns false to stop early — the offline
   *  orchestrator's top-up walk uses that for its high-water stop rule.
   *  Resolves with the last-seen total. */
  queryFacts: async (
    type: string,
    onPage: (page: FactQueryPage) => boolean | void,
    { pageSize = MAX_PAGE_SIZE }: { pageSize?: number } = {},
  ): Promise<number> => {
    const size = Math.min(pageSize, MAX_PAGE_SIZE)
    let start = 0
    let total = 0
    for (;;) {
      const result = await mg<Partial<FactQueryPage>>({
        op: 'query',
        target_type: 'fact',
        type,
        start_index: start,
        count: size,
      })
      const rows = Array.isArray(result.results) ? result.results : []
      if (typeof result.total === 'number') total = result.total
      if (onPage({ results: rows, total }) === false) return total
      if (rows.length < size) return total
      start += size
    }
  },

  /** ONE-row query — the cheap change detector that keeps the 60s idle pull
   *  from downloading full article bodies. `{total, newestUuid}` catches
   *  both additions and supersede-and-replace (total unchanged, uuid new). */
  factProbe: async (type: string): Promise<{ total: number; newestUuid: string | null }> => {
    const result = await mg<Partial<FactQueryPage>>({
      op: 'query',
      target_type: 'fact',
      type,
      start_index: 0,
      count: 1,
    })
    const rows = Array.isArray(result.results) ? result.results : []
    return { total: typeof result.total === 'number' ? result.total : 0, newestUuid: rows[0]?.uuid ?? null }
  },

  /** Content search → fact uuids, capped. The search handler returns full
   *  fact rows under `result.results` (or a bare array); parsing stays
   *  defensive about shape. Currently unused by the UI (search runs on the
   *  local replica) — kept for parity with the server client. */
  searchFactUuids: async (query: string, limit = 50): Promise<string[]> => {
    const result = await mg<unknown>({ op: 'search', query, target_type: 'fact', coverage: 'content' })
    const rows: unknown[] = Array.isArray(result)
      ? result
      : Array.isArray((result as { results?: unknown } | null)?.results)
        ? (result as { results: unknown[] }).results
        : []
    const uuids: string[] = []
    for (const row of rows) {
      const uuid = typeof row === 'string' ? row : (row as MemoFactRow | null)?.uuid
      if (typeof uuid === 'string' && uuid) uuids.push(uuid)
      if (uuids.length >= limit) break
    }
    return uuids
  },

  /** Who am I — also the session probe and the csrf refresher. */
  introspect: () => introspect(),

  /** BFF login. A 401 here is BAD CREDENTIALS, not a dead session — it must
   *  not raise the session-dead handler. */
  login: (username: string, password: string) =>
    sessionCall('POST', { json: { username, password }, raiseOn401: false }),
}
