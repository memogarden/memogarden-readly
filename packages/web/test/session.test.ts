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
  beforeEach(() => {
    resetSessionWatch()
    sessionStorage.clear()
  })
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

  it('raises the banner and redirects once on a dead session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 0, type: 'opaqueredirect' })),
    )
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    const assign = vi.fn()
    const original = window.location
    // jsdom disallows location writes; swap just for the assertion
    Object.defineProperty(window, 'location', { value: { ...original, assign }, writable: true })

    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(assign).toHaveBeenCalledWith(ACCESS_LOGIN_URL)

    // inside the guard window: banner only, no redirect loop
    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(assign).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('no redirect when the probe says the server is merely down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, type: 'default' })),
    )
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { value: { ...original, assign }, writable: true })

    watchForAuthDeath(new TypeError('Failed to fetch'))
    await new Promise((r) => setTimeout(r, 0))
    expect(handler).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })
})
