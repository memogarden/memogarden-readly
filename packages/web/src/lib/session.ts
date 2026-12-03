/** Cloudflare Access session recovery — adapted from tada's session.ts, which
 *  survived nine versions of live dead-session failures.
 *
 * readly offline-first policy: a dead Access session NEVER yanks the user off
 * the app. The api layer raises the shared handler; the offline orchestrator
 * pauses sync (`auth-expired`), keeps offline reading + queued read/unread
 * toggles alive in IDB, and re-probes /health on focus/visibility/online so
 * signing in (another tab, or the banner link) clears the pause automatically
 * and flushes the outbox. */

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
 *  itself). The user only ever goes here by CHOICE — the session-expired
 *  banner links it; the app never auto-navigates away from offline reading.
 *  Keep in sync with ACCESS_LOGIN in public/sw.js. */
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

/** Called from the API layer when a fetch died at the network level. If the
 *  probe says the Access session is dead: raise the handler — the offline
 *  orchestrator pauses sync and banners (never auto-redirects). */
export function watchForAuthDeath(err: unknown): void {
  if (!(err instanceof TypeError)) return // fetch never left the app layer
  void authSessionDead().then((dead) => {
    if (dead) handler?.()
  })
}
