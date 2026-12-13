/** Replica-backed hooks (offline-first): mark-all-read must still invalidate
 *  the entries lists (the user-reported staleness regression), the unread
 *  view must slide to the next batch, and marks must apply to the replica +
 *  store with no network call at all (webapp mode: read state commits
 *  locally). Assertions run against the replica and the IDB backend — the
 *  api module is only mocked so an accidental network call would show. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

vi.mock('../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.js')>()
  return {
    ...actual,
    api: {
      factProbe: vi.fn(async () => {
        throw new TypeError('offline in tests')
      }),
      queryFacts: vi.fn(async () => {
        throw new TypeError('offline in tests')
      }),
      searchFactUuids: vi.fn(async () => []),
      introspect: vi.fn(),
      login: vi.fn(),
    },
  }
})

import { api } from '../src/lib/api.js'
import { useEntries, useEntry, useFeeds, useMarkAllRead, useMarkRead } from '../src/lib/hooks.js'
import { __dbForTests, getOfflineSnapshot, replicaEntryDetail } from '../src/lib/offline.js'
import { entry, feed, freshOffline, setOnline } from './offline-helpers.js'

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
  setOnline(true)
  await freshOffline(seededFeeds(), seededEntries())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useMarkAllRead', () => {
  it('chunks marks into outbox ops, commits locally, and invalidates the lists', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue()

    // 201 unread rows → the 200-row chunk boundary is crossed exactly once
    const many = Array.from({ length: 201 }, (_, i) => entry(`m${i}`))
    await freshOffline([feed({ total: 201, unread: 201 })], many)
    const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
    const enqueueSpy = vi.spyOn(db, 'enqueueOp')

    const { result } = renderHook(() => useMarkAllRead(), { wrapper: wrapper(qc) })
    await act(() => result.current.mutateAsync(many))

    const chunks = enqueueSpy.mock.calls.map((c) => (c[0] as { uuids: string[] }).uuids)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toHaveLength(200)
    expect(chunks[1]).toHaveLength(1)
    // each chunk commits locally — the journal rows are gone when it lands
    expect(await db.getAllOps()).toHaveLength(0)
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

  it('marks apply to the replica and feed counts with zero network, online or not', async () => {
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
    vi.mocked(api.factProbe).mockClear()
    vi.mocked(api.queryFacts).mockClear()

    setOnline(false)
    await act(() => result.current.markRead.mutateAsync(['u0', 'u1']))
    // no network attempt at all — the mark committed locally
    expect(api.factProbe).not.toHaveBeenCalled()
    expect(api.queryFacts).not.toHaveBeenCalled()
    expect(getOfflineSnapshot().pending).toBe(0)
    expect(await (__dbForTests() as import('../src/lib/offline-db.js').OfflineBackend).getAllOps()).toHaveLength(0)

    await waitFor(() => {
      expect(result.current.feeds.data?.totals.unread).toBe(1)
      expect(result.current.entries.data?.pages[0].entries.map((e) => e.uuid)).toEqual(['u2'])
    })
    expect(replicaEntryDetail('u0')?.read).toBe(true)
    expect(replicaEntryDetail('u1')?.read).toBe(true)
  })
})

describe('optimistic detail patch (S2/S6)', () => {
  it('patches the FLAT EntryDetail cache for open articles (no {entry:...} wrapper)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // access `data` during render so the observer tracks it (the reader
    // component renders entry.read the same way)
    const { result } = renderHook(
      () => {
        const detail = useEntry('u0')
        const markRead = useMarkRead()
        return { read: detail.data?.read, markRead }
      },
      { wrapper: wrapper(qc) },
    )

    await waitFor(() => expect(result.current.read).toBe(false))
    // useEntry stores the bare replicaEntryDetail payload — a flat EntryDetail
    expect(qc.getQueryData(['entry', 'u0'])).toMatchObject({
      uuid: 'u0',
      read: false,
      description: expect.stringContaining('body of u0'),
    })

    await act(() => result.current.markRead.mutateAsync(['u0']))
    // the onMutate patch flipped `read` on the flat object itself
    await waitFor(() => expect(result.current.read).toBe(true))
    expect(qc.getQueryData(['entry', 'u0'])).toMatchObject({ uuid: 'u0', read: true })
    expect(qc.getQueryData(['entry', 'u0'])).not.toHaveProperty('entry')
  })

  it('rolls the optimistic patches back when the outbox enqueue fails', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue()
    const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
    const enqueueSpy = vi.spyOn(db, 'enqueueOp').mockRejectedValueOnce(new Error('idb full'))

    const { result } = renderHook(() => ({ detail: useEntry('u0'), markRead: useMarkRead() }), {
      wrapper: wrapper(qc),
    })
    await waitFor(() => expect(result.current.detail.data).toBeDefined())

    await act(async () => {
      await expect(result.current.markRead.mutateAsync(['u0'])).rejects.toThrow('idb full')
    })
    expect(enqueueSpy).toHaveBeenCalled()
    // onError re-derives every patched cache family from the (untouched)
    // replica — no ghost optimism survives
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['entry'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['entries'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['feeds'] })
    // and the op never reached the outbox
    expect((await db.getAllOps())).toHaveLength(0)
    // the replica kept its pre-mutation truth
    expect(replicaEntryDetail('u0')?.read).toBe(false)
  })
})
