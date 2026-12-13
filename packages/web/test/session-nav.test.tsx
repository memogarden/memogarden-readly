/** Session reading path: ← Previous must reach articles the session already
 *  opened, even after they left the current view (read rows drop out of the
 *  unread list once their refetch lands — that used to leave "prev unknown",
 *  so Previous stayed disabled for the whole session). Next walks forward
 *  through the same path, then falls to the view's rows. Moving within the
 *  path re-marks nothing: the entries are already read, and re-marking would
 *  undo an explicit "Mark unread". Browser history stays decoupled — the
 *  session stack lives in app state, hardware Back still closes the reader.
 *
 * Marks are local commits in webapp mode: "re-mark" assertions count outbox
 * journal enqueues (each mark writes exactly one, then deletes it on apply),
 * not network calls. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

import App from '../src/App.js'
import { __dbForTests } from '../src/lib/offline.js'
import { entry, feed, freshOffline, setOnline } from './offline-helpers.js'

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  setOnline(true)
  await freshOffline(
    [feed({ total: 3, unread: 3 })],
    [entry('u1'), entry('u2'), entry('u3')],
  )
  window.history.replaceState(null, '')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function renderApp() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<App />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  })
}

/** Count outbox journal enqueues that reference uuid (each mark = one). */
function enqueuesWith(uuid: string): number {
  const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
  return vi.mocked(db.enqueueOp).mock.calls.filter((c) => (c[0] as { uuids: string[] }).uuids.includes(uuid)).length
}

async function openRow(uuid: string) {
  const rowEl = await screen.findByText(uuid, { selector: '.entry-title' })
  fireEvent.click(rowEl.closest('.entry-row')!)
  await screen.findByText(`body of ${uuid}`) // rendered reader body
}

/** Wait until the invalidated unread refetch has dropped uuid from the list. */
async function goneFromList(uuid: string) {
  await waitFor(() =>
    expect(screen.queryByText(uuid, { selector: '.entry-title' })).toBeNull(),
  )
}

function prevButton(): HTMLButtonElement {
  return screen.getByText('← Previous') as HTMLButtonElement
}
function nextButton(): HTMLButtonElement {
  return screen.getByText('Next →') as HTMLButtonElement
}

describe('Reader session nav (browsing back through read articles)', () => {
  it('Previous reaches the article just left behind, after it left the unread view', async () => {
    renderApp()
    await openRow('u1')
    await goneFromList('u1') // marked read on open → refetch filtered it out
    // regression: index in the (now u2-topped) unread rows is -1 → prev unknown
    fireEvent.click(nextButton())
    await screen.findByText('body of u2')
    expect(prevButton().disabled).toBe(false) // the fix: session remembers u1
    fireEvent.click(prevButton())
    await screen.findByText('body of u1')
    expect(window.history.state?.uuid).toBe('u1') // same single history entry
    // and Next from u1 replays the forward path before touching the queue
    fireEvent.click(nextButton())
    await screen.findByText('body of u2')
  })

  it('never re-marks a session move read (would undo an explicit Mark unread)', async () => {
    const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
    vi.spyOn(db, 'enqueueOp')
    renderApp()
    await openRow('u1')
    await goneFromList('u1')
    fireEvent.click(nextButton())
    await screen.findByText('body of u2')
    fireEvent.click(prevButton())
    await screen.findByText('body of u1')
    await waitFor(() => expect(enqueuesWith('u1')).toBe(1)) // once: on open only
    fireEvent.click(nextButton())
    await screen.findByText('body of u2')
    expect(enqueuesWith('u1')).toBe(1) // the session move added nothing
  })

  it('after forward history is spent, Next slides down the remaining unread rows', async () => {
    renderApp()
    await openRow('u1')
    await goneFromList('u1')
    fireEvent.click(nextButton()) // → u2 (rows fallback)
    await screen.findByText('body of u2')
    await goneFromList('u2')
    fireEvent.click(prevButton()) // back to u1
    await screen.findByText('body of u1')
    fireEvent.click(nextButton()) // forward through the path → u2
    await screen.findByText('body of u2')
    fireEvent.click(nextButton()) // path spent → next unread row: u3
    await screen.findByText('body of u3')
    expect(nextButton().disabled).toBe(true) // u3 is the last unread row
  })

  it('a fresh list click branches: forward history is truncated, back still works', async () => {
    renderApp()
    await openRow('u1')
    await goneFromList('u1')
    fireEvent.click(nextButton()) // → u2
    await screen.findByText('body of u2')
    fireEvent.click(prevButton()) // → u1
    await screen.findByText('body of u1')
    fireEvent.click(screen.getByText('u3', { selector: '.entry-title' }).closest('.entry-row')!)
    await screen.findByText('body of u3')
    expect(nextButton().disabled).toBe(true) // u2 no longer forward-reachable
    fireEvent.click(prevButton()) // but the session path still goes home
    await screen.findByText('body of u1')
  })

  it('hardware Back closes the reader even from mid-path (stack ≠ browser history)', async () => {
    renderApp()
    await openRow('u1')
    fireEvent.click(nextButton())
    await screen.findByText('body of u2')
    expect(prevButton().disabled).toBe(false)
    const len = window.history.length
    window.history.back() // the Android back gesture
    await waitFor(() => expect(screen.getByText('Select an article to read.')).toBeTruthy())
    expect(window.history.length).toBe(len)
  })

  it('a reload mid-read seeds a fresh path: Previous starts disabled, no re-mark', async () => {
    window.history.replaceState({ readly: 'reader', uuid: 'u1' }, '')
    const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
    vi.spyOn(db, 'enqueueOp')
    renderApp()
    await screen.findByText('body of u1')
    expect(prevButton().disabled).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(enqueuesWith('u1')).toBe(0) // restore marks nothing
    expect(await db.getAllOps()).toHaveLength(0)
  })
})
