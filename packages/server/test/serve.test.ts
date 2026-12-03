/** Interface tests: a real readly server against a fake MemoGarden /mg
 *  upstream on an ephemeral port, driven over HTTP. */

import { createServer, type Server } from 'node:http'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServe, type ServeHandle } from '../src/serve.js'
import type { MemoFactRow } from '../src/memo.js'

function entryRow(uuid: string, feed = 'https://example.org/feed.xml', canonical: string): MemoFactRow {
  return {
    uuid,
    type: 'Entry',
    data: {
      entry_id: `id-${uuid}`,
      title: `Title ${uuid}`,
      link: `https://example.org/${uuid}`,
      published: canonical,
      author: 'Author',
      description: `<p>Body of ${uuid}</p>`,
      content_type: 'text/html',
    },
    metadata: { source: 'rss', feed, feed_title: 'Example Feed' },
    realized_at: canonical,
    canonical_at: canonical,
  }
}

const ENTRIES: MemoFactRow[] = [
  entryRow('e3', 'https://example.org/feed.xml', '2026-11-03T00:00:00+00:00'),
  entryRow('e2', 'https://example.org/feed.xml', '2026-11-02T00:00:00+00:00'),
  entryRow('e1', 'https://other.example/feed.xml', '2026-11-01T00:00:00+00:00'),
]
const SUBS: MemoFactRow[] = [
  { uuid: 's1', type: 'Subscription', data: { xml_url: 'https://example.org/feed.xml', title: 'Example Feed' }, metadata: {} },
  { uuid: 's2', type: 'Subscription', data: { xml_url: 'https://other.example/feed.xml', title: 'Other Feed' }, metadata: {} },
]

/** Fake /mg: query pages (pageSize 2, newest-first as given) + search. */
function fakeMemoServer(): Promise<Server> {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c))
    req.on('end', () => {
      const op = JSON.parse(body) as { op: string; type?: string; start_index?: number; count?: number; query?: string }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (op.op === 'query') {
        const pool = (op.type === 'Entry' ? ENTRIES : SUBS).slice(op.start_index ?? 0, (op.start_index ?? 0) + (op.count ?? 100))
        res.end(JSON.stringify({ ok: true, result: { results: pool, total: op.type === 'Entry' ? ENTRIES.length : SUBS.length } }))
        return
      }
      if (op.op === 'search') {
        const hit = ENTRIES.filter((r) => JSON.stringify(r.data).toLowerCase().includes((op.query ?? '').toLowerCase()))
        res.end(JSON.stringify({ ok: true, result: { results: hit } }))
        return
      }
      res.end(JSON.stringify({ ok: false, error: `unknown op ${op.op}` }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

describe('readly serve over HTTP', () => {
  let mg: Server
  let handle: ServeHandle
  let dataDir: string
  let base: string

  beforeAll(async () => {
    mg = await fakeMemoServer()
    const mgPort = (mg.address() as { port: number }).port
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'readly-serve-'))
    handle = await startServe({
      port: 0,
      dataDir,
      webDist: path.join(dataDir, 'no-web-dist'), // static deliberately missing
      memo: {
        baseUrl: `http://127.0.0.1:${mgPort}`,
        queryFacts: async (type, onPage) => {
          const pageSize = 2
          let start = 0
          for (;;) {
            const r = await fetch(`http://127.0.0.1:${mgPort}/mg`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ op: 'query', target_type: 'fact', type, start_index: start, count: pageSize }),
            })
            const body = (await r.json()) as { result: { results: MemoFactRow[]; total: number } }
            if (onPage(body.result) === false) return body.result.total
            if (body.result.results.length < pageSize) return body.result.total
            start += pageSize
          }
        },
        searchFactUuids: (query) =>
          fetch(`http://127.0.0.1:${mgPort}/mg`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'search', query, target_type: 'fact', coverage: 'content' }),
          }).then(async (r) => {
            const body = (await r.json()) as { result: { results: MemoFactRow[] } }
            return body.result.results.map((row) => row.uuid)
          }),
      },
    })
    await handle.whenReady
    base = `http://127.0.0.1:${handle.port}`
  })

  afterAll(async () => {
    await handle.close()
    await new Promise<void>((resolve) => mg.close(() => resolve()))
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('reports health', async () => {
    const res = await fetch(`${base}/health`)
    const body = (await res.json()) as { ok: boolean; readly: boolean; root: string }
    expect(res.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.readly).toBe(true)
    expect(body.root).toBe(dataDir)
  })

  it('serves feeds with counts', async () => {
    const res = await fetch(`${base}/api/feeds`)
    const body = (await res.json()) as { feeds: Array<{ xmlUrl: string; total: number; unread: number }>; totals: { unread: number; entries: number } }
    expect(body.feeds).toHaveLength(2)
    const other = body.feeds.find((f) => f.xmlUrl === 'https://other.example/feed.xml')
    expect(other?.total).toBe(1)
    expect(body.totals.entries).toBe(3)
    expect(body.totals.unread).toBe(3)
  })

  it('lists entries newest-first with trimmed rows', async () => {
    const res = await fetch(`${base}/api/entries`)
    const body = (await res.json()) as { entries: Array<{ uuid: string; snippet: string; read: boolean; description?: string }>; total: number }
    expect(body.total).toBe(3)
    expect(body.entries.map((e) => e.uuid)).toEqual(['e3', 'e2', 'e1'])
    expect(body.entries[0].snippet).toBe('Body of e3')
    expect(body.entries[0].read).toBe(false)
    expect(body.entries[0].description).toBeUndefined()
  })

  it('filters by feed and unread', async () => {
    const feedRes = await fetch(`${base}/api/entries?feed=${encodeURIComponent('https://other.example/feed.xml')}`)
    const feedBody = (await feedRes.json()) as { total: number; entries: string[] }
    expect(feedBody.total).toBe(1)

    await fetch(`${base}/api/read`, { method: 'POST', body: JSON.stringify({ uuids: ['e3', 'e2'] }) })
    const unreadRes = await fetch(`${base}/api/entries?unread=1`)
    const unreadBody = (await unreadRes.json()) as { entries: Array<{ uuid: string }>; total: number }
    expect(unreadBody.entries.map((e) => e.uuid)).toEqual(['e1'])
    expect(unreadBody.total).toBe(1)
  })

  it('serves full entry content and reflects read state', async () => {
    const res = await fetch(`${base}/api/entries/e3`)
    const body = (await res.json()) as { entry: { description: string; contentType: string; read: boolean } }
    expect(body.entry.description).toContain('Body of e3')
    expect(body.entry.contentType).toBe('text/html')
    expect(body.entry.read).toBe(true) // marked in the previous test

    const missing = await fetch(`${base}/api/entries/nope`)
    expect(missing.status).toBe(404)
  })

  it('marks unread idempotently and reports unknown uuids', async () => {
    const res = await fetch(`${base}/api/unread`, { method: 'POST', body: JSON.stringify({ uuids: ['e3', 'ghost'] }) })
    const body = (await res.json()) as { marked: number; unknown: number }
    expect(body.marked).toBe(1)
    expect(body.unknown).toBe(1)

    const again = await fetch(`${base}/api/unread`, { method: 'POST', body: JSON.stringify({ uuids: ['e3'] }) })
    expect(((await again.json()) as { marked: number }).marked).toBe(0)
  })

  it('maps search hits onto the cache', async () => {
    const res = await fetch(`${base}/api/search?q=body%20of%20e1`)
    const body = (await res.json()) as { entries: Array<{ uuid: string }> }
    expect(body.entries.map((e) => e.uuid)).toEqual(['e1'])
  })

  it('rejects invalid mark bodies', async () => {
    const noBody = await fetch(`${base}/api/read`, { method: 'POST', body: '{}' })
    expect(noBody.status).toBe(400)
    const badJson = await fetch(`${base}/api/read`, { method: 'POST', body: '{oops' })
    expect(badJson.status).toBe(400)
  })

  it('serves a full offline-replica snapshot on GET /api/sync', async () => {
    const res = await fetch(`${base}/api/sync`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      version: string
      serverTime: string
      reset: boolean
      feeds: Array<{ xmlUrl: string; total: number; unread: number }>
      totals: { feeds: number; entries: number; unread: number }
      entries: Array<{ uuid: string; description: string; contentType: string; read: boolean }>
    }
    expect(body.ok).toBe(true)
    expect(body.version).toBeTruthy()
    expect(Number.isNaN(Date.parse(body.serverTime))).toBe(false)
    expect(body.reset).toBe(true)
    expect(body.feeds).toHaveLength(2)
    expect(body.feeds[0]).toMatchObject({ xmlUrl: 'https://example.org/feed.xml', total: 2 })
    expect(body.totals.entries).toBe(3)
    // full rows incl. bodies + read flags — enough to read offline
    expect(body.entries.map((e) => e.uuid)).toEqual(['e3', 'e2', 'e1'])
    expect(body.entries[0].description).toContain('Body of e3')
    expect(body.entries[0].contentType).toBe('text/html')
    expect(body.entries[0].read).toBe(false) // e3 was marked unread again above
    expect(body.entries[1].read).toBe(true) // e2 stayed read from the earlier mark
    expect(body.entries[2].read).toBe(false)
  })

  it('supports ?since= incremental slices keyed on absorption time with a 60s overlap', async () => {
    const full = (await (await fetch(`${base}/api/sync`)).json()) as { serverTime: string; syncCursor: string; entries: unknown[] }
    expect(full.syncCursor).toBe(full.serverTime)

    // a cursor from the current minute: rows absorbed seconds ago (boot) sit
    // inside the 60s overlap window and ride again — clients dedupe identical
    // rows into zero dirty writes
    const res = await fetch(`${base}/api/sync?since=${encodeURIComponent(full.serverTime)}`)
    const body = (await res.json()) as { reset: boolean; entries: Array<{ uuid: string }> }
    expect(body.reset).toBe(false)
    expect(body.entries.map((e) => e.uuid)).toEqual(['e3', 'e2', 'e1'])

    // a cursor one hour in the future: even the boot-time absorption is
    // outside (future − 60s) → a genuinely empty, non-reset slice
    const future = new Date(Date.parse(full.serverTime) + 60 * 60_000).toISOString()
    const empty = await fetch(`${base}/api/sync?since=${encodeURIComponent(future)}`)
    const emptyBody = (await empty.json()) as { reset: boolean; entries: unknown[]; readChanges: unknown[] }
    expect(emptyBody.reset).toBe(false)
    expect(emptyBody.entries).toEqual([])
    expect(emptyBody.readChanges).toEqual([])
  })

  it('keeps POST /api/sync as the cache-refresh trigger (backwards compat)', async () => {
    const res = await fetch(`${base}/api/sync`, { method: 'POST', body: '{}' })
    expect(res.status).toBe(200)
    expect((await res.json() as { ok: boolean }).ok).toBe(true)
    // classic endpoints untouched
    const feeds = await fetch(`${base}/api/feeds`)
    expect((await feeds.json() as { totals: { entries: number } }).totals.entries).toBe(3)
  })

  it('503s on static when the web bundle is missing', async () => {
    const res = await fetch(`${base}/`)
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain('web bundle not found')
  })

  it('propagates cross-device read changes via ?since= readChanges (M1)', async () => {
    // device B takes a cursor BEFORE device A acts — no new entries arrive,
    // only a read toggle on an existing entry
    const before = (await (await fetch(`${base}/api/sync`)).json()) as { serverTime: string }

    // device A marks an existing entry read
    const mark = await fetch(`${base}/api/read`, { method: 'POST', body: JSON.stringify({ uuids: ['e1'] }) })
    expect(((await mark.json()) as { marked: number }).marked).toBe(1)

    // device B's incremental pull carries the toggle without any fresh row
    const res = await fetch(`${base}/api/sync?since=${encodeURIComponent(before.serverTime)}`)
    const body = (await res.json()) as {
      reset: boolean
      entries: Array<{ uuid: string; read: boolean }>
      readChanges: Array<{ uuid: string; read: boolean }>
      totals: { unread: number }
    }
    expect(body.reset).toBe(false)
    expect(body.readChanges).toEqual(expect.arrayContaining([{ uuid: 'e1', read: true }]))
    // rows inside the overlap window carry the consistent flag too
    const e1 = body.entries.find((e) => e.uuid === 'e1')
    expect(e1?.read).toBe(true)
    expect(body.totals.unread).toBe(1) // only e3 remains unread
  })
})
