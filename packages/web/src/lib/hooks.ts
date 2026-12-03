/** Read hooks — all reads come from the local hydrated replica (offline-first,
 *  Layer 2): feeds, list pagination, search, unread filters, article bodies.
 *  `networkMode: 'always'` keeps react-query running offline; the queryFns
 *  are pure replica reads, so they succeed with zero network. Fresh data
 *  arrives via the offline orchestrator's background pull (invalidation on
 *  change only). */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { markOffline, replicaEntries, replicaEntryDetail, replicaFeedsPayload, replicaSearch, whenOfflineReady } from './offline.js'
import type { EntriesParams, EntryDetail, EntryRow, FeedsPayload } from './api.js'

/** What the list pane is showing. */
export type View =
  | { kind: 'unread' }
  | { kind: 'all' }
  | { kind: 'feed'; xmlUrl: string; title: string }
  | { kind: 'search'; query: string }

/** Stable cache-key fragment for a view. */
export function viewKey(view: View): string {
  switch (view.kind) {
    case 'feed':
      return `feed:${view.xmlUrl}`
    case 'search':
      return `search:${view.query}`
    default:
      return view.kind
  }
}

function entriesParams(view: View): EntriesParams {
  switch (view.kind) {
    case 'unread':
      return { unread: true }
    case 'feed':
      return { feed: view.xmlUrl }
    case 'all':
    case 'search':
      return {}
  }
}

/** Search answers a single page ({entries, query}); list views page. */
export type EntriesPage = { entries: EntryRow[]; total: number; offset: number; limit: number } | { entries: EntryRow[]; query: string }

const PAGE_LIMIT = 100

export function useFeeds() {
  return useQuery({
    queryKey: ['feeds'],
    queryFn: async () => {
      await whenOfflineReady()
      return replicaFeedsPayload()
    },
    networkMode: 'always',
    refetchInterval: 60_000,
  })
}

export function useEntries(view: View) {
  return useInfiniteQuery<EntriesPage, Error, InfiniteData<EntriesPage>, string[], number>({
    queryKey: ['entries', viewKey(view)],
    queryFn: async ({ pageParam }) => {
      await whenOfflineReady()
      return view.kind === 'search'
        ? replicaSearch(view.query)
        : replicaEntries({ ...entriesParams(view), limit: PAGE_LIMIT, offset: pageParam })
    },
    initialPageParam: 0,
    getNextPageParam: (last): number | undefined => {
      if (!('total' in last)) return undefined // search: single page
      const next = last.offset + last.entries.length
      return next < last.total ? next : undefined
    },
    enabled: view.kind !== 'search' || view.query.trim().length > 0,
    networkMode: 'always',
    refetchInterval: 60_000,
  })
}

export function useEntry(uuid: string | null) {
  return useQuery({
    queryKey: ['entry', uuid],
    queryFn: async () => {
      await whenOfflineReady()
      const detail = uuid ? replicaEntryDetail(uuid) : null
      if (!detail) throw new Error('no such entry')
      return detail
    },
    enabled: uuid !== null,
    networkMode: 'always',
  })
}

/** Patch every cached entries list + the detail, optimistically (the instant
 *  UI flip). The detail cache holds a flat EntryDetail (`useEntry` stores the
 *  payload of replicaEntryDetail directly). The replica itself is updated by
 *  markOffline; feeds + entries caches re-derive via the mutation's
 *  invalidation. */
function patchReadCaches(qc: ReturnType<typeof useQueryClient>, uuids: string[], read: boolean): void {
  const ids = new Set(uuids)
  qc.setQueriesData<{ pages: EntriesPage[] }>({ queryKey: ['entries'] }, (data) => {
    if (!data) return data
    return {
      ...data,
      pages: data.pages.map((page) => ({
        ...page,
        entries: page.entries.map((e) => (ids.has(e.uuid) ? { ...e, read } : e)),
      })),
    }
  })
  for (const uuid of uuids) {
    qc.setQueryData<EntryDetail>(['entry', uuid], (prev) => (prev ? { ...prev, read } : prev))
  }
}

/** Roll the optimistic UI patches back by re-deriving from the replica: the
 *  patches touch react-query caches only, and markOffline applies to the
 *  replica strictly after its IDB enqueue resolves — so if the enqueue
 *  failed, the replica never changed and a refetch clears the ghost
 *  optimism. */
function rollbackReadCaches(qc: ReturnType<typeof useQueryClient>): void {
  void qc.invalidateQueries({ queryKey: ['feeds'] })
  void qc.invalidateQueries({ queryKey: ['entries'] })
  void qc.invalidateQueries({ queryKey: ['entry'] })
}

export function useMarkRead() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (uuids: string[]) => markOffline(true, uuids),
    networkMode: 'always',
    onMutate: (uuids) => patchReadCaches(qc, uuids, true),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['feeds'] })
      void qc.invalidateQueries({ queryKey: ['entries'] })
    },
    onError: () => rollbackReadCaches(qc),
  })
}

export function useMarkUnread() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (uuids: string[]) => markOffline(false, uuids),
    networkMode: 'always',
    onMutate: (uuids) => patchReadCaches(qc, uuids, false),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['feeds'] })
      void qc.invalidateQueries({ queryKey: ['entries'] })
    },
    onError: () => rollbackReadCaches(qc),
  })
}

/** Mark every currently-loaded unread article read (the "mark all read"
 *  button), then re-derive the lists — in an unread view the just-marked rows
 *  leave the filtered set and the next unread batch slides into their place
 *  (offsets are positions in the replica's filtered set, so a page-0 refetch
 *  is exactly "the next 100 unread"). Each chunk is its own outbox op. */
export function useMarkAllRead() {
  const qc = useQueryClient()
  const markRead = useMarkRead()
  return useMutation({
    mutationFn: async (rows: EntryRow[]) => {
      const unread = rows.filter((e) => !e.read).map((e) => e.uuid)
      const CHUNK = 200
      for (let i = 0; i < unread.length; i += CHUNK) {
        await markRead.mutateAsync(unread.slice(i, i + CHUNK))
      }
      return unread.length
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['entries'] })
    },
  })
}

/** Aggregate feeds payload shape used by the sidebar; exported for tests. */
export type { FeedsPayload }
