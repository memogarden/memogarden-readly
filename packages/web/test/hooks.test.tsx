/** Regression test for the user-reported mark-all-read staleness: after
 *  marking the loaded unread set, the entries lists must be invalidated so
 *  an unread view refetches and the next unread batch slides in. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

vi.mock('../src/lib/api.js', () => ({
  api: {
    markRead: vi.fn(async () => ({ marked: 0, unknown: 0 })),
    markUnread: vi.fn(async () => ({ marked: 0, unknown: 0 })),
    feeds: vi.fn(),
    entries: vi.fn(),
    entry: vi.fn(),
    search: vi.fn(),
    sync: vi.fn(),
  },
  entriesParamsQuery: vi.fn(() => ''),
}))

import { api } from '../src/lib/api.js'
import { useEntries, useMarkAllRead } from '../src/lib/hooks.js'
import type { EntryRow } from '../src/lib/api.js'

function row(uuid: string, read: boolean): EntryRow {
  return {
    uuid,
    feed: 'https://x/feed',
    feedTitle: 'X',
    entryId: uuid,
    title: uuid,
    link: null,
    published: null,
    author: null,
    snippet: '',
    canonicalAt: '',
    read,
  }
}

function wrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
}

describe('useMarkAllRead', () => {
  beforeEach(() => {
    vi.mocked(api.markRead).mockClear()
    vi.mocked(api.markRead).mockResolvedValue({ marked: 1, unknown: 0 })
    vi.mocked(api.entries).mockClear()
  })

  it('chunks marks then invalidates the entries lists', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue()

    const rows = Array.from({ length: 3 }, (_, i) => row(`u${i}`, false))
    const { result } = renderHook(() => useMarkAllRead(), { wrapper: wrapper(qc) })

    await act(() => result.current.mutateAsync(rows))

    expect(api.markRead).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.markRead).mock.calls[0]?.[0]).toEqual(['u0', 'u1', 'u2'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['entries'] })
    // feeds counts get re-validated too (via the inner markRead mutation)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['feeds'] })
  })

  it('an observed unread view refetches to the next batch after mark-all', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let fetches = 0
    vi.mocked(api.entries).mockImplementation(async () => {
      fetches++
      return fetches === 1
        ? { entries: [row('u0', false)], total: 2, offset: 0, limit: 100 }
        : { entries: [row('u1', false)], total: 1, offset: 0, limit: 100 }
    })

    const { result } = renderHook(
      () => ({
        entries: useEntries({ kind: 'unread' }),
        markAll: useMarkAllRead(),
      }),
      { wrapper: wrapper(qc) },
    )

    // initial load: u0
    await waitFor(() => expect(result.current.entries.data).toBeDefined())
    expect(result.current.entries.data?.pages[0].entries.map((e) => e.uuid)).toEqual(['u0'])

    await act(() => result.current.markAll.mutateAsync(result.current.entries.data!.pages[0].entries))

    // invalidation refetches the unread view: u0 left the filtered set, the
    // next unread (u1) slides into its place
    await waitFor(() => {
      expect(result.current.entries.data?.pages[0].entries.map((e) => e.uuid)).toEqual(['u1'])
    })
    expect(fetches).toBeGreaterThanOrEqual(2)
  })
})
