import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api, entriesParamsQuery } from '../src/lib/api.js'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('entriesParamsQuery', () => {
  it('serializes params in a stable order', () => {
    expect(entriesParamsQuery({ unread: true, feed: 'https://x/feed', offset: 20, limit: 100 })).toBe(
      '?unread=1&feed=' + encodeURIComponent('https://x/feed') + '&limit=100&offset=20',
    )
    expect(entriesParamsQuery({})).toBe('')
  })
})

describe('api client', () => {
  it('unwraps the ok envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ok: true, entries: [], total: 0, offset: 0, limit: 100 })),
    )
    const data = await api.entries({ unread: true })
    expect(data.total).toBe(0)
  })

  it('throws ApiError with server code on error envelopes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ ok: false, error: 'booting', code: 'booting' }, 503)),
    )
    await expect(api.entries()).rejects.toMatchObject({
      name: 'ApiError',
      status: 503,
      code: 'booting',
      message: 'booting',
    })
  })

  it('throws ApiError with http code on malformed bodies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ nope: true }, 500)),
    )
    const err = await api.feeds().catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe('http')
  })

  it('unwraps entry detail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          entry: {
            uuid: 'u1',
            feed: 'f',
            feedTitle: 'F',
            entryId: 'e1',
            title: 'T',
            link: null,
            published: null,
            author: null,
            snippet: 's',
            canonicalAt: '',
            read: false,
            description: '<p>body</p>',
            contentType: 'text/html',
          },
        }),
      ),
    )
    const entry = await api.entry('u1')
    expect(entry.description).toBe('<p>body</p>')
    expect(entry.contentType).toBe('text/html')
  })

  it('posts uuids for markRead', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, marked: 1, unknown: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const out = await api.markRead(['u1'])
    expect(out.marked).toBe(1)
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(path).toBe('/api/read')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ uuids: ['u1'] })
  })

  it('watches for auth death on network-level failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    // session.ts probes /health with the real (stubbed) fetch — fine either way
    await expect(api.feeds()).rejects.toBeInstanceOf(TypeError)
  })
})
