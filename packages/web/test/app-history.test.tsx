/** Android/PWA hardware Back must close the reader instead of exiting the
 *  app: App keeps exactly one history entry while an article is open
 *  (pushState on open, replaceState semantics via "never push twice"),
 *  and popping it lands back on the list view.
 *
 * Offline-first: data now comes from the local replica, so these tests seed
 * the offline store instead of mocking read endpoints; only the drain calls
 * (markRead/markUnread) are mocked at the api boundary. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

vi.mock('../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.js')>()
  return {
    ...actual,
    api: {
      feeds: vi.fn(),
      entries: vi.fn(),
      entry: vi.fn(),
      markRead: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      markUnread: vi.fn(async () => ({ marked: 0, unknown: 0 })),
      search: vi.fn(),
      pull: vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
      sync: vi.fn(),
    },
  }
})

import { api } from '../src/lib/api.js'
import App from '../src/App.js'
import { entry, feed, freshOffline, setOnline } from './offline-helpers.js'

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  vi.mocked(api.markRead).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
  vi.mocked(api.markUnread).mockClear().mockResolvedValue({ marked: 1, unknown: 0 })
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
    // opening marks read — via the outbox drain
    await waitFor(() =>
      expect(vi.mocked(api.markRead).mock.calls.map((c) => c[0])).toContainEqual(['u0']),
    )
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
    expect(vi.mocked(api.markRead)).not.toHaveBeenCalled()
  })
})
