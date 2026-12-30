import { useCallback, useEffect, useMemo, useState } from 'react'
import { Sidebar } from './components/Sidebar.js'
import { EntryList } from './components/EntryList.js'
import { Reader } from './components/Reader.js'
import { SyncStatus } from './components/SyncStatus.js'
import { SatellitePanel } from './components/SatellitePanel.js'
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
  // Session reading path: every article opened this session is appended (a
  // fresh open truncates the forward branch, browser-style), so ← Previous
  // replays that path even after articles left the current view — read rows
  // drop out of the unread list, but the session remembers them. Next walks
  // forward through the path first, then falls to the view's rows. Moving
  // within the path never re-marks read: entries were opened (read) earlier,
  // and re-marking would fight an explicit "Mark unread".
  const [nav, setNav] = useState<{ stack: string[]; pos: number }>(() => {
    const boot = readerState()?.uuid
    return boot ? { stack: [boot], pos: 0 } : { stack: [], pos: -1 }
  })
  const entries = useEntries(view)
  const detail = useEntry(selected)
  const markRead = useMarkRead()
  const markUnread = useMarkUnread()

  const open = useCallback(
    (uuid: string) => {
      setNav((n) => (n.stack[n.pos] === uuid ? n : { stack: [...n.stack.slice(0, n.pos + 1), uuid], pos: n.pos + 1 }))
      setSelected(uuid)
      markRead.mutate([uuid]) // read on open — optimistic, idempotent local commit
    },
    [markRead],
  )

  const rows = useMemo(() => entries.data?.pages.flatMap((p) => p.entries) ?? [], [entries.data])
  const index = selected ? rows.findIndex((e) => e.uuid === selected) : -1
  const navigate = useCallback(
    (delta: -1 | 1) => {
      // back/forward within this session's reading path — reaches rows the
      // unread view already filtered away; no markRead on the move (entries
      // were read when opened, and re-marking would fight "Mark unread")
      if (delta === -1 && nav.pos > 0) {
        setNav((n) => ({ ...n, pos: Math.max(0, n.pos - 1) }))
        setSelected(nav.stack[nav.pos - 1])
        return
      }
      if (delta === 1 && nav.pos < nav.stack.length - 1) {
        setNav((n) => ({ ...n, pos: Math.min(n.stack.length - 1, n.pos + 1) }))
        setSelected(nav.stack[nav.pos + 1])
        return
      }
      // forward history spent — Next slides down the current view's rows
      if (delta === 1) {
        const at = index === -1 ? 0 : index + 1
        const target = rows[at]
        if (target) open(target.uuid)
      }
    },
    [nav, index, rows, open],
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
      <SatellitePanel />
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
        hasPrev={nav.pos > 0}
        hasNext={
          nav.pos < nav.stack.length - 1 ||
          (index === -1 ? rows.length > 0 : index < rows.length - 1)
        }
        onNavigate={navigate}
        onClose={closeReader}
        onToggleUnread={toggleUnread}
      />
    </div>
  )
}
