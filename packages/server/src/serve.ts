/** readly serve — static host for the PWA bundle + a small JSON API over
 *  the entry cache and read state. One origin, loopback-only bind: on the
 *  public path Cloudflare Access gates the tunnel before anything reaches
 *  here (tada precedent: the server itself stays zero-auth).
 *
 * Endpoints (all under /api):
 *   GET  /health              — probe target for the service worker + session watch
 *   GET  /api/feeds           — subscriptions + unread/total counts
 *   GET  /api/entries         — trimmed list rows (?unread=1&feed=<xml_url>&limit=&offset=)
 *   GET  /api/entries/<uuid>  — full row incl. description + content_type
 *   POST /api/read            — {uuids:[...]} mark read (idempotent)
 *   POST /api/unread          — {uuids:[...]} mark unread (idempotent)
 *   GET  /api/search?q=       — MemoGarden content search mapped onto the cache
 *   GET  /api/sync            — offline-replica pull: feeds + FULL entries
 *                               (?since=<iso> for an incremental slice keyed
 *                               on absorption time, with a 60s overlap margin,
 *                               plus cross-device readChanges; default = full
 *                               snapshot)
 *   POST /api/sync            — force a cache refresh
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { absorbedMsOf, EntryCache, type ReadlyEntry, type ReadlyFeed } from './cache.js'
import { MemoClient, type MemoSource } from './memo.js'
import { ReadStateStore } from './state.js'
import { VERSION } from './version.js'

export const DEFAULT_PORT = 7428

export const DEFAULT_DATA_DIR =
  process.env.READLY_DATA_DIR ?? path.join(process.env.HOME ?? '', '.local', 'share', 'readly')

/** MemoGarden sweeps hourly; a 5-minute cache top-up keeps readly current
 *  without leaning on the API between sweeps. */
const SYNC_INTERVAL_MS = 5 * 60_000

/** How far an incremental /api/sync reaches back past the client's cursor.
 *  Clients dedupe identical rows for free (zero dirty writes), so generous
 *  overlap is cheap insurance against same-ms cursor collisions and rows
 *  absorbed between the cursor being written and the filter running. */
const SYNC_OVERLAP_MS = 60_000

const MAX_BODY_BYTES = 1_000_000

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

export interface ServeHandle {
  port: number
  /** Resolves after the first sync attempt (success or failure). */
  whenReady: Promise<void>
  close(): Promise<void>
}

export interface ServeOptions {
  port?: number
  /** Built web bundle; defaults to the sibling @readly/web dist. */
  webDist?: string
  /** State directory; defaults to READLY_DATA_DIR or ~/.local/share/readly. */
  dataDir?: string
  /** MemoGarden client; defaults to env-configured MemoClient. */
  memo?: MemoSource
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** List rows carry no body — descriptions only travel via /api/entries/<uuid>. */
function trimEntry(e: ReadlyEntry, read: boolean) {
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
    read,
  }
}

export async function startServe(opts: ServeOptions = {}): Promise<ServeHandle> {
  const dataDir = opts.dataDir ?? DEFAULT_DATA_DIR
  const state = ReadStateStore.open(dataDir)
  const cache = new EntryCache()
  const memo = opts.memo ?? new MemoClient()
  const webDist =
    opts.webDist ??
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist')

  let bootError: string | null = null
  let booted = false
  const sync = async (label: string): Promise<void> => {
    try {
      const stats = await cache.sync(memo)
      booted = true
      bootError = null
      console.log(
        `sync(${label}) entries=${stats.entries} feeds=${stats.feeds} fresh=${stats.freshEntries} pages=${stats.pages}`,
      )
    } catch (e) {
      bootError = (e as Error).message
      console.error(`sync(${label}) failed: ${bootError}`)
    }
  }
  const whenReady = sync('boot').then(() => undefined)

  /** Subscriptions + unread/total counts, shared by /api/feeds and /api/sync. */
  const computeFeeds = (): { feeds: Array<ReadlyFeed & { total: number; unread: number }>; unread: number } => {
    const feeds = [...cache.feeds.values()]
      .map((f) => {
        let total = 0
        let unread = 0
        for (const e of cache.list) {
          if (e.feed !== f.xmlUrl) continue
          total++
          if (!state.isRead(e.key)) unread++
        }
        return { ...f, total, unread }
      })
      .sort((a, b) => a.title.localeCompare(b.title))
    const unread = cache.list.reduce((n, e) => n + (state.isRead(e.key) ? 0 : 1), 0)
    return { feeds, unread }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { ok: true, readly: true, version: VERSION, root: dataDir, memo: memo.baseUrl })
      }

      // List endpoints have nothing to serve until the first sync lands —
      // say so instead of answering empty lists (a cached empty shell is a
      // lie that reads as "no articles"). POST /api/sync is exempt: it
      // triggers the sync itself.
      if (
        url.pathname.startsWith('/api/') &&
        !booted &&
        !(url.pathname === '/api/sync' && req.method === 'POST')
      ) {
        return json(res, 503, {
          ok: false,
          error: bootError ? `memogarden sync failed: ${bootError}` : 'booting — first memogarden sync in flight',
          code: 'booting',
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/feeds') {
        const { feeds, unread } = computeFeeds()
        return json(res, 200, {
          ok: true,
          feeds,
          totals: { feeds: feeds.length, entries: cache.entries.size, unread },
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/entries') {
        const unreadOnly = url.searchParams.get('unread') === '1'
        const feed = url.searchParams.get('feed')
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500)
        const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0)
        const filtered = cache.list.filter(
          (e) => (!unreadOnly || !state.isRead(e.key)) && (!feed || e.feed === feed),
        )
        const entries = filtered
          .slice(offset, offset + limit)
          .map((e) => trimEntry(e, state.isRead(e.key)))
        return json(res, 200, { ok: true, entries, total: filtered.length, offset, limit })
      }

      const entryMatch = /^\/api\/entries\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && entryMatch) {
        const e = cache.entries.get(decodeURIComponent(entryMatch[1]))
        if (!e) return json(res, 404, { ok: false, error: 'no such entry', code: 'not_found' })
        const read = state.isRead(e.key)
        return json(res, 200, {
          ok: true,
          entry: { ...trimEntry(e, read), description: e.description, contentType: e.contentType },
        })
      }

      if (req.method === 'POST' && (url.pathname === '/api/read' || url.pathname === '/api/unread')) {
        let body: { uuids?: unknown }
        try {
          body = JSON.parse(await readBody(req))
        } catch {
          return json(res, 400, { ok: false, error: 'invalid JSON body', code: 'validation' })
        }
        const uuids = Array.isArray(body.uuids)
          ? body.uuids.filter((u): u is string => typeof u === 'string')
          : []
        if (uuids.length === 0) {
          return json(res, 400, { ok: false, error: 'uuids[] required', code: 'validation' })
        }
        const keys: string[] = []
        let unknown = 0
        for (const u of uuids) {
          const e = cache.entries.get(u)
          if (e) keys.push(e.key)
          else unknown++
        }
        const read = url.pathname === '/api/read'
        const marked = state.mark(keys, read)
        console.log(`${read ? 'read' : 'unread'} marked=${marked} unknown=${unknown}`)
        return json(res, 200, { ok: true, marked, unknown })
      }

      if (req.method === 'GET' && url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') ?? '').trim()
        if (!q) return json(res, 400, { ok: false, error: 'q required', code: 'validation' })
        const uuids = await memo.searchFactUuids(q, 50)
        const seen = new Set<string>()
        const entries: ReadlyEntry[] = []
        for (const u of uuids) {
          if (seen.has(u)) continue
          const e = cache.entries.get(u)
          if (e) {
            seen.add(u)
            entries.push(e)
          }
        }
        return json(res, 200, {
          ok: true,
          query: q,
          entries: entries.map((e) => trimEntry(e, state.isRead(e.key))),
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/sync') {
        // Offline-replica pull. Full snapshot by default; ?since=<iso> hands
        // back an incremental slice + read-state changes:
        //   entries     — rows ABSORBED after `since - 60s` (absorption time,
        //                 not realization time: a row can land in the cache
        //                 minutes after MemoGarden realized it, and a cursor
        //                 that outruns absorption would skip it forever).
        //                 Inclusive comparison + the overlap margin make
        //                 same-ms timestamps safe; clients dedupe identical
        //                 rows into zero dirty writes.
        //   readChanges — read/unread toggles (keyed by uuid) recorded after
        //                 the same overlap instant, so device B learns device
        //                 A's marks even when no new entries arrived.
        // syncCursor is the server time captured BEFORE any of this — the
        // next pull's `since`. Anything absorbed later carries absorbedAt >
        // cursor, so it is guaranteed to ride the next slice.
        const serverTime = new Date().toISOString()
        const sinceRaw = url.searchParams.get('since')
        const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN
        const since = Number.isNaN(sinceMs) ? null : sinceMs
        const overlapSince = since === null ? null : since - SYNC_OVERLAP_MS
        const { feeds, unread } = computeFeeds()
        const entries = cache.list
          .filter((e) => overlapSince === null || absorbedMsOf(e) >= overlapSince)
          .map((e) => ({
            ...trimEntry(e, state.isRead(e.key)),
            description: e.description,
            contentType: e.contentType,
          }))
        const readChanges: Array<{ uuid: string; read: boolean }> = []
        if (overlapSince !== null) {
          const uuidByKey = new Map(cache.list.map((e) => [e.key, e.uuid]))
          for (const ch of state.changesSince(overlapSince)) {
            const uuid = uuidByKey.get(ch.key)
            if (uuid) readChanges.push({ uuid, read: ch.read })
          }
        }
        return json(res, 200, {
          ok: true,
          version: VERSION,
          serverTime,
          syncCursor: serverTime,
          reset: since === null,
          feeds,
          totals: { feeds: feeds.length, entries: cache.entries.size, unread },
          entries,
          readChanges,
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/sync') {
        await sync('manual')
        if (bootError) return json(res, 502, { ok: false, error: bootError, code: 'memo_error' })
        return json(res, 200, { ok: true })
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        return await serveStatic(res, webDist, url.pathname)
      }

      res.writeHead(405, { allow: 'GET, HEAD, POST' })
      res.end()
    } catch (e) {
      json(res, 500, { ok: false, error: (e as Error).message, code: 'internal' })
    }
  })

  const port = opts.port ?? (Number(process.env.READLY_PORT) || DEFAULT_PORT)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  const timer = setInterval(() => void sync('periodic'), SYNC_INTERVAL_MS)
  timer.unref()

  return {
    port: (server.address() as { port: number }).port,
    whenReady,
    close: () =>
      new Promise((resolve, reject) => {
        clearInterval(timer)
        server.close((e) => (e ? reject(e) : resolve()))
      }),
  }
}

async function serveStatic(res: ServerResponse, webDist: string, pathname: string): Promise<void> {
  let webDistStat
  try {
    webDistStat = await fs.stat(webDist)
  } catch {
    return json(res, 503, {
      ok: false,
      error: `web bundle not found at ${webDist} — build it with: npm run build -w @readly/web`,
    })
  }
  if (!webDistStat.isDirectory()) {
    return json(res, 503, { ok: false, error: `web bundle path is not a directory: ${webDist}` })
  }

  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '')
  let file = path.resolve(webDist, rel)
  if (!file.startsWith(webDist + path.sep) && file !== webDist) {
    return json(res, 403, { ok: false, error: 'forbidden' })
  }

  let stat = await fs.stat(file).catch(() => null)
  if (!stat || (stat.isDirectory() && !(stat = await fs.stat(path.join(file, 'index.html')).catch(() => null)))) {
    // SPA fallback for navigation-shaped paths only; a missing asset stays a 404.
    const hasExtension = path.extname(rel) !== ''
    if (hasExtension) return json(res, 404, { ok: false, error: `no such file: ${pathname}` })
    file = path.join(webDist, 'index.html')
    stat = await fs.stat(file).catch(() => null)
    if (!stat) return json(res, 404, { ok: false, error: `no such file: ${pathname}` })
  }
  const data = await fs.readFile(file)
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  })
  res.end(data)
}
