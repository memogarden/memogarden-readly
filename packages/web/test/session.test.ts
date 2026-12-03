import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACCESS_LOGIN_URL,
  authSessionDead,
  looksLikeAuthRedirect,
  resetSessionWatch,
  setSessionExpiredHandler,
  watchForAuthDeath,
} from '../src/lib/session.js'

describe('looksLikeAuthRedirect', () => {
  it('matches the opaque redirect signature', () => {
    expect(looksLikeAuthRedirect(0, 'opaqueredirect')).toBe(true)
    expect(looksLikeAuthRedirect(0, 'default')).toBe(true)
  })

  it('does not match a real answer or a CORS failure type', () => {
    expect(looksLikeAuthRedirect(200, 'default')).toBe(false)
    expect(looksLikeAuthRedirect(503, 'default')).toBe(false)
  })
})

describe('authSessionDead', () => {
  beforeEach(() => resetSessionWatch())
  afterEach(() => {
    resetSessionWatch()
    vi.unstubAllGlobals()
  })

  it('true when /health probes as an opaque redirect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 0, type: 'opaqueredirect' })),
    )
    expect(await authSessionDead()).toBe(true)
  })

  it('false when /health answers normally', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, type: 'default' })),
    )
    expect(await authSessionDead()).toBe(false)
  })

  it('false on a network error — outage, not session death', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    expect(await authSessionDead()).toBe(false)
  })

  it('shares one probe across concurrent callers', async () => {
    const fetchMock = vi.fn(async () => ({ status: 0, type: 'opaqueredirect' }))
    vi.stubGlobal('fetch', fetchMock)
    await Promise.all([authSessionDead(), authSessionDead(), authSessionDead()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('watchForAuthDeath', () => {
  beforeEach(() => resetSessionWatch())
  afterEach(() => {
    resetSessionWatch()
    vi.unstubAllGlobals()
  })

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

  it('raises the handler WITHOUT navigating away on a dead session', async () => {
    // offline-first policy: the session-expired banner + paused sync replace
    // the old auto-redirect — offline reading must never be yanked away
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 0, type: 'opaqueredirect' })),
    )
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

  it('raises nothing when the probe says the server is merely down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, type: 'default' })),
    )
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(handler).not.toHaveBeenCalled()
  })

  it('the login URL stays available for the banner link (user-initiated only)', () => {
    expect(ACCESS_LOGIN_URL).toContain('/cdn-cgi/access/login/')
  })
})
