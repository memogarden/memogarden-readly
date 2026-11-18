import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { api, type EntriesParams, type EntryRow, type FeedsPayload } from './api.js'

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
  return useQuery({ queryKey: ['feeds'], queryFn: api.feeds, refetchInterval: 60_000 })
}

export function useEntries(view: View) {
  return useInfiniteQuery<EntriesPage, Error, InfiniteData<EntriesPage>, string[], number>({
    queryKey: ['entries', viewKey(view)],
    queryFn: ({ pageParam }) =>
      view.kind === 'search'
        ? api.search(view.query)
        : api.entries({ ...entriesParams(view), limit: PAGE_LIMIT, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last): number | undefined => {
      if (!('total' in last)) return undefined // search: single page
      const next = last.offset + last.entries.length
      return next < last.total ? next : undefined
    },
    enabled: view.kind !== 'search' || view.query.trim().length > 0,
    refetchInterval: 60_000,
  })
}

export function useEntry(uuid: string | null) {
  return useQuery({
    queryKey: ['entry', uuid],
    queryFn: () => api.entry(uuid as string),
    enabled: uuid !== null,
  })
}

/** Patch every cached entries list + the detail, optimistically. Feeds
 *  counts are re-validated via the mutation's onSuccess invalidation. */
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
    qc.setQueryData<{ entry: EntryRow }>(['entry', uuid], (data) =>
      data ? { ...data, entry: { ...data.entry, read } } : data,
    )
  }
}

export function useMarkRead() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (uuids: string[]) => api.markRead(uuids),
    onMutate: (uuids) => patchReadCaches(qc, uuids, true),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['feeds'] })
    },
  })
}

export function useMarkUnread() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (uuids: string[]) => api.markUnread(uuids),
    onMutate: (uuids) => patchReadCaches(qc, uuids, false),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['feeds'] })
    },
  })
}

/** Mark every currently-loaded unread article read (the "mark all read"
 *  button), then refetch the lists — in an unread view the just-marked rows
 *  leave the filtered set and the next unread batch slides into their place
 *  (offsets are positions in the server's filtered set, so a page-0 refetch
 *  is exactly "the next 100 unread"). */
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
