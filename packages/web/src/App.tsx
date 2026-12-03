import { useCallback, useEffect, useMemo, useState } from 'react'
import { Sidebar } from './components/Sidebar.js'
import { EntryList } from './components/EntryList.js'
import { Reader } from './components/Reader.js'
import { SyncStatus } from './components/SyncStatus.js'
import { useEntry, useEntries, useMarkRead, useMarkUnread, type View } from './lib/hooks.js'

interface ReaderHistoryState {
  readly: 'reader'
  uuid: string
}

function readerState(): ReaderHistoryState | null {
  const s = window.history.state as ReaderHistoryState | null
  return s?.readly === 'reader' && typeof s.uuid === 'string' ? s : null
}

export default function App() {
  const [view, setView] = useState<View>({ kind: 'unread' })
  // A reload (pull-to-refresh, menu reload, PWA relaunch) boots into the same
  // history entry the reader owns — restore the open article from it instead
  // of dropping the user back on the main view.
  const [selected, setSelected] = useState<string | null>(() => readerState()?.uuid ?? null)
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

  /** Prev/next walk the loaded rows of the current view (the list pane's
   *  order, newest-first). Previous = the row above (newer), next = the row
   *  below (older); both only reach rows already loaded. The selected row can
   *  leave a filtered (unread) view once its refetch lands — then "next"
   *  falls to the top of the remaining rows and "prev" is unknown. */
  const rows = useMemo(() => entries.data?.pages.flatMap((p) => p.entries) ?? [], [entries.data])
  const index = selected ? rows.findIndex((e) => e.uuid === selected) : -1
  const navigate = useCallback(
    (delta: -1 | 1) => {
      const at = index === -1 && delta === 1 ? 0 : index + delta
      const target = rows[at]
      if (target) open(target.uuid)
    },
    [rows, index, open],
  )

  const toggleUnread = useCallback(
    (uuid: string) => {
      markUnread.mutate([uuid])
    },
    [markUnread],
  )

  /** Android/PWA hardware Back must close the reader, not the app: while an
   *  article is open the app owns exactly one history entry (entered via
   *  pushState, article→article moves replaceState so Back never walks the
   *  article list). Any exit pops that entry, so popping back to the main
   *  entry closes the reader. */
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const s = e.state as ReaderHistoryState | null
      // forward past a closed reader restores the article; plain back closes
      setSelected(s?.readly === 'reader' && typeof s.uuid === 'string' ? s.uuid : null)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    const state = readerState()
    if (selected && !state) {
      window.history.pushState({ readly: 'reader', uuid: selected }, '')
    } else if (selected && state && state.uuid !== selected) {
      // article→article (prev/next, list click): same single entry, updated
      // payload so a forward re-entry restores the right article
      window.history.replaceState({ readly: 'reader', uuid: selected }, '')
    } else if (!selected && state) {
      // stale reader entry (reader closed while its entry somehow survived) —
      // strip the marker so the next Back exits the app cleanly
      window.history.replaceState(null, '')
    }
  }, [selected])

  const closeReader = useCallback(() => {
    if (readerState()) window.history.back() // pops the entry; popstate closes
    else setSelected(null)
  }, [])

  const selectView = useCallback((v: View) => {
    setView(v)
    if (readerState()) window.history.back() // reader entry must not survive the switch
    else setSelected(null)
  }, [])

  return (
    <div className={`app ${selected ? 'reader-open' : ''}`}>
      <SyncStatus />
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
        hasPrev={index > 0}
        hasNext={index === -1 ? rows.length > 0 : index < rows.length - 1}
        onNavigate={navigate}
        onClose={closeReader}
        onToggleUnread={toggleUnread}
      />
    </div>
  )
}
