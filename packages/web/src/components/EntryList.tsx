import type { InfiniteData } from '@tanstack/react-query'
import type { EntryRow } from '../lib/api.js'
import type { EntriesPage, View } from '../lib/hooks.js'

interface EntryListProps {
  view: View
  data: InfiniteData<EntriesPage> | undefined
  isLoading: boolean
  error: Error | null
  selected: string | null
  onOpen(uuid: string): void
  onToggleUnread(uuid: string): void
  onLoadMore(): void
  hasNextPage: boolean
}

function formatWhen(iso: string | null): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ''
  const d = new Date(ms)
  const now = new Date()
  const sameYear = d.getFullYear() === now.getFullYear()
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

export function EntryList({ view, data, isLoading, error, selected, onOpen, onToggleUnread, onLoadMore, hasNextPage }: EntryListProps) {
  const pages = data?.pages ?? []
  const rows: EntryRow[] = pages.flatMap((p) => p.entries)
  const total = 'total' in (pages[0] ?? {}) ? (pages[0] as { total: number }).total : rows.length

  return (
    <>
      <ul className="entry-list">
        {rows.map((e) => (
          <li key={e.uuid} className={e.uuid === selected ? 'selected' : ''}>
            <div
              className={`entry-row ${e.read ? 'read' : 'unread'}`}
              role="button"
              tabIndex={0}
              onClick={() => onOpen(e.uuid)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  onOpen(e.uuid)
                }
              }}
            >
              <span className="dot" aria-hidden="true" />
              <div className="entry-main">
                <span className="entry-title">{e.title}</span>
                <span className="entry-meta">
                  {e.feedTitle ?? e.feed}
                  {e.author ? ` · ${e.author}` : ''}
                  {e.published ? ` · ${formatWhen(e.published)}` : ''}
                </span>
                {e.snippet && <span className="entry-snippet">{e.snippet}</span>}
              </div>
              {e.read && (
                <button
                  className="icon-btn"
                  title="Mark unread"
                  aria-label="Mark unread"
                  onClick={(ev) => {
                    ev.stopPropagation()
                    onToggleUnread(e.uuid)
                  }}
                >
                  ↺
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {isLoading && <p className="pane-status">Loading…</p>}
      {!isLoading && error instanceof Error && <p className="pane-status error">Failed to load: {error.message}</p>}
      {!isLoading && rows.length === 0 && view.kind !== 'search' && <p className="pane-status">Nothing here — all caught up.</p>}
      {!isLoading && rows.length === 0 && view.kind === 'search' && <p className="pane-status">No matches.</p>}
      {hasNextPage && (
        <button className="load-more" onClick={onLoadMore} disabled={isLoading}>
          Load older
        </button>
      )}
    </>
  )
}
