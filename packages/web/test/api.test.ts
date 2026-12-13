/** The platform /mg client: wire shape (URL, method, credentials, CSRF
 *  double-submit), the ok/result envelope, all three error shapes, the
 *  session-dead raise on explicit 401s, the stale-csrf refresh-and-retry-once
 *  dance, paging with early stop, and the auth/session endpoints. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, isCsrfError, isSessionDeadError, MAX_PAGE_SIZE, MG_PATH, MG_TIMEOUT_MS } from '../src/lib/api.js'
import { CSRF_COOKIE, resetSessionWatch, setSessionExpiredHandler } from '../src/lib/session.js'

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return { status, ok: status >= 200 && status < 300, statusText, json: async () => body } as unknown as Response
}

function nonJsonResponse(status: number, statusText: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText,
    json: async () => {
      throw new Error('not json')
    },
  } as unknown as Response
}

function setCsrfCookie(value: string): void {
  document.cookie = `${CSRF_COOKIE}=${value}`
}

function clearCsrfCookie(): void {
  document.cookie = `${CSRF_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
}

const okMg = (result: unknown) => jsonResponse({ ok: true, actor: 'u', timestamp: 't', result })

beforeEach(() => {
  resetSessionWatch()
  clearCsrfCookie()
})

afterEach(() => {
  resetSessionWatch()
  clearCsrfCookie()
  vi.unstubAllGlobals()
})

describe('transport wire shape', () => {
  it('POSTs op JSON to /mg with same-origin credentials and the csrf cookie', async () => {
    setCsrfCookie('tok-1')
    const fetchMock = vi.fn(async () => okMg({ results: [], total: 0 }))
    vi.stubGlobal('fetch', fetchMock)

    await api.queryFacts('Entry', () => {})

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(MG_PATH)
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeDefined() // the 60s abort guard
    expect(MG_TIMEOUT_MS).toBe(60_000)
    expect(init.headers).toMatchObject({ 'content-type': 'application/json', 'X-MG-CSRF': 'tok-1' })
    expect(JSON.parse(String(init.body))).toEqual({
      op: 'query',
      target_type: 'fact',
      type: 'Entry',
      start_index: 0,
      count: MAX_PAGE_SIZE,
    })
  })

  it('omits X-MG-CSRF when no token is available (cookie absent, cache empty)', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [], total: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    await api.queryFacts('Entry', () => {})
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty('X-MG-CSRF')
  })

  it('sends the search op with content coverage', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [{ uuid: 'u1', type: 'Entry', data: {} }] }))
    vi.stubGlobal('fetch', fetchMock)
    const uuids = await api.searchFactUuids('hello')
    expect(uuids).toEqual(['u1'])
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      op: 'search',
      query: 'hello',
      target_type: 'fact',
      coverage: 'content',
    })
  })
})

describe('envelope + error shapes', () => {
  it('unwraps ok:true envelopes to result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okMg({ results: [{ uuid: 'r1', type: 'Entry', data: {} }], total: 7 })),
    )
    const seen: unknown[] = []
    const total = await api.queryFacts('Entry', (p) => {
      seen.push(...p.results)
    })
    expect(total).toBe(7)
    expect(seen).toHaveLength(1)
    expect((seen[0] as { uuid: string }).uuid).toBe('r1')
  })

  it('parses semantic errors: {ok:false, error:{type,message}}', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ok: false, error: { type: 'validation_error', message: 'bad op' } }, 400)),
    )
    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'http',
      message: 'bad op',
    })
  })

  it('parses before_request errors: {error:{type,message,details:{code}}} without ok', async () => {
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { type: 'AuthenticationError', message: 'sign in required', details: { code: 'missing_auth' } } },
          401,
        ),
      ),
    )
    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({
      status: 401,
      code: 'missing_auth',
      message: 'sign in required',
    })
    expect(handler).toHaveBeenCalledTimes(1) // explicit 401 → session-dead raise
  })

  it('falls back to "<status> <statusText>", code http, on non-JSON / empty bodies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => nonJsonResponse(502, 'Bad Gateway')))
    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({
      status: 502,
      code: 'http',
      message: '502 Bad Gateway',
    })
  })

  it('reads a top-level code when error carries none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { type: 'X', message: 'm' }, code: 'weird' }, 400)),
    )
    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({ status: 400, code: 'weird' })
  })

  it('rejects a 2xx without the ok envelope as malformed (code http)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: [] }, 200)))
    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({ code: 'http' })
  })
})

describe('queryFacts paging', () => {
  const row = (uuid: string) => ({ uuid, type: 'Entry', data: {} })

  it('pages via start_index until a short page', async () => {
    const pages = [
      { results: [row('a'), row('b')], total: 5 },
      { results: [row('c'), row('d')], total: 5 },
      { results: [row('e')], total: 5 },
    ]
    let call = 0
    const fetchMock = vi.fn(async () => okMg(pages[call++] ?? { results: [], total: 5 }))
    vi.stubGlobal('fetch', fetchMock)

    const starts: number[] = []
    const total = await api.queryFacts('Entry', (p) => {
      starts.push(p.results.map((r) => r.uuid).join(''))
    }, { pageSize: 2 })
    expect(starts).toEqual(['ab', 'cd', 'e'])
    expect(total).toBe(5)
    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)))
    expect(bodies.map((b) => b.start_index)).toEqual([0, 2, 4])
    expect(bodies.every((b) => b.count === 2)).toBe(true) // custom pageSize honored
  })

  it('stops early when onPage returns false and resolves with the last-seen total', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [row('a'), row('b')], total: 9 }))
    vi.stubGlobal('fetch', fetchMock)
    const total = await api.queryFacts('Entry', () => false)
    expect(total).toBe(9)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('clamps pageSize to the 100-row platform cap', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [], total: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    await api.queryFacts('Entry', () => {}, { pageSize: 500 })
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).count).toBe(100)
  })
})

describe('factProbe', () => {
  it('issues a one-row query and reports {total, newestUuid}', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [{ uuid: 'newest', type: 'Entry', data: {} }], total: 41 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await api.factProbe('Entry')).toEqual({ total: 41, newestUuid: 'newest' })
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      op: 'query',
      target_type: 'fact',
      type: 'Entry',
      start_index: 0,
      count: 1,
    })
  })

  it('reports a null newestUuid when the type has no facts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okMg({ results: [], total: 0 })))
    expect(await api.factProbe('Entry')).toEqual({ total: 0, newestUuid: null })
  })
})

describe('searchFactUuids', () => {
  const row = (uuid: string) => ({ uuid, type: 'Entry', data: {} })

  it('reads rows under result.results, tolerating a bare array', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okMg({ results: [row('u1'), row('u2')] })))
    expect(await api.searchFactUuids('q')).toEqual(['u1', 'u2'])
    vi.stubGlobal('fetch', vi.fn(async () => okMg([row('u3')]))) // bare array result
    expect(await api.searchFactUuids('q')).toEqual(['u3'])
  })

  it('caps at the requested limit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okMg({ results: [row('u1'), row('u2'), row('u3')] })))
    expect(await api.searchFactUuids('q', 2)).toEqual(['u1', 'u2'])
  })
})

describe('auth/session endpoints', () => {
  it('introspects with a plain same-origin GET and caches the csrf token', async () => {
    const fetchMock = vi.fn(async () => okMg({ results: [], total: 0 }))
    let call = 0
    fetchMock.mockImplementation(async () => {
      call++
      return call === 1
        ? jsonResponse({ user: { id: 'u1', username: 'me', is_admin: false }, csrf_token: 'fresh' })
        : okMg({ results: [], total: 0 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const info = await api.introspect()
    expect(info.user).toMatchObject({ id: 'u1', username: 'me' })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/auth/session')
    expect(init.method).toBe('GET')
    expect(init.credentials).toBe('same-origin')

    // the cached token rides the next /mg POST
    await api.queryFacts('Entry', () => {})
    expect((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].headers).toMatchObject({
      'X-MG-CSRF': 'fresh',
    })
  })

  it('login POSTs credentials and caches the csrf token', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: 'signed in', user: { id: 'u1', username: 'me', is_admin: false }, csrf_token: 'tok' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const info = await api.login('me', 'pw')
    expect(info.csrf_token).toBe('tok')
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      username: 'me',
      password: 'pw',
    })
  })

  it("login's 401 (bad credentials) does NOT raise the session-dead handler", async () => {
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          { error: { type: 'AuthenticationError', message: 'Invalid username or password', details: { code: 'invalid_credentials' } } },
          401,
        ),
      ),
    )
    await expect(api.login('me', 'wrong')).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      message: 'Invalid username or password',
    })
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('stale-csrf refresh + retry-once', () => {
  const csrfErrorBody = { error: { type: 'PermissionDenied', message: 'csrf', details: { code: 'csrf_failed' } } }
  const sessionOk = jsonResponse({ user: { id: 'u1', username: 'me', is_admin: false }, csrf_token: 'fresh' })

  it('refreshes the token via GET /auth/session and retries ONCE on 403 csrf_failed', async () => {
    let step = 0
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      step++
      if (String(url) === '/auth/session') return sessionOk
      return step === 1 ? jsonResponse(csrfErrorBody, 403, 'Forbidden') : okMg({ results: [], total: 0 })
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.queryFacts('Entry', () => {})).resolves.toBe(0)
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([MG_PATH, '/auth/session', MG_PATH])
    // the retry carried the refreshed token
    const retryInit = fetchMock.mock.calls[2] as unknown as [string, RequestInit]
    expect(retryInit[1].headers).toMatchObject({ 'X-MG-CSRF': 'fresh' })
  })

  it('does not retry a second time when the retry also 403s', async () => {
    let mgCalls = 0
    let sessionCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        if (String(url) === '/auth/session') {
          sessionCalls++
          return sessionOk
        }
        mgCalls++
        return jsonResponse(csrfErrorBody, 403, 'Forbidden')
      }),
    )

    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({ status: 403, code: 'csrf_failed' })
    expect(mgCalls).toBe(2)
    expect(sessionCalls).toBe(1)
  })

  it('rethrows the original error when the refresh yields no token', async () => {
    let mgCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        if (String(url) === '/auth/session') {
          return jsonResponse({ user: { id: 'u1', username: 'me', is_admin: false } }, 200) // no csrf_token
        }
        mgCalls++
        return mgCalls === 1 ? jsonResponse(csrfErrorBody, 403, 'Forbidden') : okMg({ results: [], total: 0 })
      }),
    )

    await expect(api.queryFacts('Entry', () => {})).rejects.toMatchObject({ status: 403, code: 'csrf_failed' })
    expect(mgCalls).toBe(1) // no retry without a token
  })
})

describe('network-level failures', () => {
  it('routes TypeErrors through watchForAuthDeath (probe verdict raises the handler)', async () => {
    const handler = vi.fn()
    setSessionExpiredHandler(handler)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request) => {
        if (String(url) === '/auth/session') {
          return jsonResponse(
            { error: { type: 'AuthenticationError', message: 'no session', details: { code: 'invalid_session' } } },
            401,
          )
        }
        throw new TypeError('Failed to fetch')
      }),
    )
    await expect(api.queryFacts('Entry', () => {})).rejects.toBeInstanceOf(TypeError)
    expect(handler).toHaveBeenCalledTimes(1)
  })
})

describe('ApiError helpers', () => {
  it('isSessionDeadError keys on a 401 ApiError', () => {
    expect(isSessionDeadError(new ApiError('dead', 401, 'missing_auth'))).toBe(true)
    expect(isSessionDeadError(new ApiError('no', 403, 'csrf_failed'))).toBe(false)
    expect(isSessionDeadError(new TypeError('network'))).toBe(false)
  })

  it('isCsrfError keys on a 403 with the csrf_failed code', () => {
    expect(isCsrfError(new ApiError('stale', 403, 'csrf_failed'))).toBe(true)
    expect(isCsrfError(new ApiError('denied', 403, 'permission_denied'))).toBe(false)
    expect(isCsrfError(new ApiError('dead', 401, 'missing_auth'))).toBe(false)
  })
})
