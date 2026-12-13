#!/usr/bin/env node
/** Playwright browser E2E for readly WEBAPP MODE (client-platform spec §11.2).
 *
 * Boots a SCRATCH MemoGarden platform instance via the tracked harness
 * (scripts/e2e-scratch/boot.sh — the REAL api app from the api checkout,
 * throwaway data dir, ports that can never collide with production), packages
 * the built web bundle as a MemoGarden app, seeds synthetic facts, then
 * drives a headless Chromium through the full webapp-mode story:
 *
 *   fresh profile → no session → auth banner + login panel → bad login
 *   rejected in-form → good login clears it → first pull walks both Entry
 *   pages (130 entries, 4 feeds) → opening an article commits the mark
 *   LOCALLY (IDB read:true, outbox stays empty — marks are local commits
 *   now) → seed fresh + twin → a focus pull absorbs both and the twin
 *   INHERITS the original's read flag → server killed → reload serves the
 *   cached shell, articles read from the replica, an offline mark-unread
 *   persists across another offline reload → server restarted → sync idles →
 *   the instance JWT secret is rotated → the stale session 401s into an
 *   auth-expired banner → re-login recovers.
 *
 * Nothing here touches production state or services, and it never binds a
 * port itself: the scratch root is ~/.cache/memogarden-readly-e2e (override
 * with READLY_E2E_SCRATCH), the ports are 17400 (platform) + 18600 (legacy).
 * If either port is busy or the pidfile points at a foreign process, it
 * REFUSES to run — it never signals a process it did not verify as the
 * scratch instance (cmdline contains `api_scratch:application`).
 *
 * Run from the repo root:  node scripts/e2e-webapp.mjs   (--rebuild forces a
 * fresh web build). Playwright comes from mg-project-studio's node_modules —
 * no dependency added to this repo.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createConnection } from 'node:net'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium } = await import(
  'file:///home/kureshii/memogarden/mg-project-studio/node_modules/playwright/index.mjs'
)

// --- paths + fixed scratch coordinates ---------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BOOT = path.join(ROOT, 'scripts', 'e2e-scratch', 'boot.sh')
const SEED = path.join(ROOT, 'scripts', 'e2e-scratch', 'seed.py')
const WEB_DIST = path.join(ROOT, 'packages', 'web', 'dist')
const CHROME = '/usr/sbin/google-chrome-stable'

const PLATFORM_PORT = 17400
const LEGACY_PORT = 18600
const PLATFORM = `http://127.0.0.1:${PLATFORM_PORT}`
const LEGACY = `http://127.0.0.1:${LEGACY_PORT}`
const APP_URL = `http://localhost:${PLATFORM_PORT}/apps/readly/`

const SCRATCH = process.env.READLY_E2E_SCRATCH || path.join(homedir(), '.cache', 'memogarden-readly-e2e')
const API_REPO = process.env.READLY_E2E_API_REPO || path.join(homedir(), 'memogarden', 'memogarden-api')
const PID_FILE = path.join(SCRATCH, 'gunicorn.pid')
const CONFIG = path.join(SCRATCH, 'config.toml')
const PROFILE = path.join(SCRATCH, 'chrome-profile')
const SCRATCH_MATCH = 'api_scratch:application'

// --- run state -----------------------------------------------------------------

/** The article the offline leg marks unread — identified by its list title
 *  so the IDB row can be found again across reloads. */
let offlineRowTitle = ''
let context
let page
const pageErrors = []
const consoleErrors = []

// --- tiny harness --------------------------------------------------------------

const results = []
function pass(label, detail = '') {
  results.push({ label, ok: true })
  console.log(`PASS: ${label}${detail ? ` — ${detail}` : ''}`)
}
class StepFailure extends Error {}
function fail(label, err) {
  results.push({ label, ok: false })
  console.error(`FAIL: ${label}:`, err?.message ?? err)
  return new StepFailure(`${label}: ${err?.message ?? err}`)
}
/** Run one titled step; a throw marks it FAIL and rethrows as StepFailure. */
async function expect(label, fn) {
  try {
    const detail = await fn()
    pass(label, typeof detail === 'string' ? detail : '')
  } catch (e) {
    throw fail(label, e)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Poll `fn` until it returns truthy; a timeout error carries the last
 *  observation. Generous polls, never fixed sleeps. */
async function poll(fn, { timeoutMs, intervalMs = 500, what = 'condition' }) {
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) {
      last = e
    }
    if (Date.now() > deadline) {
      const shown = last instanceof Error ? last.message : JSON.stringify(last)
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what} (last: ${shown})`)
    }
    await sleep(intervalMs)
  }
}

function abort(message) {
  console.error(`\nE2E ABORT — ${message}`)
  console.error('This script refuses to touch anything it did not verify as its own scratch instance.')
  process.exit(1)
}

// --- process/port primitives ---------------------------------------------------

function pidCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
  } catch {
    return ''
  }
}
function pidAlive(pid) {
  try {
    statSync(`/proc/${pid}`)
    return true
  } catch {
    return false
  }
}
function readScratchPid() {
  try {
    const pid = Number(readFileSync(PID_FILE, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}
function portBusy(port) {
  return new Promise((resolve) => {
    const sock = createConnection({ host: '127.0.0.1', port })
    const done = (v) => {
      sock.destroy()
      resolve(v)
    }
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
    sock.setTimeout(1500, () => done(false))
  })
}
/** Read the pidfile; if that pid is alive it MUST be the scratch gunicorn
 *  (cmdline contains api_scratch:application) — SIGTERM it and poll the pid
 *  and both ports dead. Returns null when nothing was running. A foreign
 *  live pid throws (callers abort without deleting anything). */
async function stopScratchGunicorn({ foreignAborts = false } = {}) {
  const pid = readScratchPid()
  if (pid === null || !pidAlive(pid)) return null
  const cmdline = pidCmdline(pid)
  if (!cmdline.includes(SCRATCH_MATCH)) {
    if (foreignAborts) {
      abort(`pidfile ${PID_FILE} holds live pid ${pid} whose cmdline is NOT the scratch instance:\n  ${cmdline}`)
    }
    throw new Error(`live pid ${pid} is not the scratch instance (${cmdline}) — refusing to signal it`)
  }
  process.kill(pid, 'SIGTERM')
  await poll(
    async () => !pidAlive(pid) && !(await portBusy(PLATFORM_PORT)) && !(await portBusy(LEGACY_PORT)),
    { timeoutMs: 20_000, what: `scratch gunicorn pid ${pid} to die and ports to free` },
  )
  return pid
}
/** Spawn boot.sh detached (it execs gunicorn, so the child pid IS the
 *  master); stdio goes to files under the scratch root. Same scratch root on
 *  restarts — config.toml is kept, never rewritten. */
function startScratchGunicorn() {
  const out = openSync(path.join(SCRATCH, 'boot.out.log'), 'a')
  const err = openSync(path.join(SCRATCH, 'boot.err.log'), 'a')
  const child = spawn('/bin/bash', [BOOT], {
    detached: true,
    stdio: ['ignore', out, err],
    env: { ...process.env, READLY_E2E_SCRATCH: SCRATCH, READLY_E2E_API_REPO: API_REPO },
    cwd: ROOT,
  })
  child.unref()
  return child.pid
}
async function waitPlatformHealthy({ timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const res = await fetch(`${PLATFORM}/-/health`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      let tail = ''
      try {
        tail = readFileSync(path.join(SCRATCH, 'boot.err.log'), 'utf8').split('\n').slice(-8).join('\n')
      } catch {}
      throw new Error(`platform did not become healthy on ${PLATFORM} within ${timeoutMs}ms\nboot.err.log tail:\n${tail}`)
    }
    await sleep(500)
  }
}
/** Run one seed mode with the api checkout's venv python (the System package
 *  must match the running instance). seed.py refuses to write outside the
 *  scratch root and prints {"mode","added"} on stdout. */
function seed(mode) {
  const r = spawnSync(path.join(API_REPO, '.venv', 'bin', 'python'), ['-I', SEED, mode], {
    cwd: ROOT,
    env: { ...process.env, READLY_E2E_SCRATCH: SCRATCH },
    timeout: 120_000,
    encoding: 'utf8',
  })
  if (r.status !== 0) {
    throw new Error(`seed ${mode} failed (rc=${r.status}): ${(r.stderr || r.stdout || '').slice(-600)}`)
  }
  let added
  try {
    added = JSON.parse((r.stdout || '').trim().split('\n').pop()).added
  } catch {
    throw new Error(`seed ${mode} printed no JSON summary: ${r.stdout?.slice(-300)}`)
  }
  return added
}

// --- pre-flight: refuse anything that is not ours ------------------------------

if (!existsSync(BOOT)) abort(`missing ${BOOT}`)
if (!existsSync(path.join(API_REPO, '.venv', 'bin', 'gunicorn'))) {
  abort(`${API_REPO} has no .venv/gunicorn — set READLY_E2E_API_REPO to an api checkout`)
}
console.log(`readly webapp-mode E2E — scratch root ${SCRATCH}`)
console.log(`platform ${PLATFORM} · legacy lane ${LEGACY} (never production ports 7400/8600/7428)`)
// A live pidfile pid must be the scratch instance (it gets stopped — step 1
// wipes the dir anyway); anything else listening is FOREIGN and aborts.
await stopScratchGunicorn({ foreignAborts: true })
if (await portBusy(PLATFORM_PORT)) abort(`port ${PLATFORM_PORT} is already in use by an unknown listener`)
if (await portBusy(LEGACY_PORT)) abort(`port ${LEGACY_PORT} is already in use by an unknown listener`)

// --- the scenario ----------------------------------------------------------------

let failed = 0
try {
  // 1 — fresh scratch: wipe, config, boot detached, wait for /-/health
  await expect('fresh scratch dir + config.toml written', () => {
    rmSync(SCRATCH, { recursive: true, force: true })
    mkdirSync(SCRATCH, { recursive: true })
    writeFileSync(CONFIG, '[platform]\nport = 17400\n')
  })
  await expect('scratch platform instance boots and reports healthy', async () => {
    startScratchGunicorn()
    await waitPlatformHealthy()
    const body = await (await fetch(`${PLATFORM}/-/health`)).json()
    if (!body || typeof body !== 'object') throw new Error(`/-/health body not an object: ${JSON.stringify(body)}`)
    return `/-/health 200 on ${PLATFORM}`
  })

  // 2 — admin bootstrap on the legacy lane (localhost-only, first-time-only)
  const username = 'e2e-operator'
  const password = `E2e-${randomBytes(9).toString('hex')}`
  await expect('admin bootstrap on the legacy lane (18600)', async () => {
    const res = await fetch(`${LEGACY}/admin/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (!res.ok) throw new Error(`POST /admin/register → ${res.status}: ${(await res.text()).slice(-200)}`)
    writeFileSync(path.join(SCRATCH, 'scratch-creds.txt'), `${username}\n${password}\n`, { mode: 0o600 })
    return `user ${username} created; creds at scratch-creds.txt (0600)`
  })

  // 3 — web build (only when missing or --rebuild) + app package into scratch
  await expect('web build present and packaged as a MemoGarden app', () => {
    if (!existsSync(path.join(WEB_DIST, 'index.html')) || process.argv.includes('--rebuild')) {
      const b = spawnSync('npm', ['run', 'build', '-w', '@readly/web'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 })
      if (b.status !== 0) throw new Error(`web build failed: ${(b.stderr || b.stdout || '').slice(-800)}`)
    }
    const p = spawnSync('node', [path.join(ROOT, 'scripts', 'package-app.mjs'), '--out', path.join(SCRATCH, 'apps')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    })
    if (p.status !== 0) throw new Error(`package-app failed: ${(p.stderr || p.stdout || '').slice(-400)}`)
    for (const f of ['memogarden.app.yaml', 'dist/index.html']) {
      if (!existsSync(path.join(SCRATCH, 'apps', 'readly', f))) throw new Error(`package missing ${f}`)
    }
    return `installed at ${path.join(SCRATCH, 'apps', 'readly')}`
  })

  // 4 — seed base: 4 feeds + 130 entries (the Entry query spans two pages)
  await expect('seed base — 4 subscriptions + 130 entries', () => {
    const added = seed('base')
    if (added !== 134) throw new Error(`expected 134 facts (4 subs + 130 entries), got ${added}`)
    return '134 facts created via the Soil API'
  })

  // 5 — fresh browser profile: no session → auth banner + login panel; bad
  // login rejected in-form; good login clears the banner
  await expect('headless Chromium with a fresh profile loads the app shell', async () => {
    context = await chromium.launchPersistentContext(PROFILE, {
      executablePath: CHROME,
      headless: true,
      args: ['--no-first-run', '--no-default-browser-check'],
    })
    page = context.pages()[0] ?? (await context.newPage())
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text())
    })
    await page.goto(APP_URL, { waitUntil: 'load', timeout: 30_000 })
    if (!(await page.title())) throw new Error('empty document.title')
    return APP_URL
  })
  await expect('no-session boot shows the auth banner hosting the login panel', async () => {
    await page.waitForSelector('.sync-banner[data-kind="auth"]', { timeout: 30_000 })
    await page.waitForSelector('[data-testid="login-panel"]', { timeout: 10_000 })
  })
  await expect('path-scoped service worker installs, activates, controls the page', async () => {
    await page.waitForFunction(() => navigator.serviceWorker?.controller ?? null, undefined, { timeout: 30_000 })
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope ?? null)
    if (scope !== APP_URL) throw new Error(`worker scope ${scope}, want ${APP_URL} (path-scoped, never broader)`)
  })
  await expect('bad login is rejected in the form (no kick-out)', async () => {
    await fillLogin(page, username, `${password}-wrong`)
    await click(page, '.login-panel button[type="submit"]')
    await page.waitForFunction(
      () => document.querySelector('[data-testid="login-error"]')?.textContent === 'Invalid username or password.',
      undefined,
      { timeout: 20_000 },
    )
    const status = await page.evaluate(() => window.__readlyOffline?.status?.() ?? null)
    if (status !== 'auth-expired') throw new Error(`status after bad login = ${status}, want the unchanged auth-expired pause`)
  })
  await expect('good login clears the auth banner', async () => {
    await fillLogin(page, username, password)
    await click(page, '.login-panel button[type="submit"]')
    await page.waitForSelector('.sync-banner[data-kind="auth"]', { state: 'detached', timeout: 30_000 })
    await page.waitForSelector('[data-testid="login-error"]', { state: 'detached', timeout: 10_000 })
  })

  // 6 — first pull walks BOTH Entry pages into the local replica (a mid-walk
  // observation shows exactly one page — wait for the completed end state)
  await expect('first pull fills the replica — 4 feeds, 130 entries', async () => {
    await page.waitForFunction(
      () => {
        const c = window.__readlyOffline?.counts?.()
        return !!c && c.feeds === 4 && c.entries === 130
      },
      undefined,
      { timeout: 120_000 },
    )
    return JSON.stringify(await page.evaluate(() => window.__readlyOffline.counts()))
  })
  await expect('unread badge shows the seeded backlog', async () => {
    await page.waitForFunction(
      () => Number.parseInt(document.querySelector('.nav-item.all-unread .badge')?.textContent ?? '0', 10) >= 1,
      undefined,
      { timeout: 30_000 },
    )
  })

  // 7 — opening an article commits the mark LOCALLY (IDB authoritative,
  // outbox empty). alpha-001 (the oldest row, past the first 100-row page)
  // is marked too so the twin seeded in step 8 inherits its flag.
  await expect('opening the first unread row marks it read — locally', async () => {
    const badgeBefore = await badgeCount(page)
    const firstTitle = await page.$eval('.entry-row .entry-title', (el) => el.textContent)
    await click(page, '.entry-row')
    await page.waitForSelector('.reader-html', { timeout: 20_000 })
    await page.waitForFunction(
      (target) =>
        Number.parseInt(document.querySelector('.nav-item.all-unread .badge')?.textContent ?? '0', 10) === target,
      badgeBefore - 1,
      { timeout: 20_000 },
    )
    await page.waitForFunction(
      (t) => ![...document.querySelectorAll('.entry-row .entry-title')].some((el) => el.textContent === t),
      firstTitle,
      { timeout: 20_000 },
    )
    await poll(
      async () => {
        const { byTitle, outbox } = await idbSnapshot(page, [firstTitle])
        return byTitle.get(firstTitle)?.read === true && outbox.length === 0
      },
      { timeoutMs: 20_000, what: `${JSON.stringify(firstTitle)} read:true in IDB with an empty outbox` },
    )
    return `${firstTitle} → read:true in IDB, outbox 0, badge ${badgeBefore}→${badgeBefore - 1}`
  })
  await expect('alpha-001 marked read too (the twin will inherit this)', async () => {
    const alpha001 = 'Synthetic Alpha article 001'
    await click(page, '.load-more') // the oldest row sits past the first 100-row page
    await page.waitForFunction(
      (t) => [...document.querySelectorAll('.entry-row .entry-title')].some((el) => el.textContent === t),
      alpha001,
      { timeout: 30_000 },
    )
    const badgeBefore = await badgeCount(page)
    await page.evaluate((t) => {
      const row = [...document.querySelectorAll('.entry-row')].find((r) => r.querySelector('.entry-title')?.textContent === t)
      if (!row) throw new Error(`row not in list: ${t}`)
      row.click()
    }, alpha001)
    await page.waitForFunction(
      (target) =>
        Number.parseInt(document.querySelector('.nav-item.all-unread .badge')?.textContent ?? '0', 10) === target,
      badgeBefore - 1,
      { timeout: 20_000 },
    )
    await poll(
      async () => {
        const { byTitle, outbox } = await idbSnapshot(page, [alpha001])
        return byTitle.get(alpha001)?.read === true && outbox.length === 0
      },
      { timeoutMs: 20_000, what: 'alpha-001 read:true in IDB with an empty outbox' },
    )
    return 'alpha-001 read:true in IDB, outbox 0'
  })

  // 8 — fresh + twin absorb on a focus pull; the twin inherits the read flag
  await expect('seed fresh + twin, focus pull absorbs both (130 → 132)', async () => {
    if (seed('fresh') !== 1) throw new Error('seed fresh did not add exactly 1')
    if (seed('twin') !== 1) throw new Error('seed twin did not add exactly 1')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForFunction(() => window.__readlyOffline?.counts?.()?.entries === 132, undefined, {
      timeout: 120_000,
    })
    const { entries, outbox } = await idbAll(page)
    const twin = entries.find((e) => e.entryId === 'alpha-001' && (e.title ?? '').includes('re-created'))
    if (!twin) throw new Error('twin row (alpha-001, re-created) missing from IDB')
    if (twin.read !== true) throw new Error(`twin read=${twin.read}, want true (identity-chain inheritance)`)
    const freshRow = entries.find((e) => e.entryId === 'gamma-901')
    if (!freshRow) throw new Error('fresh row (gamma-901) missing from IDB')
    if (freshRow.read !== false) throw new Error(`fresh read=${freshRow.read}, want false`)
    if (outbox.length !== 0) throw new Error(`outbox not empty: ${JSON.stringify(outbox)}`)
    return `twin "${twin.title}" inherited read:true; fresh "${freshRow.title}" is unread`
  })

  // 9 — offline leg: server down, cached shell, replica reads, offline mark
  await expect('scratch server stopped (SIGTERM by pidfile pid)', async () => {
    const pid = await stopScratchGunicorn({})
    if (pid === null) throw new Error('no live scratch pid found to stop')
    return `pid ${pid} gone; ports free`
  })
  await expect('offline reload serves the cached shell + replica', async () => {
    await page.reload({ waitUntil: 'load', timeout: 45_000 })
    await page.waitForSelector('.entry-row', { timeout: 45_000 })
    await page.waitForFunction(
      () => {
        const c = window.__readlyOffline?.counts?.()
        return !!c && c.feeds === 4 && c.entries === 132
      },
      undefined,
      { timeout: 30_000 },
    )
    const brand = await page.evaluate(() => document.querySelector('.brand')?.textContent ?? '')
    if (!brand.toLowerCase().includes('readly')) throw new Error(`shell brand missing: ${JSON.stringify(brand)}`)
    return 'cold offline boot renders 132 entries from the replica'
  })
  await expect('offline: open another unread row (body from the replica)', async () => {
    offlineRowTitle = await page.$eval('.entry-row .entry-title', (el) => el.textContent)
    await click(page, '.entry-row')
    await page.waitForSelector('.reader-html', { timeout: 30_000 })
    const body = await page.$eval('.reader-html', (el) => el.textContent)
    if (!body.includes('Synthetic body')) throw new Error(`replica body missing: ${body.slice(0, 120)}`)
    return `opened "${offlineRowTitle}" with zero network`
  })
  await expect('offline: mark-unread in the reader commits locally', async () => {
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.reader-actionbar button')].find(
        (b) => b.textContent?.trim() === 'Mark unread',
      )
      if (!btn) throw new Error('no Mark unread button in the reader action bar')
      btn.click()
    })
    await poll(
      async () => {
        const { byTitle, outbox } = await idbSnapshot(page, [offlineRowTitle])
        return byTitle.get(offlineRowTitle)?.read === false && outbox.length === 0
      },
      { timeoutMs: 20_000, what: 'the row read:false in IDB with an empty outbox' },
    )
    return `"${offlineRowTitle}" back to unread in IDB, outbox 0`
  })
  await expect('offline: the unread flag survives another offline reload', async () => {
    await page.reload({ waitUntil: 'load', timeout: 45_000 })
    await page.waitForSelector('.entry-row', { timeout: 45_000 })
    const { byTitle, outbox } = await idbSnapshot(page, [offlineRowTitle])
    if (byTitle.get(offlineRowTitle)?.read !== false) {
      throw new Error(`"${offlineRowTitle}" not read:false after the offline reload`)
    }
    if (outbox.length !== 0) throw new Error(`outbox not empty: ${JSON.stringify(outbox)}`)
    return `"${offlineRowTitle}" still unread in IDB after reload, outbox 0`
  })

  // 10 — resume: server back (same scratch root), focus pull → idle
  await expect('scratch server restarted (same scratch root) and healthy', async () => {
    startScratchGunicorn()
    await waitPlatformHealthy()
  })
  await expect('focus pull resumes sync → status idle', async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForFunction(() => window.__readlyOffline?.status?.() === 'idle', undefined, { timeout: 60_000 })
    return `idle with ${JSON.stringify(await page.evaluate(() => window.__readlyOffline.counts()))}`
  })

  // 11 — session rotation: new instance jwt secret → stale cookie 401s →
  // auth-expired banner → re-login recovers
  await expect('JWT secret rotated in scratch config; server restarted', async () => {
    const pid = await stopScratchGunicorn({})
    if (pid === null) throw new Error('no live scratch pid to rotate under')
    appendFileSync(CONFIG, `\n[security]\njwt_secret_key = "e2e-rotate-${randomBytes(16).toString('hex')}"\n`)
    startScratchGunicorn()
    await waitPlatformHealthy()
    return 'restarted with a fresh jwt_secret_key'
  })
  await expect('stale session dies: pull 401 → auth-expired banner + login panel', async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForFunction(() => window.__readlyOffline?.status?.() === 'auth-expired', undefined, {
      timeout: 60_000,
    })
    await page.waitForSelector('.sync-banner[data-kind="auth"]', { timeout: 20_000 })
    await page.waitForSelector('[data-testid="login-panel"]', { timeout: 10_000 })
  })
  await expect('re-login after rotation recovers to idle', async () => {
    await fillLogin(page, username, password)
    await click(page, '.login-panel button[type="submit"]')
    await page.waitForSelector('.sync-banner[data-kind="auth"]', { state: 'detached', timeout: 30_000 })
    await page.waitForFunction(() => window.__readlyOffline?.status?.() === 'idle', undefined, { timeout: 60_000 })
  })

  // final guard — no uncaught page exception anywhere in the run
  await expect('no uncaught page exceptions through the whole run', () => {
    if (pageErrors.length > 0) throw new Error(pageErrors.join(' | '))
    if (consoleErrors.length > 0) {
      console.log(
        `  note: ${consoleErrors.length} console error message(s) (expected net errors on the offline legs), e.g. ${consoleErrors.slice(0, 3).join(' / ')}`,
      )
    }
  })

  console.log('\nE2E PASSED — every step green')
} catch {
  // expect() already logged the failing step
} finally {
  console.log('\n--- step summary ---')
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}`)
  failed = results.filter((r) => !r.ok).length
  console.log(`${results.length - failed}/${results.length} steps passed${failed ? ` — ${failed} FAILED` : ''}`)
  // teardown ALWAYS: browser, then the scratch instance (pidfile-verified),
  // then the whole scratch root.
  try {
    await context?.close()
  } catch {}
  try {
    await stopScratchGunicorn({})
  } catch (e) {
    console.error(`teardown: could not stop the scratch gunicorn cleanly: ${e?.message ?? e}`)
  }
  try {
    rmSync(SCRATCH, { recursive: true, force: true })
    console.log('teardown: scratch root removed')
  } catch (e) {
    console.error(`teardown: could not remove ${SCRATCH}: ${e?.message ?? e}`)
  }
  if (failed > 0 || results.length === 0) process.exitCode = 1
}

// --- browser-side helpers --------------------------------------------------------

/** Controlled React inputs need the native value setter + a bubbling input
 *  event or the state never updates. Credentials go into #login-username /
 *  #login-password (LoginPanel). */
async function fillLogin(page, user, pass) {
  await page.evaluate(
    ([u, p]) => {
      const set = (el, value) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
      }
      set(document.querySelector('#login-username'), u)
      set(document.querySelector('#login-password'), p)
    },
    [user, pass],
  )
}
/** Click via evaluate — Playwright locator clicks can silently no-op on this
 *  stack (recorded quirk); a real el.click() never does. */
async function click(page, selector) {
  await page.waitForSelector(selector, { timeout: 20_000 })
  await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) throw new Error(`no element for ${sel}`)
    el.click()
  }, selector)
}
function badgeCount(page) {
  return page.$eval('.nav-item.all-unread .badge', (el) => Number.parseInt(el.textContent ?? '0', 10))
}
/** Read rows from the `readly-offline` IDB — the authoritative local state —
 *  plus the outbox (must be empty: marks are local commits now). */
async function idbAll(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const rq = indexedDB.open('readly-offline')
      rq.onsuccess = () => resolve(rq.result)
      rq.onerror = () => reject(rq.error)
    })
    try {
      const readStore = (store) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(store, 'readonly')
          const rq = tx.objectStore(store).getAll()
          rq.onsuccess = () => resolve(rq.result)
          rq.onerror = () => reject(rq.error)
        })
      const [entries, outbox] = await Promise.all([readStore('entries'), readStore('outbox')])
      return { entries, outbox }
    } finally {
      db.close()
    }
  })
}
/** idbAll + a title → row map for assertions (throws if a title is missing). */
async function idbSnapshot(page, titles) {
  const { entries, outbox } = await idbAll(page)
  const byTitle = new Map(entries.filter((e) => titles.includes(e.title)).map((e) => [e.title, e]))
  for (const t of titles) {
    if (!byTitle.has(t)) throw new Error(`no IDB entry titled ${JSON.stringify(t)} (${entries.length} rows)`)
  }
  return { byTitle, outbox, entries }
}
