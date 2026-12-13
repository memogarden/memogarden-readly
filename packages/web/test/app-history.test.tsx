/** Android/PWA hardware Back must close the reader instead of exiting the
 *  app: App keeps exactly one history entry while an article is open
 *  (pushState on open, replaceState semantics via "never push twice"),
 *  and popping it lands back on the list view.
 *
 * Offline-first: data now comes from the local replica, so these tests seed
 * the offline store instead of mocking read endpoints; the api module is
 * mocked only so an accidental network call would show, and marks are
 * asserted against the replica + store. */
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
import { __dbForTests, replicaEntryDetail } from '../src/lib/offline.js'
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
    [feed({ total: 2, unread: 2 })],
    [entry('u0', { description: '<p>hi</p>' }), entry('u1', { description: '<p>hi u1</p>' })],
  )
  // guarantee a clean current entry (jsdom's back() is async, so popping in
  // a loop would hang; stale deeper entries don't affect these assertions)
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

async function openFirstArticle() {
  const rowEl = await screen.findByText('u0', { selector: '.entry-title' })
  fireEvent.click(rowEl.closest('.entry-row')!)
  await screen.findByText('hi') // rendered reader body
}

describe('App history integration (Android Back closes the reader)', () => {
  it('pushes exactly one entry on open; hardware Back (popstate) closes the reader', async () => {
    renderApp()
    await openFirstArticle()
    expect(window.history.state?.readly).toBe('reader')

    window.history.back() // the Android back gesture
    await waitFor(() => expect(screen.getByText('Select an article to read.')).toBeTruthy())
    expect(window.history.state?.readly ?? null).toBeNull()
    // opening marked u0 read — a local commit: replica flipped, journal empty
    await waitFor(() => expect(replicaEntryDetail('u0')?.read).toBe(true))
    expect(await (__dbForTests() as import('../src/lib/offline-db.js').OfflineBackend).getAllOps()).toHaveLength(0)
  })

  it('article→article navigation (prev/next) does not stack history entries', async () => {
    renderApp()
    await openFirstArticle()
    const len = window.history.length

    fireEvent.click(screen.getByText('Next →'))
    await screen.findByText('u1', { selector: '.reader-title' })

    expect(window.history.length).toBe(len) // replaceState semantics: still one entry
    expect(window.history.state?.readly).toBe('reader')
    expect(window.history.state?.uuid).toBe('u1')
  })

  it('switching views from the sidebar pops the reader entry too', async () => {
    renderApp()
    await openFirstArticle()
    expect(window.history.state?.readly).toBe('reader')

    fireEvent.click(screen.getByText('All articles')) // sidebar view switch
    await waitFor(() => expect(screen.getByText('Select an article to read.')).toBeTruthy())
    // back() popped the reader entry — the session is on the plain main view
    expect(window.history.state?.readly ?? null).toBeNull()
    expect(screen.queryByText('Next →')).toBeNull()
  })

  it('boots back into the article when reloaded mid-read (pull-to-refresh)', async () => {
    // a reload replays the same history entry the reader owns
    window.history.replaceState({ readly: 'reader', uuid: 'u0' }, '')
    renderApp()
    await screen.findByText('hi') // the reader body, straight from boot
    expect(window.history.state?.readly).toBe('reader')
    expect(window.history.state?.uuid).toBe('u0')
    // restore must not re-mark the article read (only open() does that)
    await new Promise((r) => setTimeout(r, 20))
    const db = __dbForTests() as import('../src/lib/offline-db.js').OfflineBackend
    expect(await db.getAllOps()).toHaveLength(0) // no journal activity
    expect(replicaEntryDetail('u0')?.read).toBe(false) // and no local mark either
  })
})
