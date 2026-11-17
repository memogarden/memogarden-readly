import { useCallback, useState } from 'react'
import { Sidebar } from './components/Sidebar.js'
import { EntryList } from './components/EntryList.js'
import { Reader } from './components/Reader.js'
import { useEntry, useEntries, useMarkRead, useMarkUnread, type View } from './lib/hooks.js'

export default function App() {
  const [view, setView] = useState<View>({ kind: 'unread' })
  const [selected, setSelected] = useState<string | null>(null)
  const entries = useEntries(view)
  const detail = useEntry(selected)
  const markRead = useMarkRead()
  const markUnread = useMarkUnread()

  const open = useCallback(
    (uuid: string) => {
      setSelected(uuid)
      markRead.mutate([uuid]) // read on open — optimistic, idempotent server-side
    },
    [markRead],
  )

  const toggleUnread = useCallback(
    (uuid: string) => {
      markUnread.mutate([uuid])
    },
    [markUnread],
  )

  const selectView = useCallback((v: View) => {
    setView(v)
    setSelected(null)
  }, [])

  return (
    <div className={`app ${selected ? 'reader-open' : ''}`}>
      <Sidebar view={view} onSelectView={selectView} />
      <main className="list-pane">
        <header className="list-header">
          <h1>
            {view.kind === 'unread' && 'All unread'}
            {view.kind === 'all' && 'All articles'}
            {view.kind === 'feed' && view.title}
            {view.kind === 'search' && `Search: ${view.query}`}
          </h1>
        </header>
        <EntryList
          view={view}
          data={entries.data}
          isLoading={entries.isLoading}
          error={entries.error as Error | null}
          selected={selected}
          onOpen={open}
          onToggleUnread={toggleUnread}
          onLoadMore={() => void entries.fetchNextPage()}
          hasNextPage={entries.hasNextPage}
        />
      </main>
      <Reader
        entry={detail.data ?? null}
        isLoading={detail.isLoading}
        onClose={() => setSelected(null)}
        onToggleUnread={toggleUnread}
      />
    </div>
  )
}
