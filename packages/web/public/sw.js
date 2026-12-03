/* readly service worker — offline-first app shell with Cloudflare Access
 * recovery. Strategy mirrors tada's worker (nine versions of hard-won lessons
 * behind Access; see that file for the full saga). readly v2:
 *
 * - PASS_THROUGH routes (/health, /api/*, /cdn-cgi/*, /precache-manifest.json)
 *   always hit the network untouched — they ARE the data, or Access's own
 *   cookie hops, or the deploy-fresh manifest; cached answers would be lies
 *   (and a cached manifest would defeat build-hash installs).
 * - Install fetches the build's precache-manifest.json (no-store) and
 *   precaches every listed asset with allSettled — one missing icon must not
 *   kill the shell. Static FALLBACK_SHELL covers a manifest-less first boot.
 * - Navigations race the cached shell against the network (NAV_RACE_MS 300):
 *   the shell paints fast on flaky/offline cold starts, fresh deploys still
 *   win when the network answers quickly, and the background continuation
 *   refreshes the cached shell. A non-OK network answer (tunnel 502/503
 *   mid-deploy) NEVER wins the race or the network-first path while a valid
 *   cached shell exists — the cached app beats an error page. The
 *   dead-session signature (edge 302 to the Access login) is answered with a
 *   SYNTHETIC redirect to the baked login URL — a rejected respondWith shows
 *   Chromium's bare net::ERR_FAILED.
 * - isLoginPageOrRedirect() poisons NOTHING: an opaqueredirect/status 0/
 *   redirected/cross-origin/cdn-cgi response is never cache.put()'n — caching
 *   the login page once would serve it offline forever. On a navigation that
 *   is the expired-session signal → synthetic login redirect; the app layer
 *   independently re-probes /health and keeps offline reading alive.
 * - Static assets (content-hashed assets/, icons, manifest) are cache-first
 *   with a guarded background refresh into the RUNTIME cache, matched FIRST
 *   so a refreshed copy wins over the install-day precache. Only GET
 *   responses are ever cache.put()'n — a HEAD fetch would throw (request/
 *   response method mismatch) and surface as a synthetic 504.
 *
 * The build appends `// build: <hash12>` of precache-manifest.json below —
 * byte-different worker on every content change → guaranteed re-install and
 * re-precache of the new hashed chunks. Bump VERSION when the shell strategy
 * or manifest shape changes so installed profiles clear old caches.
 */
const VERSION = 'v3'
const SHELL_CACHE = `readly-shell-${VERSION}`
const RUNTIME_CACHE = `readly-runtime-${VERSION}`
const SHELL_URL = '/'

const PASS_EXACT = new Set(['/health', '/precache-manifest.json'])
const PASS_PREFIX = ['/api/', '/cdn-cgi/']

/** Static fallback when the precache manifest can't be fetched (first boot on
 *  a dead network). The real bundle rides the manifest on every normal boot. */
const FALLBACK_SHELL = [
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

const NAV_RACE_MS = 300

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()))
})

/** Manifest-driven precache (static fallback when unfetchable); every asset
 *  settles independently — partial precache beats a poisoned or empty shell. */
async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE)
  let urls = FALLBACK_SHELL
  try {
    const res = await fetch('/precache-manifest.json', { cache: 'no-store' })
    if (res.ok) {
      const body = await res.json()
      if (Array.isArray(body && body.urls) && body.urls.length > 0) urls = body.urls
    }
  } catch {
    /* manifest unreachable — FALLBACK_SHELL below */
  }
  await Promise.allSettled(
    urls.map(async (u) => {
      try {
        const res = await fetch(u, { cache: 'no-store' })
        if (res.ok && !isLoginPageOrRedirect(res)) await cache.put(u, res)
      } catch {
        /* asset skipped — cacheFirst fetches it on demand */
      }
    }),
  )
}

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
  if (PASS_EXACT.has(url.pathname) || PASS_PREFIX.some((p) => url.pathname.startsWith(p))) return
  if (req.mode === 'navigate') {
    if (event.passThroughOnException) event.passThroughOnException()
    event.respondWith(navigationRace(req))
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

/** THE ACCESS POISON GUARD — never cache.put() a response that is actually
 *  the Access login flow in disguise: an opaque redirect, a status-0
 *  dead-session answer, anything that followed redirects, anything from a
 *  different origin, or anything routed through /cdn-cgi/. Caching the login
 *  page once would serve it offline forever and wall the user out. */
function isLoginPageOrRedirect(res) {
  if (res.type === 'opaqueredirect' || res.status === 0 || res.redirected) return true
  try {
    const u = new URL(res.url)
    if (u.origin !== self.location.origin) return true
    if (u.pathname.startsWith('/cdn-cgi/')) return true
  } catch {
    /* opaque responses carry no URL — already matched above */
  }
  return false
}

/** Send the browser to the Access login: unlike a rejected respondWith, the
 *  browser follows a synthetic 302 out of the SW natively. redirect_url
 *  returns the user to the path they were opening. */
function loginRedirect(req) {
  const url = new URL(req.url)
  const back = url.pathname + url.search === '/' ? '%2F' : encodeURIComponent(url.pathname + url.search)
  return Response.redirect(ACCESS_LOGIN.replace('redirect_url=%2F', 'redirect_url=' + back), 302)
}

/** Cached shell vs network, 300ms: snappy offline/flaky cold starts without
 *  hiding fresh deploys. The network continuation refreshes the shell in the
 *  background even when the cached paint wins; an expired Access session
 *  discovered there is the app's /health probe problem (it banners instead of
 *  yanking the user off offline reading). */
async function navigationRace(req) {
  const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE })
  if (!cached) return networkFirstNavigation(req)

  const network = fetch(req)
    .then(async (res) => {
      if (isLoginPageOrRedirect(res)) return { auth: true }
      if (res.ok) {
        const cache = await caches.open(SHELL_CACHE)
        await cache.put(SHELL_URL, res.clone())
        return { res }
      }
      // deploy 502/503 (or any non-OK answer): no better than the cached
      // shell — lose the race so the cached app paints instead
      return null
    })
    .catch(() => null)

  const winner = await Promise.race([network, new Promise((r) => setTimeout(r, NAV_RACE_MS)).then(() => 'timeout')])
  if (winner === 'timeout' || winner === null) return cached
  if (winner.auth) return loginRedirect(req)
  return winner.res
}

/** No cached shell (first install mid-flight): network-first with the full
 *  dead-session probes. Only a 200 wins; a non-OK answer (tunnel 502/503
 *  mid-deploy) falls through to the cached shell / offline page instead of
 *  being painted. The cached shell answers only when the network failed or
 *  answered with an error — never when the Access session is dead (that
 *  answer would hide the login page forever). */
async function networkFirstNavigation(req) {
  let fresh = null
  try {
    fresh = await fetch(req)
  } catch {
    fresh = null
  }
  if (fresh && fresh.ok && !isLoginPageOrRedirect(fresh)) {
    const cache = await caches.open(SHELL_CACHE)
    await cache.put(SHELL_URL, fresh.clone())
    return fresh
  }
  // network error, deploy 5xx, or the dead-session signature — probe once to
  // tell a dead session apart from an outage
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

/** Cache-first with guarded background refresh; RUNTIME cache matched first
 *  so a refreshed copy beats an aging precache entry. Only GET is ever
 *  cache.put()'n — cache.put() with a HEAD request throws, which would turn
 *  a background refresh into a synthetic 504. */
async function cacheFirst(req) {
  const runtime = await caches.open(RUNTIME_CACHE)
  const cached = (await runtime.match(req)) ?? (await caches.match(req))
  if (cached) {
    fetch(req)
      .then(async (res) => {
        if (req.method === 'GET' && res && res.ok && !isLoginPageOrRedirect(res)) await runtime.put(req, res)
      })
      .catch(() => {})
    return cached
  }
  try {
    const res = await fetch(req)
    if (req.method === 'GET' && res.ok && !isLoginPageOrRedirect(res)) await runtime.put(req, res.clone())
    return res
  } catch {
    return new Response('', { status: 504 })
  }
}

// build: stamped by the readly-precache vite plugin with the manifest hash
