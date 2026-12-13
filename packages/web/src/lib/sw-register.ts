/** Service-worker registration on the platform origin (client-platform spec
 *  §11.2): the worker is path-scoped to the app prefix and MUST NOT be
 *  registered above it.
 *
 *  Legacy migration — readly used to live at the origin root behind a
 *  scope-`/` worker (v3). On the same-origin cutover that worker still
 *  controls /apps/readly/*, and its navigation race can keep serving the
 *  stale root shell. So every registration whose scope is BROADER than ours
 *  is unregistered before ours is (re)registered. Sibling apps' workers
 *  (/apps/<other-slug>/) are not broader and are left alone.
 *
 *  Only runs once the NEW shell has loaded — a device still being served the
 *  old shell by the legacy worker needs the operator cutover steps (direct
 *  navigation / hard reload) before this code ever executes. */
import { SW_SCOPE, SW_URL } from './base.js'

/** True when `scope` covers our prefix without being exactly it — such a
 *  worker intercepts the app's requests from above. Both arguments are
 *  absolute scope URLs. Other origins never count. */
export function isBroaderScope(scope: string, ourScope: string): boolean {
  let theirs: URL
  let ours: URL
  try {
    theirs = new URL(scope)
    ours = new URL(ourScope)
  } catch {
    return false
  }
  if (theirs.origin !== ours.origin) return false
  return ours.href.startsWith(theirs.href) && theirs.href !== ours.href
}

/** Unregister every registration broader than `ourScope`. Resolves with how
 *  many were removed; one that fails to unregister is left for the next boot
 *  rather than blocking our own registration. */
export async function unregisterBroaderWorkers(
  regs: readonly ServiceWorkerRegistration[],
  ourScope: string,
): Promise<number> {
  let removed = 0
  for (const reg of regs) {
    if (!isBroaderScope(reg.scope, ourScope)) continue
    try {
      if (await reg.unregister()) removed += 1
    } catch {
      /* still registered — the next boot retries */
    }
  }
  return removed
}

/** Register the app worker at `${APP_BASE}sw.js` with scope `${APP_BASE}`.
 *  Never throws: without a worker (unsupported or insecure context, blocked
 *  script) the app still works online — offline caching simply never
 *  engages. */
export async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) return
  try {
    try {
      const regs = await navigator.serviceWorker.getRegistrations()
      await unregisterBroaderWorkers(regs, new URL(SW_SCOPE, window.location.origin).href)
    } catch {
      /* registrations unreadable — nothing to migrate */
    }
    await navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE })
  } catch {
    /* see the doc comment — the app stays usable online */
  }
}
