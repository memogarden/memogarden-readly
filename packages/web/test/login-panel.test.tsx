/** The webapp-mode login view: SyncStatus hosts the LoginPanel on the
 *  auth-expired pause; submitting drives api.login and (on success)
 *  resumeAfterLogin; a 401 shows the invalid-credentials line, anything
 *  else the couldn't-reach line. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

vi.mock('../src/lib/offline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/offline.js')>()
  return {
    ...actual, // the live offline orchestrator backs SyncStatus
    resumeAfterLogin: vi.fn(async () => {}),
  }
})

vi.mock('../src/lib/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.js')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      login: vi.fn(),
    },
  }
})

import { ApiError, api } from '../src/lib/api.js'
import { notifyAuthExpired, resumeAfterLogin } from '../src/lib/offline.js'
import { SyncStatus } from '../src/components/SyncStatus.js'
import { freshOffline } from './offline-helpers.js'

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<SyncStatus />, {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  })
}

async function submit(username: string, password: string) {
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: username } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } })
  fireEvent.submit(screen.getByTestId('login-panel'))
}

beforeEach(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  await freshOffline([], [])
  vi.mocked(api.login).mockReset()
  vi.mocked(resumeAfterLogin).mockReset().mockResolvedValue()
  notifyAuthExpired() // the banner hosts the panel
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('LoginPanel', () => {
  it('renders inside the auth-expired banner with labelled inputs', async () => {
    renderPanel()
    expect(await screen.findByText(/Sign in to MemoGarden/)).toBeTruthy()
    expect(screen.getByTestId('login-panel')).toBeTruthy()
    expect(screen.getByLabelText('Username').getAttribute('autocomplete')).toBe('username')
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('current-password')
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password')
  })

  it('submits credentials to api.login', async () => {
    vi.mocked(api.login).mockResolvedValue({
      user: { id: 'u1', username: 'me', is_admin: false },
      csrf_token: 'tok',
    })
    renderPanel()
    await submit('me', 'hunter2')
    await waitFor(() => expect(api.login).toHaveBeenCalledWith('me', 'hunter2'))
    expect(screen.queryByTestId('login-error')).toBeNull()
  })

  it('shows the invalid-credentials line on a 401 and does not resume', async () => {
    vi.mocked(api.login).mockRejectedValue(new ApiError('Invalid username or password', 401, 'invalid_credentials'))
    renderPanel()
    await submit('me', 'wrong')
    const err = await screen.findByTestId('login-error')
    expect(err.textContent).toBe('Invalid username or password.')
    expect(resumeAfterLogin).not.toHaveBeenCalled()
  })

  it('shows the could-not-reach line on any other failure', async () => {
    vi.mocked(api.login).mockRejectedValue(new ApiError('502 Bad Gateway', 502, 'http'))
    renderPanel()
    await submit('me', 'pw')
    const err = await screen.findByTestId('login-error')
    expect(err.textContent).toBe("Couldn't reach MemoGarden, try again.")
    expect(resumeAfterLogin).not.toHaveBeenCalled()
  })

  it('resumes sync after a successful login', async () => {
    vi.mocked(api.login).mockResolvedValue({
      user: { id: 'u1', username: 'me', is_admin: false },
      csrf_token: 'tok',
    })
    renderPanel()
    await submit('me', 'hunter2')
    await waitFor(() => expect(resumeAfterLogin).toHaveBeenCalledTimes(1))
  })
})
