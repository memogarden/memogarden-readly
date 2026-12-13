/** The BFF session module: csrf cookie parsing + cache, the /auth/session
 *  probe verdicts (401 = dead; everything else = not our verdict), the
 *  shared probe, handler plumbing — and a source-level regression guard
 *  that no Cloudflare Access surface crept back in. */
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AUTH_SESSION_PATH,
  authSessionDead,
  cachedCsrfToken,
  CSRF_COOKIE,
  looksLikeAuthRedirect,
  raiseSessionDead,
  readCsrfCookie,
  resetSessionWatch,
  setCachedCsrfToken,
  setSessionExpiredHandler,
  watchForAuthDeath,
} from '../src/lib/session.js'

// import.meta.dirname is the real filesystem dir even under vitest's jsdom
// environment (import.meta.url there is an http URL)
const SESSION_SOURCE = readFileSync(`${import.meta.dirname}/../src/lib/session.ts`, 'utf8')

function setCookie(name: string, value: string): void {
  document.cookie = `${name}=${value}`
}

function clearCookie(name: string): void {
  document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
}

beforeEach(() => resetSessionWatch())

afterEach(() => {
  resetSessionWatch()
  clearCookie(CSRF_COOKIE)
  vi.unstubAllGlobals()
})

describe('constants', () => {
  it('pins the platform session surface', () => {
    expect(CSRF_COOKIE).toBe('mg_app_csrf')
    expect(AUTH_SESSION_PATH).toBe('/auth/session')
  })
})

describe('readCsrfCookie', () => {
  it('finds mg_app_csrf among other cookies (exact-name match)', () => {
    expect(readCsrfCookie('a=1; mg_app_csrf=tok; b=2')).toBe('tok')
    expect(readCsrfCookie('other_mg_app_csrf=x; mg_app_csrf=y')).toBe('y')
    expect(readCsrfCookie('mg_app_csrf-prefix=x')).toBeNull() // prefix names never match
  })

  it('reads document.cookie by default', () => {
    setCookie(CSRF_COOKIE, 'from-doc')
    expect(readCsrfCookie()).toBe('from-doc')
  })

  it('percent-decodes best-effort', () => {
    expect(readCsrfCookie('mg_app_csrf=tok%20en%2B')).toBe('tok en+')
  })

  it('null when absent, empty, or malformed', () => {
    expect(readCsrfCookie('a=1')).toBeNull()
    expect(readCsrfCookie('mg_app_csrf=')).toBeNull()
    expect(readCsrfCookie('mg_app_csrf=%ZZ')).toBeNull() // malformed escape
  })
})

describe('csrf token cache (cookie wins)', () => {
  it('prefers the live cookie, falls back to the cached token', () => {
    setCookie(CSRF_COOKIE, 'cookie-value')
    setCachedCsrfToken('cached-value')
    expect(cachedCsrfToken()).toBe('cookie-value')

    clearCookie(CSRF_COOKIE)
    expect(cachedCsrfToken()).toBe('cached-value')

    setCachedCsrfToken(null)
    expect(cachedCsrfToken()).toBeNull()
  })

  it('resetSessionWatch clears the cache', () => {
    setCachedCsrfToken('cached-value')
    resetSessionWatch()
    expect(cachedCsrfToken()).toBeNull()
  })
})

describe('looksLikeAuthRedirect', () => {
  it('matches the opaque redirect signature (an edge wall, not a verdict)', () => {
    expect(looksLikeAuthRedirect(0, 'opaqueredirect')).toBe(true)
    expect(looksLikeAuthRedirect(0, 'default')).toBe(true)
    expect(looksLikeAuthRedirect(200, 'default')).toBe(false)
    expect(looksLikeAuthRedirect(401, 'default')).toBe(false)
  })
})

describe('authSessionDead', () => {
  it('true on 401 — the platform itself says the session is dead', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 401, type: 'default' })))
    expect(await authSessionDead()).toBe(true)
  })

  it('false on 200 — signed in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, type: 'default' })))
    expect(await authSessionDead()).toBe(false)
  })

  it('false on 403/5xx — answers, but not a session verdict', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 403, type: 'default' })))
    expect(await authSessionDead()).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 503, type: 'default' })))
    expect(await authSessionDead()).toBe(false)
  })

  it('false on an opaque/redirected answer (edge login wall) — not our verdict', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 0, type: 'opaqueredirect' })))
    expect(await authSessionDead()).toBe(false)
  })

  it('false on a network error — outage, keep the offline pause', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect(await authSessionDead()).toBe(false)
  })

  it('probes /auth/session with same-origin credentials', async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, type: 'default' }))
    vi.stubGlobal('fetch', fetchMock)
    await authSessionDead()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(AUTH_SESSION_PATH)
    expect(init.credentials).toBe('same-origin')
    expect(init.cache).toBe('no-store')
  })

  it('shares one probe across concurrent callers', async () => {
    const fetchMock = vi.fn(async () => ({ status: 401, type: 'default' }))
    vi.stubGlobal('fetch', fetchMock)
    await Promise.all([authSessionDead(), authSessionDead(), authSessionDead()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('watchForAuthDeath', () => {
  it('ignores non-TypeError failures', async () => {
    const fetchMock = vi.fn(async () => ({ status: 200, type: 'default' }))
    vi.stubGlobal('fetch', fetchMock)
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    watchForAuthDeath(new Error('parse blew up'))
    await new Promise((r) => setTimeout(r, 0))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  it('raises the handler WITHOUT navigating away on a probe-confirmed dead session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 401, type: 'default' })))
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { value: { ...original, assign }, writable: true })

    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(assign).not.toHaveBeenCalled()

    // repeated failures re-raise (banner is idempotent), still no navigation
    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(assign).not.toHaveBeenCalled()
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('raises nothing when the probe says the platform is merely unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('raiseSessionDead', () => {
  it('invokes the handler directly (for an explicit 401 the api layer received)', () => {
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    raiseSessionDead()
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('is a no-op without a handler', () => {
    expect(() => raiseSessionDead()).not.toThrow()
  })
})

describe('source regression guard', () => {
  it('session.ts carries no Cloudflare Access surface', () => {
    for (const banned of ['cdn-cgi', 'ACCESS_LOGIN', 'ngjunsiang', '/health']) {
      expect(SESSION_SOURCE.includes(banned), `session.ts must not contain ${banned}`).toBe(false)
    }
  })
})
