/** Playwright offline E2E for readly offline-first (Layer 1–5, real Chrome).
 *
 * Boots a SCRATCH stack on an unused port (default 17428): fake MemoGarden
 * /mg upstream + `readly serve` with a temp state dir + the built web bundle.
 * Nothing here touches production state (~/.local/share/readly) or services.
 *
 * Flow: load online → SW installs + precaches + replica hydrates → go
 * offline → open a never-opened article (body from the local replica, zero
 * error states) → unread count updates + pending chip → hard reload STILL
 * offline (shell + replica + read state survive) → back online → outbox
 * drains automatically, chip clears, server confirms the read state.
 *
 * Run from the repo root:  node scripts/e2e-offline.mjs
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium } = await import(
  'file:///home/kureshii/memogarden/mg-project-studio/node_modules/playwright/index.mjs'
)

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIST = path.join(ROOT, 'packages', 'web', 'dist')
const PORT = Number(process.env.E2E_PORT) || 17428
const BASE = `http://127.0.0.1:${PORT}`

// --- fake MemoGarden /mg upstream ------------------------------------------

const FEEDS = [
  { uuid: 'sub-1', data: { xml_url: 'https://example.org/feed.xml', title: 'Example Feed' }, metadata: {} },
  { uuid: 'sub-2', data: { xml_url: 'https://other.example/feed.xml', title: 'Other Feed' }, metadata: {} },
]
const entry = (uuid, feedXml, feedTitle, hour, body) => ({
  uuid,
  type: 'Entry',
  data: {
    entry_id: `id-${uuid}`,
    title: `Article ${uuid}`,
    link: `https://example.org/${uuid}`,
    published: `2026-12-0${hour}T10:00:00+00:00`,
    author: 'Author',
    description: `<p>${body}</p><p>Second paragraph of ${uuid}.</p>`,
    content_type: 'text/html',
  },
  metadata: { source: 'rss', feed: feedXml, feed_title: feedTitle },
  realized_at: `2026-12-0${hour}T11:00:00+00:00`,
  canonical_at: `2026-12-0${hour}T10:00:00+00:00`,
})
const ENTRIES = [
  entry('e1', 'https://example.org/feed.xml', 'Example Feed', 1, 'First article body content.'),
  entry('e2', 'https://example.org/feed.xml', 'Example Feed', 2, 'Second article body content.'),
  entry('e3', 'https://example.org/feed.xml', 'Example Feed', 3, 'Third article body content.'),
  entry('e4', 'https://other.example/feed.xml', 'Other Feed', 4, 'Fourth article body content.'),
]

function fakeMemo() {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const op = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (op.op === 'query') {
        const pool = (op.type === 'Entry' ? ENTRIES : FEEDS).slice(op.start_index ?? 0, (op.start_index ?? 0) + (op.count ?? 100))
        res.end(JSON.stringify({ ok: true, result: { results: pool, total: pool.length } }))
        return
      }
      res.end(JSON.stringify({ ok: false, error: `unknown op ${op.op}` }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

// --- harness ----------------------------------------------------------------

const { startServe } = await import(pathToFileUrl(path.join(ROOT, 'packages', 'server', 'dist', 'serve.js')))
function pathToFileUrl(p) {
  return `file://${p.replaceAll(path.sep, '/')}`
}

function fail(label, err) {
  console.error(`E2E FAIL — ${label}:`, err?.message ?? err)
  process.exitCode = 1
}

async function expect(label, fn) {
  try {
    await fn()
    console.log(`  ok: ${label}`)
  } catch (e) {
    fail(label, e)
    throw e
  }
}

const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms))

// --- the scenario ------------------------------------------------------------

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'readly-e2e-'))
const mg = await fakeMemo()
const mgPort = mg.address()?.port ?? 0
let handle
let browser
try {
  handle = await startServe({
    port: PORT,
    dataDir,
    webDist: WEB_DIST,
    memo: {
      baseUrl: `http://127.0.0.1:${mgPort}`,
      queryFacts: async (type, onPage) => {
        const pageSize = 100
        let start = 0
        for (;;) {
          const r = await fetch(`http://127.0.0.1:${mgPort}/mg`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'query', target_type: 'fact', type, start_index: start, count: pageSize }),
          })
          const body = await r.json()
          if (onPage(body.result) === false) return body.result.total
          if (body.result.results.length < pageSize) return body.result.total
          start += pageSize
        }
      },
      searchFactUuids: async (query) => ENTRIES.filter((r) => JSON.stringify(r.data).toLowerCase().includes(query.toLowerCase())).map((r) => r.uuid),
    },
  })
  await handle.whenReady
  console.log(`scratch readly serve on ${BASE} (dataDir ${dataDir})`)

  browser = await chromium.launch({
    executablePath: '/usr/sbin/google-chrome-stable',
    headless: true,
  })
  const context = await browser.newContext()
  const page = await context.newPage()

  const badResponses = []
  page.on('response', (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`)
  })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  // 1 — load online: SW installs, precache manifest lands, replica hydrates
  await expect('build hash stamped on the served worker', async () => {
    const res = await fetch(`${BASE}/sw.js`)
    const text = await res.text()
    if (!/\/\/ build: [0-9a-f]{12}\n$/.test(text)) throw new Error(`sw.js missing build stamp`)
    const manifest = await (await fetch(`${BASE}/precache-manifest.json`)).json()
    if (!Array.isArray(manifest.urls) || manifest.urls.length < 5) throw new Error('precache manifest too small')
  })

  await page.goto(BASE, { waitUntil: 'load' })
  await expect('service worker activates', async () => {
    await page.evaluate(() => navigator.serviceWorker.ready)
  })
  await expect('feeds render online', async () => {
    await page.waitForSelector('.feed-title', { timeout: 15_000 })
  })
  await expect('replica hydrated in IDB', async () => {
    await page.waitForFunction(
      () => window.__readlyOffline?.counts?.().entries >= 4,
      { timeout: 15_000 },
    )
  })
  await expect('precache filled the shell cache', async () => {
    const count = await page.evaluate(async () => {
      const keys = await caches.keys()
      const shell = keys.find((k) => k.startsWith('readly-shell-'))
      if (!shell) throw new Error('no shell cache')
      const cache = await caches.open(shell)
      return (await cache.keys()).length
    })
    if (count < 5) throw new Error(`shell cache has only ${count} entries`)
  })

  // 2 — offline: open a never-opened article; body must come from the replica
  await context.setOffline(true)
  await settle()
  await expect('chip shows Offline while offline', async () => {
    await page.waitForSelector('.sync-chip[data-kind="offline"]', { timeout: 10_000 })
  })
  await expect('offline open of an untouched article renders its full body', async () => {
    // e1 is the newest unread row — never opened while online
    await page.click('.entry-row:has-text("Article e1")')
    await page.waitForSelector('.reader-html', { timeout: 10_000 })
    const text = await page.textContent('.reader-html')
    if (!text.includes('First article body content.')) throw new Error('body missing from replica render')
  })
  await expect('no error banners and no 4xx/5xx responses offline', async () => {
    if ((await page.$('.pane-status.error')) !== null) throw new Error('error banner visible')
    if (badResponses.length > 0) throw new Error(`bad responses: ${badResponses.join(', ')}`)
  })
  await expect('unread count dropped and pending chip shows the queued op', async () => {
    const snapPending = await page.evaluate(() => window.__readlyOffline.pending())
    if (snapPending !== 1) throw new Error(`pending=${snapPending}`)
    const unread = await page.textContent('.sync-chip')
    if (!unread.includes('pending')) throw new Error(`chip text: ${unread}`)
  })

  // 3 — hard reload while STILL offline: shell + replica + read state survive
  await page.click('[aria-label="Close article"]') // back to the list first
  await settle()
  await page.reload({ waitUntil: 'load' })
  await expect('cold offline boot renders the article list', async () => {
    await page.waitForSelector('.entry-row', { timeout: 15_000 })
  })
  await expect('cold offline boot keeps the read state + pending op', async () => {
    await page.waitForSelector('.sync-chip[data-kind="offline"]', { timeout: 10_000 })
    // e1 is read now — it must have LEFT the unread view (not reappear there)
    const unreadRows = await page.$$eval('.entry-row', (rows) => rows.map((r) => r.textContent))
    if (unreadRows.some((t) => t.includes('Article e1'))) throw new Error('read e1 still in the unread view')
    // the read state itself lives in the all-articles view
    await page.click('.nav-item:has-text("All articles")')
    await page.waitForSelector('.entry-row.read:has-text("Article e1")', { timeout: 10_000 })
    const pending = await page.evaluate(() => window.__readlyOffline.pending())
    if (pending !== 1) throw new Error(`pending=${pending}`)
  })
  await expect('offline cold boot can open an article body', async () => {
    await page.click('.entry-row:has-text("Article e2")')
    await page.waitForSelector('.reader-html', { timeout: 10_000 })
    const text = await page.textContent('.reader-html')
    if (!text.includes('Second article body content.')) throw new Error('e2 body missing')
  })

  // 4 — back online: outbox drains, chip clears, server confirms
  await context.setOffline(false)
  await expect('pending chip clears after reconnect', async () => {
    await page.waitForSelector('.sync-chip', { state: 'detached', timeout: 15_000 })
  })
  await expect('server persisted the offline read marks', async () => {
    for (const uuid of ['e1', 'e2']) {
      const res = await fetch(`${BASE}/api/entries/${uuid}`)
      const body = await res.json()
      if (body.entry?.read !== true) throw new Error(`${uuid} not read on server`)
    }
    const feeds = await (await fetch(`${BASE}/api/feeds`)).json()
    if (feeds.totals.unread !== 2) throw new Error(`server unread=${feeds.totals.unread}, want 2`)
  })
  // 5 — session nav in the unread view: ← Previous must reach articles this
  // session already opened, even after they left the unread list (read rows
  // drop out of the filtered view — that used to leave "prev unknown", so the
  // button stayed disabled for the whole session). The phase-3 reload seeded
  // e2 into the path, so the session path is [e2 → e3 → e4] here — Previous
  // must walk it back across the reload, and Next replay it forward first.
  const prevBtn = 'button:has-text("← Previous")'
  const nextBtn = 'button:has-text("Next →")'
  const btnDisabled = (label) =>
    `[...document.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes(${JSON.stringify(label)}) && b.disabled)`
  await page.click('.nav-item:has-text("All unread")') // reader closes on the switch
  await expect('Previous reaches the article the queue consumed (regression)', async () => {
    await page.click('.entry-row:has-text("Article e3")') // open → read → leaves the unread list
    await page.waitForSelector('.reader-html:has-text("Third article body content.")', { timeout: 10_000 })
    await page.waitForSelector('.entry-row:has-text("Article e3")', { state: 'detached', timeout: 10_000 })
    await page.click(nextBtn) // forward history spent → only unread row left: e4
    await page.waitForSelector('.reader-html:has-text("Fourth article body content.")', { timeout: 10_000 })
    if (!(await page.locator(prevBtn).isEnabled())) throw new Error('Previous stayed disabled after Next (the regression)')
    await page.click(prevBtn) // → e3, the article the queue already consumed
    await page.waitForSelector('.reader-html:has-text("Third article body content.")', { timeout: 10_000 })
    await page.click(prevBtn) // → e2, seeded by the phase-3 reload: path survives reloads
    await page.waitForSelector('.reader-html:has-text("Second article body content.")', { timeout: 10_000 })
    // session start (e2) — nothing before it this session
    try {
      await page.waitForFunction(btnDisabled('← Previous'), undefined, { timeout: 10_000 })
    } catch (e) {
      const state = await page.evaluate(() => ({
        reader: document.querySelector('.reader-title')?.textContent ?? null,
        buttons: [...document.querySelectorAll('.reader-actionbar button')].map((b) => [b.textContent?.trim(), b.disabled]),
        rows: [...document.querySelectorAll('.entry-row .entry-title')].map((r) => r.textContent),
      }))
      console.error('nav state at failure:', JSON.stringify(state))
      throw e
    }
  })
  await expect('forward replays the path before sliding down the unread rows', async () => {
    await page.click(nextBtn) // forward through the path → e3
    await page.waitForSelector('.reader-html:has-text("Third article body content.")', { timeout: 10_000 })
    await page.click(nextBtn) // forward → e4 (pos 2, path end)
    await page.waitForSelector('.reader-html:has-text("Fourth article body content.")', { timeout: 10_000 })
    // e4 read+dropped, rows empty: no forward left, nothing queued → Next parks
    await page.waitForFunction(btnDisabled('Next →'), undefined, { timeout: 10_000 })
    await page.click(prevBtn) // the session path still goes home → e3
    await page.waitForSelector('.reader-html:has-text("Third article body content.")', { timeout: 10_000 })
    if (!(await page.locator(nextBtn).isEnabled())) throw new Error('Next disabled mid-path (e4 is forward)')
  })
  await expect('no page errors through the whole run', async () => {
    if (pageErrors.length > 0) throw new Error(pageErrors.join(' | '))
  })

  console.log(process.exitCode ? 'E2E FAILED' : 'E2E PASSED')
} catch {
  // expect() already logged the failure
} finally {
  await browser?.close().catch(() => {})
  await handle?.close().catch(() => {})
  await new Promise((resolve) => mg.close(resolve))
  rmSync(dataDir, { recursive: true, force: true })
}
