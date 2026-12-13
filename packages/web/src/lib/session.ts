/** BFF session lane — the platform's `/auth/session` cookie session, adapted
 *  from tada's session.ts, which survived nine versions of live dead-session
 *  failures.
 *
 * readly offline-first policy: a dead platform session NEVER yanks the user
 * off the app. The api layer raises the shared handler; the offline
 * orchestrator pauses sync (`auth-expired`), keeps offline reading + local
 * read/unread commits alive in IDB, and re-probes the session endpoint on
 * focus/visibility/online so signing in (here, or in another tab) clears the
 * pause automatically. The banner hosts a login panel for exactly that.
 *
 * This module is a LEAF: api.ts imports it, never the reverse.
 */

export interface SessionExpiredHandlers {
  setSessionExpiredHandler(h: (() => void) | null): void
}

let handler: (() => void) | null = null

export function setSessionExpiredHandler(h: (() => void) | null): void {
  handler = h
}

export function resetSessionWatch(): void {
  handler = null
  probing = null
  cachedCsrf = null
}

/** The auth-redirect signature: with redirect:'manual', an edge 302 to a
 *  cross-origin login surfaces as an opaque redirect. Under the BFF session
 *  this is NOT a death verdict any more (an edge wall in front of the
 *  platform is an outage from the app's point of view) — but detecting it
 *  still matters, so the probe can decline to answer. */
export function looksLikeAuthRedirect(status: number, type: string): boolean {
  return status === 0 || type === 'opaqueredirect'
}

/** The JS-readable CSRF cookie (double-submit): every POST /mg must echo it
 *  in X-MG-CSRF. The session cookie itself is HttpOnly and never touches JS. */
export const CSRF_COOKIE = 'mg_app_csrf'

/** The BFF session surface (cookie lane, platform origin root — never
 *  prefixed by the app base). */
export const AUTH_SESSION_PATH = '/auth/session'

/** Cached csrf token for when the cookie is briefly absent (renewal races).
 *  The cookie wins whenever present — the server rolls it with the session,
 *  so it is always the freshest value. Nothing else about the session is
 *  ever stored in JS. */
let cachedCsrf: string | null = null

/** Parse `mg_app_csrf` out of a cookie header. Exact-name match (so
 *  `other_mg_app_csrf` never matches), best-effort percent-decoding, null
 *  when absent, empty, or malformed. */
export function readCsrfCookie(cookieHeader: string = document.cookie): string | null {
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (name !== CSRF_COOKIE) continue
    const raw = part.slice(eq + 1).trim()
    if (!raw) return null
    try {
      return decodeURIComponent(raw)
    } catch {
      return null // malformed escape — treat as absent
    }
  }
  return null
}

export function setCachedCsrfToken(token: string | null): void {
  cachedCsrf = token
}

/** The double-submit value to send: the live cookie, else the cached token. */
export function cachedCsrfToken(): string | null {
  return readCsrfCookie() ?? cachedCsrf
}

/** One shared probe — N failing queries must not fire N probes. */
let probing: Promise<boolean> | null = null

/** Probe the BFF session. 401 ⇒ true — the platform answered and says the
 *  session is dead (show login). A network TypeError ⇒ false (outage — keep
 *  the offline pause, never demand a login). Anything else — 200, 403, 5xx,
 *  or an opaque/redirected or non-JSON answer such as an edge login wall —
 *  is not a platform session verdict: false. */
export async function authSessionDead(): Promise<boolean> {
  probing ??= (async () => {
    try {
      const res = await fetch(AUTH_SESSION_PATH, { credentials: 'same-origin', cache: 'no-store' })
      if (looksLikeAuthRedirect(res.status, res.type)) return false // edge wall — not ours to judge
      return res.status === 401
    } catch {
      return false // platform genuinely unreachable — not a session problem
    }
  })()
  const dead = await probing
  probing = null
  return dead
}

/** Called from the API layer when a fetch died at the network level. If the
 *  probe says the platform session is dead: raise the handler — the offline
 *  orchestrator pauses sync and the banner hosts the login panel (never an
 *  auto-redirect). */
export function watchForAuthDeath(err: unknown): void {
  if (!(err instanceof TypeError)) return // fetch never left the app layer
  void authSessionDead().then((dead) => {
    if (dead) handler?.()
  })
}

/** For an explicit 401 the API layer just received — the platform itself
 *  said the session is dead, no probe needed. */
export function raiseSessionDead(): void {
  handler?.()
}
