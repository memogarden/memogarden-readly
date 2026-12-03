/** Replica-backed hooks (offline-first): mark-all-read must still invalidate
 *  the entries lists (the user-reported staleness regression), the unread
 *  view must slide to the next batch, and marks must apply to the replica +
 *  queue while offline. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

vi.mock('../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.js')>()
  return {
    ...actual,
    api: {
      feeds: vi.fn(),
      entries: vi.fn(),
      entry: vi.fn(),
      markRead: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      markUnread: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      search: vi.fn(),
      pull: vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
      sync: vi.fn(),
    },
  }
})

import { api } from '../src/lib/api.js'
import { useEntries, useFeeds, useMarkAllRead, useMarkRead } from '../src/lib/hooks.js'
import { drainOutbox, getOfflineSnapshot } from '../src/lib/offline.js'
import { entry, feed, freshOffline, settle, setOnline } from './offline-helpers.js'

function wrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
}

const seededFeeds = () => [feed({ total: 3, unread: 3 })]
const seededEntries = () => [entry('u0'), entry('u1'), entry('u2')]

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  vi.mocked(api.markRead).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
  vi.mocked(api.markUnread).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
  setOnline(true)
  await freshOffline(seededFeeds(), seededEntries())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useMarkAllRead', () => {
  it('chunks marks then invalidates the entries lists', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue()

    const rows = seededEntries()
    const { result } = renderHook(() => useMarkAllRead(), { wrapper: wrapper(qc) })

    await act(() => result.current.mutateAsync(rows))

    expect(api.markRead).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.markRead).mock.calls[0]?.[0]).toEqual(['u0', 'u1', 'u2'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['entries'] })
    // feeds counts get re-validated too (via the inner markRead mutation)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['feeds'] })
  })

  it('an observed unread view refetches to empty after mark-all (no staleness)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { result } = renderHook(
      () => ({
        entries: useEntries({ kind: 'unread' }),
        markAll: useMarkAllRead(),
      }),
      { wrapper: wrapper(qc) },
    )

    await waitFor(() => expect(result.current.entries.data).toBeDefined())
    expect(result.current.entries.data?.pages[0].entries.map((e) => e.uuid)).toEqual(['u0', 'u1', 'u2'])

    await act(() => result.current.markAll.mutateAsync(result.current.entries.data!.pages[0].entries))

    // invalidation refetches the unread view from the replica: the marked
    // rows left the filtered set — nothing stale remains
    await waitFor(() => {
      expect(result.current.entries.data?.pages[0].entries).toEqual([])
    })
  })

  it('marks apply to the replica and feed counts, online or not', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { result } = renderHook(
      () => ({
        entries: useEntries({ kind: 'unread' }),
        feeds: useFeeds(),
        markRead: useMarkRead(),
      }),
      { wrapper: wrapper(qc) },
    )

    await waitFor(() => expect(result.current.feeds.data).toBeDefined())
    expect(result.current.feeds.data?.totals.unread).toBe(3)

    setOnline(false)
    await act(() => result.current.markRead.mutateAsync(['u0', 'u1']))
    // no network attempt while offline — the op waits in the outbox
    expect(api.markRead).not.toHaveBeenCalled()
    expect(getOfflineSnapshot().pending).toBe(1)

    await waitFor(() => {
      expect(result.current.feeds.data?.totals.unread).toBe(1)
      expect(result.current.entries.data?.pages[0].entries.map((e) => e.uuid)).toEqual(['u2'])
    })

    // back online: the queued op drains
    setOnline(true)
    await drainOutbox()
    await settle()
    expect(api.markRead).toHaveBeenCalledWith(['u0', 'u1'])
    expect(getOfflineSnapshot().pending).toBe(0)
  })
})
