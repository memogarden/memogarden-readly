#!/usr/bin/env node
/** Desktop E2E rig for the readly satellite lane (impl-spec phase3 §5.b
 *  item 4). ONE node process, TWO servers:
 *
 *  1. PAGE server  — http://localhost:PAGE_PORT (default 8746)
 *     serves the BUILT readly dist at /apps/readly/ (APP_BASE), plus the
 *     core-lane stubs the app needs on the same origin:
 *       - POST /mg/satellite-capability → a REAL capability document,
 *         signed LIVE by the §12 vector instance seed through the vendored
 *         lib's canonical builder (seed → Ed25519 private key via the RFC
 *         8410 PKCS8 prefix wrapper — the lib's own test-helper pattern).
 *       - GET  /auth/session → 200 + the mg_app_csrf cookie (the BFF CSRF
 *         stub; every page response also ensures the cookie exists, so the
 *         composition module's cachedCsrfToken() finds it).
 *  2. SATELLITE server — https://127.0.0.1:SAT_PORT (default 7401, the
 *     named provisional default), self-signed P-256 cert generated into
 *     .scratch/ (Playwright runs with ignoreHTTPSErrors). Speaks the §7
 *     identity + §2c outbox/drain-state wire surface with the §12 VECTOR
 *     keys/documents, proof bound to the LIVE nonce + dialled port (the
 *     lib test/client/mock.ts pattern). Gate order Host → Origin →
 *     key_id → nonce (spec O8); Origin allowlist = the page origin; CORS
 *     on every response to allowlisted origins incl. errors (O16), with
 *     the normative OPTIONS preflight answer.
 *
 *  Both halves import the VENDORED lib protocol modules directly (they are
 *  self-contained ESM — no extensionless imports in dist/protocol/*):
 *  the seed + canonical builders come from the lib's protocol module, as
 *  the deliverable pins.
 *
 *  Launch + the four manual steps' selectors: see README.md beside this
 *  file. Scratch (certs) lives under .scratch/ (gitignored).
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const SCRATCH = join(HERE, '.scratch')

// --- tunables (named, documented — never buried magic constants) ----------

/** Page origin port (default 8746 — arbitrary non-privileged scratch port). */
const PAGE_PORT = Number(process.env.PAGE_PORT ?? 8746)
/**
 * Mock satellite port. `provisional(2026-12-28):` the satellite's default
 * loopback port is 7401 (RFC-019 §10.5 allocated 7400-7409; the satellite
 * takes :7401) — the discovery candidate order ends in this default, so
 * the rig keeps it unless it is taken on this machine (override via env).
 */
const SAT_PORT = Number(process.env.SAT_PORT ?? 7401)
/** Built readly dist to serve (build with: npm run build -w @readly/web). */
const READLY_DIST = resolve(process.env.READLY_DIST ?? join(REPO_ROOT, 'packages/web/dist'))
/**
 * `provisional(2026-12-28):` capability TTL 7 days — the mint stub's
 * expires_at (the real core's normative default).
 */
const CAP_TTL_DAYS = Number(process.env.CAP_TTL_DAYS ?? 7)
/** Extra Origin allowlist entries beyond the page origin (comma-separated). */
const EXTRA_ORIGINS = (process.env.SAT_ALLOW_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const PAGE_ORIGIN = `http://localhost:${PAGE_PORT}`
const ORIGIN_ALLOWLIST = [PAGE_ORIGIN, ...EXTRA_ORIGINS]
const CSRF_TOKEN = 'e2e-rig-csrf-token'
const CSRF_COOKIE = 'mg_app_csrf'

if (!existsSync(READLY_DIST)) {
  console.error(`[rig] READLY_DIST not found: ${READLY_DIST}`)
  console.error('[rig] build it first:  npm run build -w @readly/web   (from the worktree root)')
  process.exit(1)
}

// --- vendored lib protocol modules (self-contained ESM) --------------------

import { buildAttestationString, buildProofString, buildCapabilityString } from '../../packages/web/src/vendor/satellite-client/protocol/canonical.js'
import { sha256Hex } from '../../packages/web/src/vendor/satellite-client/protocol/hash.js'
import { isValidNonce } from '../../packages/web/src/vendor/satellite-client/protocol/grammars.js'
import * as V from '../../packages/web/src/vendor/satellite-client/protocol/vectors.js'

// --- §12 seed signing (RFC 8410 PKCS8 wrapper — the lib test-helper pattern)

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function bytesToB64(bytes) {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return Buffer.from(bin, 'binary').toString('base64')
}

async function signFromSeed(seedHex, data) {
  // RFC 8410 Ed25519 PKCS8 prefix: 302e020100300506032b657004220420 + <seed>
  const pkcs8 = hexToBytes('302e020100300506032b657004220420' + seedHex)
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign'])
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(data))
  return bytesToB64(new Uint8Array(sig))
}

async function verifyUnderSeedPubkey(pubkeyB64, data, sigB64) {
  const der = Buffer.from(pubkeyB64, 'base64')
  const key = await crypto.subtle.importKey('raw', der, { name: 'Ed25519' }, false, ['verify'])
  return crypto.subtle.verify(
    { name: 'Ed25519' },
    key,
    Buffer.from(sigB64, 'base64'),
    new TextEncoder().encode(data),
  )
}

/** §3 timestamp: YYYY-MM-DDTHH:MM:SSZ. */
function fmtStamp(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// --- mock satellite documents (proof binds the LIVE nonce + dialled port) --

async function identityDocumentFor(nonceHex, port) {
  const attExt = '{}'
  const proofExt = '{}'
  const attestationString = buildAttestationString({
    instanceId: V.INSTANCE_ID,
    appPubkeyB64: V.APP_PUBKEY_B64,
    issuedAt: V.ISSUED_AT,
    expiresAt: V.EXPIRES_AT,
    extHash: await sha256Hex(attExt),
  })
  const attestationSig = await signFromSeed(V.INSTANCE_SEED_HEX, attestationString)
  const proofString = buildProofString({
    nonceHex,
    instanceId: V.INSTANCE_ID,
    port: String(port),
    attestationHash: await sha256Hex(attestationString),
    extHash: await sha256Hex(proofExt),
  })
  const proofSig = await signFromSeed(V.APP_SEED_HEX, proofString)
  return {
    proto: 'mg-satellite-3',
    instance_id: V.INSTANCE_ID,
    role: 'satellite',
    app_pubkey: V.APP_PUBKEY_B64,
    key_id: V.APP_KEY_ID,
    attestation: {
      instance_pubkey: V.INSTANCE_PUBKEY_B64,
      sig: attestationSig,
      issued_at: V.ISSUED_AT,
      expires_at: V.EXPIRES_AT,
      ext: attExt,
    },
    proof: { port: String(port), nonce: nonceHex, sig: proofSig, ext: proofExt },
  }
}

/** The mint stub's capability doc: signed LIVE by the vector instance seed. */
async function capabilityDocument() {
  const ext = '{}'
  const issuedAt = fmtStamp(new Date())
  const expiresAt = fmtStamp(new Date(Date.now() + CAP_TTL_DAYS * 24 * 60 * 60 * 1000))
  const capabilityString = buildCapabilityString({
    instanceId: V.INSTANCE_ID,
    participant: 'readly',
    scopes: 'read,outbox',
    issuedAt,
    expiresAt,
    extHash: await sha256Hex(ext),
  })
  return {
    proto: 'mg-satellite-capability-1',
    instance_id: V.INSTANCE_ID,
    participant: 'readly',
    scopes: 'read,outbox',
    issued_at: issuedAt,
    expires_at: expiresAt,
    ext,
    instance_pubkey: V.INSTANCE_PUBKEY_B64,
    sig: await signFromSeed(V.INSTANCE_SEED_HEX, capabilityString),
  }
}

/**
 * Offline capability verification — what the real satellite does at the §5
 * steps 1-4 (shape/anchor/signature/consistency+scope; expiry is NEVER a
 * rejection, A8). Keeps the mock honest: a wrong or tampered capability
 * header 401s exactly like production.
 */
async function verifyCapabilityHeader(header) {
  if (typeof header !== 'string' || !header.startsWith('MG-Satellite ')) return { fail: 'capability_missing' }
  let doc
  try {
    doc = JSON.parse(header.slice('MG-Satellite '.length))
  } catch {
    return { fail: 'capability_invalid' }
  }
  const checks =
    doc?.proto === 'mg-satellite-capability-1' &&
    doc.instance_id === V.INSTANCE_ID &&
    doc.instance_pubkey === V.INSTANCE_PUBKEY_B64 &&
    typeof doc.participant === 'string' &&
    typeof doc.scopes === 'string' &&
    typeof doc.issued_at === 'string' &&
    typeof doc.expires_at === 'string' &&
    typeof doc.ext === 'string' &&
    typeof doc.sig === 'string'
  if (!checks) return { fail: 'capability_invalid' }
  const canonical = buildCapabilityString({
    instanceId: doc.instance_id,
    participant: doc.participant,
    scopes: doc.scopes,
    issuedAt: doc.issued_at,
    expiresAt: doc.expires_at,
    extHash: await sha256Hex(doc.ext),
  })
  const ok = await verifyUnderSeedPubkey(doc.instance_pubkey, canonical, doc.sig)
  if (!ok) return { fail: 'capability_invalid' }
  return { scopes: doc.scopes.split(',') }
}

// --- self-signed P-256 cert (openssl, into .scratch/) ----------------------

async function ensureCert() {
  const keyPath = join(SCRATCH, 'sat-key.pem')
  const certPath = join(SCRATCH, 'sat-cert.pem')
  if (existsSync(keyPath) && existsSync(certPath)) return { key: readFileSync(keyPath), cert: readFileSync(certPath) }
  mkdirSync(SCRATCH, { recursive: true })
  const run = promisify(execFile)
  await run('openssl', [
    'req', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath,
    '-days', '30', '-nodes',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ])
  console.log('[rig] generated self-signed P-256 cert in scripts/satellite-e2e/.scratch/')
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) }
}

// --- shared helpers ---------------------------------------------------------

function sendJson(res, status, body, { origin, extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders }
  // O16: every response to an ALLOWLISTED origin carries CORS headers —
  // errors included; non-allowlisted origins get no ACAO (they never got
  // past the Origin gate anyway).
  if (origin !== undefined && ORIGIN_ALLOWLIST.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Vary'] = 'Origin'
  }
  res.writeHead(status, headers)
  res.end(JSON.stringify(body))
}

function readBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limitBytes) {
        rejectBody(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

/** Ensures the rig's CSRF cookie is present AND is THIS rig's token (the
 *  composition module reads the live cookie via cachedCsrfToken()). Presence
 *  alone is not enough — a reused browser profile can carry a cookie of the
 *  same name from the REAL platform (gate-run finding 1), which would wedge
 *  every mint (the stub's echo check compares values). A mismatching cookie
 *  is overwritten here and on the 403 mint answer, so the next click heals. */
function csrfCookieHeaders(req) {
  const cookie = req.headers.cookie ?? ''
  const present = cookie
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${CSRF_COOKIE}=`))
  if (present === `${CSRF_COOKIE}=${CSRF_TOKEN}`) return []
  return [`${CSRF_COOKIE}=${CSRF_TOKEN}; Path=/; SameSite=Lax`]
}

// --- PAGE server (built dist + core-lane stubs) -----------------------------

function servePage(req, res) {
  const url = new URL(req.url, PAGE_ORIGIN)
  const setCookie = csrfCookieHeaders(req)

  if (url.pathname === '/mg/satellite-capability' && req.method === 'POST') {
    const cookie = (req.headers.cookie ?? '').split(';').map((c) => c.trim())
    const cookieToken = cookie.find((c) => c.startsWith(`${CSRF_COOKIE}=`))?.slice(CSRF_COOKIE.length + 1)
    const headerToken = req.headers['x-mg-csrf']
    // double-submit echo check (the rig's CSRF token is constant)
    if (headerToken !== CSRF_TOKEN || (cookieToken !== undefined && cookieToken !== headerToken)) {
      sendJson(res, 403, { error: 'csrf_failed' }, { origin: url.origin, extraHeaders: { 'Set-Cookie': setCookie } })
      return
    }
    capabilityDocument().then((doc) => {
      console.log('[page] minted capability for participant "readly" (expires %s)', doc.expires_at)
      sendJson(res, 200, doc, { origin: url.origin, extraHeaders: { 'Set-Cookie': setCookie } })
    })
    return
  }

  if (url.pathname === '/auth/session') {
    sendJson(
      res,
      200,
      { user: { id: 'e2e-user', username: 'e2e-reader', is_admin: false }, csrf_token: CSRF_TOKEN },
      { origin: url.origin, extraHeaders: { 'Set-Cookie': setCookie } },
    )
    return
  }

  // static dist under APP_BASE (/apps/readly/ — src/lib/base.ts)
  const APP_BASE = '/apps/readly/'
  if (url.pathname === '/' || url.pathname === '/apps/readly') {
    // the redirect primes the cookie too, so entering via `/` never
    // produces a cookieless hop (gate-run finding 2)
    res.writeHead(302, {
      Location: APP_BASE,
      ...(setCookie.length > 0 ? { 'Set-Cookie': setCookie } : {}),
    })
    res.end()
    return
  }
  if (!url.pathname.startsWith(APP_BASE)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found (the app lives at /apps/readly/)')
    return
  }
  const rel = url.pathname.slice(APP_BASE.length) || 'index.html'
  const file = resolve(READLY_DIST, rel)
  if (!file.startsWith(READLY_DIST + sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
    return
  }
  const headers = { 'Content-Type': MIME[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' }
  if (setCookie.length > 0) headers['Set-Cookie'] = setCookie
  res.writeHead(200, headers)
  res.end(readFileSync(file))
}

// --- SATELLITE server (§7 + §2c mock) ----------------------------------------

const satelliteState = { acceptedRecords: 0 }

async function serveSatellite(req, res) {
  const url = new URL(req.url, `https://127.0.0.1:${SAT_PORT}`)
  const origin = req.headers.origin

  // Gate 1 (O8): Host MUST be the IP literal form.
  if (req.headers.host !== `127.0.0.1:${SAT_PORT}`) {
    console.log('[satellite] host-gate reject: %s %s (host %s)', req.method, url.pathname, req.headers.host)
    res.writeHead(404)
    res.end()
    return
  }
  // Gate 2 (O8): Origin MUST be allowlisted (server-side, not just CORS).
  if (origin === undefined || !ORIGIN_ALLOWLIST.includes(origin)) {
    console.log('[satellite] origin-gate reject: %s %s (origin %s)', req.method, url.pathname, origin)
    res.writeHead(404)
    res.end()
    return
  }
  const cors = { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' }

  if (req.method === 'OPTIONS') {
    // O16 normative preflight answer
    res.writeHead(204, {
      ...cors,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
    })
    res.end()
    return
  }

  if (url.pathname === '/mg-satellite/identity' && req.method === 'GET') {
    // Gate 3: key_id (404, indistinguishable from an unknown path)
    if (url.searchParams.get('key_id') !== V.INSTANCE_KEY_ID) {
      console.log('[satellite] key_id-gate reject: %s', url.searchParams.get('key_id'))
      sendJson(res, 404, { error: 'not_found' }, { origin, extraHeaders: cors })
      return
    }
    // Gate 4: nonce grammar (400 — never before the key_id 404)
    const nonce = url.searchParams.get('nonce') ?? ''
    if (!isValidNonce(nonce)) {
      console.log('[satellite] nonce-gate reject')
      sendJson(res, 400, { error: 'bad_nonce' }, { origin, extraHeaders: cors })
      return
    }
    const doc = await identityDocumentFor(nonce, SAT_PORT)
    sendJson(res, 200, doc, { origin, extraHeaders: { ...cors, 'Cache-Control': 'no-store' } })
    console.log('[satellite] identity served on :%d (nonce %s…, origin %s)', SAT_PORT, nonce.slice(0, 8), origin)
    return
  }

  if (url.pathname === '/mg-satellite/outbox' && req.method === 'POST') {
    const gate = await verifyCapabilityHeader(req.headers.authorization)
    if (gate.fail !== undefined) {
      sendJson(res, gate.fail === 'capability_missing' ? 401 : 401, { error: gate.fail }, { origin, extraHeaders: cors })
      return
    }
    if (!gate.scopes.includes('outbox')) {
      sendJson(res, 403, { error: 'scope_denied' }, { origin, extraHeaders: cors })
      return
    }
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      sendJson(res, 400, { error: 'record_shape' }, { origin, extraHeaders: cors })
      return
    }
    const records = body?.records
    if (!Array.isArray(records) || records.some((r) => typeof r !== 'object' || r === null)) {
      sendJson(res, 400, { error: 'record_shape' }, { origin, extraHeaders: cors })
      return
    }
    if (records.length > 1000) {
      sendJson(res, 413, { error: 'too_many_records' }, { origin, extraHeaders: cors })
      return
    }
    satelliteState.acceptedRecords += records.length
    sendJson(res, 202, { accepted: records.length }, { origin, extraHeaders: cors })
    console.log('[satellite] outbox accepted %d record(s) (total %d)', records.length, satelliteState.acceptedRecords)
    return
  }

  if (url.pathname === '/mg-satellite/drain-state' && req.method === 'GET') {
    const gate = await verifyCapabilityHeader(req.headers.authorization)
    if (gate.fail !== undefined) {
      sendJson(res, 401, { error: gate.fail }, { origin, extraHeaders: cors })
      return
    }
    if (!gate.scopes.includes('read')) {
      sendJson(res, 403, { error: 'scope_denied' }, { origin, extraHeaders: cors })
      return
    }
    // The mock never drains: pending = accepted; no attempt has failed, so
    // degraded_stale stays false (phase-2 rule: pending > 0 AND attempt failed).
    sendJson(
      res,
      200,
      {
        proto: 'mg-satellite-drain-state-1',
        last_successful_drain_at: null,
        pending_count: satelliteState.acceptedRecords,
        error_state: null,
        degraded_stale: false,
      },
      { origin, extraHeaders: { ...cors, 'Cache-Control': 'no-store' } },
    )
    console.log('[satellite] drain-state read (pending %d)', satelliteState.acceptedRecords)
    return
  }

  // unknown path on an allowlisted origin: a READABLE 404 (O16)
  sendJson(res, 404, { error: 'not_found' }, { origin, extraHeaders: cors })
}

// --- boot --------------------------------------------------------------------

const { key, cert } = await ensureCert()

const pageServer = createHttpServer(servePage)
pageServer.on('error', (err) => {
  console.error(`[rig] page server failed on :${PAGE_PORT}:`, err.message)
  process.exit(1)
})
pageServer.listen(PAGE_PORT, '127.0.0.1', () => {
  console.log('[rig] page    http://localhost:%d/apps/readly/   (dist: %s)', PAGE_PORT, READLY_DIST)
  console.log('[rig] Origin allowlist for the satellite: %s', ORIGIN_ALLOWLIST.join(', '))
})

const satServer = createHttpsServer({ key, cert }, (req, res) => {
  serveSatellite(req, res).catch((err) => {
    console.error('[satellite] handler error:', err.message)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'rig_error' }))
    } else {
      res.end()
    }
  })
})
satServer.on('error', (err) => {
  console.error(`[rig] satellite server failed on 127.0.0.1:${SAT_PORT}:`, err.message)
  console.error('[rig] another satellite on the default port? override with SAT_PORT=<free port> and open the page fragment #sat-port=<port>')
  process.exit(1)
})
satServer.listen(SAT_PORT, '127.0.0.1', () => {
  console.log('[rig] satellite https://127.0.0.1:%d  (self-signed cert; client must ignore HTTP errors)', SAT_PORT)
})
