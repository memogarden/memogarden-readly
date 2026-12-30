#!/usr/bin/env node
/** Desktop E2E GATE run (impl-spec phase3 §5.b item 4 / §5.d): drives the
 *  four manual satellite steps in a REAL Chrome against the running rig
 *  (scripts/satellite-e2e/server.mjs), asserts each step's panel state, and
 *  saves a screenshot per step into .scratch/shots/.
 *
 *  Why a script and not the MCP browser: the satellite presents a
 *  SELF-SIGNED certificate (gate-run finding 3) — the loopback fetch needs
 *  `ignoreHTTPSErrors`, which is a browser-launch/context option. This
 *  script launches the system Chrome (`channel: 'chrome'`) in a FRESH
 *  non-persistent context: no stale profile cookies (finding 1), no
 *  precaching service worker (finding 2) — the page response primes the
 *  CSRF cookie and a fresh origin mints first-click.
 *
 *  Usage:
 *    node scripts/satellite-e2e/server.mjs          # terminal 1 (or background)
 *    node scripts/satellite-e2e/drive.mjs           # terminal 2 — the gate
 *  Env: PAGE_URL (default http://localhost:8746/apps/readly/),
 *       SAT_PORT (unset = rig default 7401; when the rig runs on an
 *       override port, the fragment candidate `#sat-port=<SAT_PORT>` is
 *       appended to the page URL — discovery's first candidate),
 *       HEADLESS (default "1"; set 0 to watch), SHOTS_DIR, PLAYWRIGHT_DIR
 *       (module override; default: a search list of known local installs —
 *       the rig adds NO playwright dependency to readly).
 */

import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PAGE_URL = process.env.PAGE_URL ?? 'http://localhost:8746/apps/readly/'
const SAT_PORT = process.env.SAT_PORT
const HEADLESS = process.env.HEADLESS !== '0'
const SHOTS_DIR = resolve(process.env.SHOTS_DIR ?? join(HERE, '.scratch/shots'))

/** Known local playwright installs (newest stable first). The gate borrows
 *  one for the RUN — readly itself carries no browser-automation dep. */
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_DIR,
  '/home/kureshii/scans/node_modules',
  '/home/kureshii/nyjc-computing/jupyter-telemetry/tests/playwright/node_modules',
].filter(Boolean)

async function loadPlaywright() {
  const failures = []
  for (const dir of PLAYWRIGHT_CANDIDATES) {
    try {
      const require = createRequire(join(dir, 'index.js'))
      return { mod: require('playwright'), dir }
    } catch (err) {
      failures.push(`${dir}: ${err.message.split('\n')[0]}`)
    }
  }
  throw new Error(`no usable playwright install found (set PLAYWRIGHT_DIR):\n  ${failures.join('\n  ')}`)
}

const { mod: playwright, dir: pwDir } = await loadPlaywright()
console.log(`[drive] playwright from ${pwDir}, headless=${HEADLESS}`)

// --- tiny assertion harness -------------------------------------------------

const results = []
const shot = (page, name) =>
  page.screenshot({ path: join(SHOTS_DIR, name), fullPage: false }).catch(() => {})

async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`[drive] PASS  ${name}`)
  } catch (err) {
    results.push({ name, ok: false, err })
    console.log(`[drive] FAIL  ${name}: ${err.message.split('\n')[0]}`)
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

async function lineText(page, testid) {
  const el = page.waitForSelector(`[data-testid="${testid}"]`, { state: 'visible', timeout: 10000 })
  return (await el).textContent()
}

const browser = await playwright.chromium.launch({ channel: 'chrome', headless: HEADLESS })
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  mkdirSync(SHOTS_DIR, { recursive: true })

  // fresh page: the document response primes mg_app_csrf, then open the
  // metadata hideaway (the panel stays closed by default). A non-default
  // satellite port rides the fragment candidate (discovery's first).
  const gotoUrl =
    SAT_PORT !== undefined && SAT_PORT !== '7401' ? `${PAGE_URL}#sat-port=${SAT_PORT}` : PAGE_URL
  await page.goto(gotoUrl, { waitUntil: 'networkidle' })
  await page.waitForSelector('[data-testid="satellite-panel"]', { timeout: 15000 })
  await page.click('[data-testid="satellite-summary"]')
  // best-effort LNA pre-grant (Chrome 138+ permission names; the lib queries
  // 'loopback-network' first, legacy alias fallback) — a denial here would
  // fold recognition into 'unreachable', the honest §6 posture
  for (const name of ['loopback-network', 'local-network-access']) {
    await context.grantPermissions([name], { origin: new URL(PAGE_URL).origin }).catch(() => {})
  }

  // STEP 1 — Mint capability (fresh origin: the pin rides the core lane)
  await check('1 mint capability (pin + capability line)', async () => {
    await page.click('[data-testid="satellite-mint"]')
    const line = await lineText(page, 'satellite-mint-line')
    assert(line.includes('capability minted — participant readly'), `mint line: ${line}`)
    assert(line.includes('expires'), `mint line expiry: ${line}`)
    const pin = await lineText(page, 'satellite-pin-line')
    assert(pin.includes('pin: instance'), `pin line after mint: ${pin}`)
    const cap = await lineText(page, 'satellite-cap-line')
    assert(cap.includes('capability: expires'), `capability line after mint: ${cap}`)
    await shot(page, '1-mint.png')
  })

  // STEP 2 — Recognize now (§7 handshake against the mock satellite)
  await check('2 recognize now (RECOGNIZED on the loopback satellite)', async () => {
    await page.click('[data-testid="satellite-recognize"]')
    const line = await lineText(page, 'satellite-recognize-line')
    assert(line.includes('RECOGNIZED'), `recognize line: ${line}`)
    assert(line.includes('127.0.0.1:'), `recognize line port: ${line}`)
    const pin = await lineText(page, 'satellite-pin-line')
    assert(pin.includes('port 7401') || pin.includes('port'), `pin line after recognize: ${pin}`)
    await shot(page, '2-recognize.png')
  })

  // STEP 3 — Enqueue test record (durability first: local outbox)
  await check('3 enqueue test record (queued + outbox count in pin line)', async () => {
    await page.click('[data-testid="satellite-enqueue"]')
    const line = await lineText(page, 'satellite-enqueue-line')
    assert(line === '1 test record queued locally — delivery rides flush', `enqueue line: ${line}`)
    const pin = await lineText(page, 'satellite-pin-line')
    assert(/outbox [1-9]/.test(pin), `pin line outbox count: ${pin}`)
    await shot(page, '3-enqueue.png')
  })

  // STEP 4 — Refresh drain-state (capability-gated read over the wire)
  await check('4 refresh drain-state (pending count from the mock satellite)', async () => {
    await page.click('[data-testid="satellite-drain"]')
    const line = await lineText(page, 'satellite-drain-line')
    assert(line.includes('drain-state — pending'), `drain line: ${line}`)
    await shot(page, '4-drain-state.png')
  })
} finally {
  await browser.close().catch(() => {})
}

const failed = results.filter((r) => !r.ok)
console.log(`[drive] ${results.length - failed.length}/${results.length} steps passed` +
  (failed.length === 0 ? ' — GATE PASS' : ` — GATE FAIL (${failed.map((f) => f.name).join('; ')})`))
process.exit(failed.length === 0 ? 0 : 1)
