import { useState } from 'react'
import { useFeeds, useMarkAllRead, useEntries, type View } from '../lib/hooks.js'

interface SidebarProps {
  view: View
  onSelectView(view: View): void
}

export function Sidebar({ view, onSelectView }: SidebarProps) {
  const feeds = useFeeds()
  const [query, setQuery] = useState('')
  const totals = feeds.data?.totals

  return (
    <nav className="sidebar">
      <div className="brand">readly</div>
      <form
        className="search"
        onSubmit={(e) => {
          e.preventDefault()
          if (query.trim()) onSelectView({ kind: 'search', query: query.trim() })
        }}
      >
        <input
          type="search"
          placeholder="Search articles…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search articles"
        />
      </form>
      <button
        className="nav-item all-unread"
        data-active={view.kind === 'unread'}
        onClick={() => onSelectView({ kind: 'unread' })}
      >
        All unread <span className="badge">{totals?.unread ?? '…'}</span>
      </button>
      <button className="nav-item" data-active={view.kind === 'all'} onClick={() => onSelectView({ kind: 'all' })}>
        All articles
      </button>
      <h2 className="feeds-heading">Feeds</h2>
      <ul className="feed-list">
        {(feeds.data?.feeds ?? []).map((f) => (
          <li key={f.xmlUrl}>
            <button
              className="nav-item"
              data-active={view.kind === 'feed' && view.xmlUrl === f.xmlUrl}
              onClick={() => onSelectView({ kind: 'feed', xmlUrl: f.xmlUrl, title: f.title })}
            >
              <span className="feed-title">{f.title}</span>
              {f.unread > 0 && <span className="badge">{f.unread}</span>}
            </button>
          </li>
        ))}
      </ul>
      <MarkAllRead view={view} />
    </nav>
  )
}

/** Mark-all-read button scoped to the current view; hidden while searching. */
function MarkAllRead({ view }: { view: View }) {
  const entries = useEntries(view)
  const markAll = useMarkAllRead()
  const rows = entries.data?.pages.flatMap((p) => p.entries) ?? []
  const unreadCount = rows.filter((r) => !r.read).length

  if (view.kind === 'search') return null
  return (
    <button
      className="mark-all"
      disabled={markAll.isPending || unreadCount === 0}
      onClick={() => markAll.mutate(rows)}
      title="Marks the articles currently listed — load older pages first if the backlog is longer"
    >
      {markAll.isPending ? 'Marking…' : `Mark all read${unreadCount ? ` (${unreadCount})` : ''}`}
    </button>
  )
}
