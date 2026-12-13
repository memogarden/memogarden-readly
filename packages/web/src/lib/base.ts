/** Where the platform serves this app (client-platform spec §11.2): one
 *  origin, one reserved prefix per app. Every app-anchored URL — the shell,
 *  the precache manifest, icons, the PWA identity, the service worker and
 *  its scope — derives from this one constant. The platform's own paths
 *  (`/mg`, `/auth/session`) sit at the origin root and are NOT prefixed.
 *
 *  Single source of truth: vite.config.ts imports it as `base`, and the
 *  precache plugin re-anchors manifest URLs from the resolved config.
 *  public/sw.js cannot import (it ships unbundled) — it hardcodes the same
 *  value, and test/sw.test.ts asserts the two stay in step. */
export const APP_BASE = '/apps/readly/'

/** The worker and its scope: path-scoped, never registered above the app
 *  prefix (spec §11.2). */
export const SW_URL = `${APP_BASE}sw.js`
export const SW_SCOPE = APP_BASE
