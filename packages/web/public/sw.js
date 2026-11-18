/* readly service worker — app-shell caching with Cloudflare Access recovery.
 *
 * Strategy mirrors tada's v9 worker (nine versions of hard-won lessons behind
 * Access; see that file for the full saga). readly v1:
 *
 * - /api/* and /health always hit the network untouched — they ARE the data,
 *   cached answers would be lies.
 * - /cdn-cgi/* passes through natively: Access's set-cookie hops must run
 *   outside the worker or the login round-trip drops its cookies.
 * - Navigations are network-first (deploys picked up immediately), with the
 *   cached shell only answering when genuinely offline. The dead-session
 *   signature (edge 302 to the Access login) is answered with a SYNTHETIC
 *   redirect to the baked login URL — a rejected respondWith shows Chromium's
 *   bare net::ERR_FAILED instead of navigating.
 * - Static assets (content-hashed assets/, icons, manifest) are cache-first
 *   with a background refresh into the RUNTIME cache, matched FIRST so a
 *   refreshed copy wins over the install-day precache.
 *
 * Bump VERSION when the shell strategy or manifest changes so installed
 * profiles clear old caches on activate.
 */
const VERSION = 'v1'
const SHELL_CACHE = `readly-shell-${VERSION}`
const RUNTIME_CACHE = `readly-runtime-${VERSION}`
const SHELL_URL = '/'
const SHELL = [
  SHELL_URL,
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png',
]

/** Cloudflare Access login for this deployment. APP-domain form:
 *  /cdn-cgi/access/login/<host> renders the login page credentialless — the
 *  edge fills in the short-lived meta param itself. Keep in sync with
 *  ACCESS_LOGIN_URL in src/lib/session.ts. */
const ACCESS_LOGIN = 'https://readly.ngjunsiang.me/cdn-cgi/access/login/readly.ngjunsiang.me?kid=43866c67e405980ef9be0df5330c4d5285e9b46bef14212250f4f514038b331a&redirect_url=%2F'

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET' && req.method !== 'HEAD') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname === '/health' || url.pathname.startsWith('/api/')) return // network only — never cached
  if (url.pathname.startsWith('/cdn-cgi/')) return // Access's own hops — see header
  if (req.mode === 'navigate') {
    if (event.passThroughOnException) event.passThroughOnException()
    event.respondWith(networkFirstNavigation(req))
    return
  }
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname.endsWith('.svg')
  ) {
    event.respondWith(cacheFirst(req))
  }
  // anything else falls through to the network
})

/** The auth-redirect signature: with redirect:'manual' an edge 302 to the
 *  cross-origin Access login surfaces as an opaque redirect (status 0). */
function isAuthRedirect(res) {
  return res.type === 'opaqueredirect' || res.status === 0
}

/** Send the browser to the Access login: unlike a rejected respondWith, the
 *  browser follows a synthetic 302 out of the SW natively. redirect_url
 *  returns the user to the path they were opening. */
function loginRedirect(req) {
  const url = new URL(req.url)
  const back = url.pathname + url.search === '/' ? '%2F' : encodeURIComponent(url.pathname + url.search)
  return Response.redirect(ACCESS_LOGIN.replace('redirect_url=%2F', 'redirect_url=' + back), 302)
}

/** Deploy-fresh navigations; the cached shell answers only when offline —
 *  never when the Access session is dead (that answer would hide the login
 *  page forever). */
async function networkFirstNavigation(req) {
  try {
    const fresh = await fetch(req)
    if (fresh.ok) {
      const cache = await caches.open(SHELL_CACHE)
      await cache.put(SHELL_URL, fresh.clone())
      return fresh
    }
    if (fresh.type !== 'opaque' && fresh.type !== 'opaqueredirect' && fresh.status !== 0) return fresh
    // opaque navigation response — same dead-session signature; probe below
  } catch {
    // network error — either offline or the auth redirect; probe below
  }
  try {
    const probe = await fetch(req, { redirect: 'manual', cache: 'no-store' })
    if (isAuthRedirect(probe)) return loginRedirect(req)
  } catch {
    /* offline — cached shell below */
  }
  const cached = (await caches.open(SHELL_CACHE).then((c) => c.match(SHELL_URL))) ?? (await caches.match(SHELL_URL))
  if (cached) return cached
  return new Response('readly is offline and has no cached shell', {
    status: 503,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}

/** Cache-first with background refresh; RUNTIME cache matched first so a
 *  refreshed copy beats an aging precache entry. */
async function cacheFirst(req) {
  const runtime = await caches.open(RUNTIME_CACHE)
  const cached = (await runtime.match(req)) ?? (await caches.match(req))
  if (cached) {
    fetch(req)
      .then(async (res) => {
        if (res && res.ok) await runtime.put(req, res)
      })
      .catch(() => {})
    return cached
  }
  try {
    const res = await fetch(req)
    if (res.ok) await runtime.put(req, res.clone())
    return res
  } catch {
    return new Response('', { status: 504 })
  }
}
