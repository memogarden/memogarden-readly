/** Cloudflare Access session recovery — adapted from tada's session.ts, which
 *  survived nine versions of live dead-session failures. */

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
}

/** The auth-redirect signature: with redirect:'manual', an edge 302 to the
 *  cross-origin Access login surfaces as an opaque redirect. */
export function looksLikeAuthRedirect(status: number, type: string): boolean {
  return status === 0 || type === 'opaqueredirect'
}

/** Cloudflare Access login for this deployment: the APP-domain login page,
 *  which renders credentialless (the edge fills the short-lived meta param
 *  itself). Going here DIRECTLY never touches the service worker, so it works
 *  even when the SW can't pass a dead navigation through. Keep in sync with
 *  ACCESS_LOGIN in public/sw.js. */
export const ACCESS_LOGIN_URL =
  'https://readly.ngjunsiang.me/cdn-cgi/access/login/readly.ngjunsiang.me?kid=43866c67e405980ef9be0df5330c4d5285e9b46bef14212250f4f514038b331a&redirect_url=%2F'

/** One shared probe — N failing queries must not fire N probes. */
let probing: Promise<boolean> | null = null

/** Behind Cloudflare Access a dead session makes every same-origin fetch die
 *  as "Failed to fetch" (the 302 to the login host trips CORS). Probe /health
 *  with redirect:'manual': an opaque redirect ⇒ session dead; anything else
 *  (server answer, network error) is a real outage and not ours to fix. */
export async function authSessionDead(): Promise<boolean> {
  probing ??= (async () => {
    try {
      const res = await fetch('/health', { redirect: 'manual', cache: 'no-store' })
      return looksLikeAuthRedirect(res.status, res.type)
    } catch {
      return false // server/tunnel genuinely unreachable — not a session problem
    }
  })()
  const dead = await probing
  probing = null
  return dead
}

const REAUTH_KEY = 'readly.reauth.at'
const REAUTH_GUARD_MS = 60_000

/** Called from the API layer when a fetch died at the network level. If the
 *  probe says the Access session is dead: raise the banner and auto-redirect
 *  straight to the Access login once — a cross-origin navigation the service
 *  worker never sees. If we already tried within the guard window, only the
 *  banner shows, so the user is never stuck in a reload loop. */
export function watchForAuthDeath(err: unknown): void {
  if (!(err instanceof TypeError)) return // fetch never left the app layer
  void authSessionDead().then((dead) => {
    if (!dead) return
    handler?.()
    let last = 0
    try {
      last = Number(sessionStorage.getItem(REAUTH_KEY) ?? 0)
    } catch {
      /* storage unavailable — proceed, the guard is best-effort */
    }
    if (Date.now() - last <= REAUTH_GUARD_MS) return // banner only, no loop
    try {
      sessionStorage.setItem(REAUTH_KEY, String(Date.now()))
    } catch {
      /* ignore */
    }
    window.location.assign(ACCESS_LOGIN_URL)
  })
}
