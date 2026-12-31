/** SatellitePanel component test (impl-spec phase3 §5.b item 5 + phase-4
 *  enabler): the panel is rendered with the composition module MOCKED
 *  (src/lib/satellite.js) — the lib's own behavior is covered by the
 *  vendored lib's suite; here we pin the SURFACE contract: collapsed-by-
 *  default presence, the manual actions calling through, outcome lines
 *  rendered per action kind, errors surfaced verbatim (no silent
 *  failures), and the ALARM tint (summary + data-kind) on a first
 *  bad-signature verdict.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/lib/satellite.js', () => ({
  SATELLITE_MINT_URL: '/mg/satellite-capability',
  getSatelliteClient: vi.fn(),
  satelliteSnapshot: vi.fn(),
  recognizeNow: vi.fn(),
  mintNow: vi.fn(),
  enqueueTestRecord: vi.fn(),
  flushNow: vi.fn(),
  refreshDrainState: vi.fn(),
}))

import {
  enqueueTestRecord,
  flushNow,
  mintNow,
  recognizeNow,
  refreshDrainState,
  satelliteSnapshot,
} from '../src/lib/satellite.js'
import { SatellitePanel } from '../src/components/SatellitePanel.js'

const EMPTY_SNAP = {
  pin: null,
  pendingOutbox: 0,
  capabilityExpiresAt: null,
  persistedPort: null,
}

const RECOGNIZED = {
  ok: true as const,
  kind: 'recognize' as const,
  description: { kind: 'recognized', surface: 'recognized', alarm: false, notice: false, degraded: false, label: 'RECOGNIZED' },
  port: 7401,
  degraded: false,
  changedKey: false,
  alarm: false,
}

beforeEach(() => {
  vi.mocked(satelliteSnapshot).mockReset().mockResolvedValue(EMPTY_SNAP)
  vi.mocked(recognizeNow).mockReset()
  vi.mocked(mintNow).mockReset()
  vi.mocked(enqueueTestRecord).mockReset()
  vi.mocked(flushNow).mockReset()
  vi.mocked(refreshDrainState).mockReset()
})

function renderPanel() {
  return render(<SatellitePanel />)
}

describe('SatellitePanel', () => {
  it('renders collapsed by default (presence without focus theft)', async () => {
    renderPanel()
    const panel = screen.getByTestId('satellite-panel')
    expect(panel.tagName).toBe('DETAILS')
    expect(panel.getAttribute('open')).toBeNull() // closed — a hideaway
    expect(screen.getByTestId('satellite-summary').textContent).toBe('Satellite')
    await waitFor(() => expect(satelliteSnapshot).toHaveBeenCalled())
  })

  it('Recognize now calls through and renders the taxonomy row', async () => {
    vi.mocked(recognizeNow).mockResolvedValue(RECOGNIZED)
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-recognize'))
    const line = await screen.findByTestId('satellite-recognize-line')
    expect(recognizeNow).toHaveBeenCalledTimes(1)
    expect(line.textContent).toBe('RECOGNIZED — 127.0.0.1:7401')
  })

  it('Mint capability renders participant + expiry', async () => {
    vi.mocked(mintNow).mockResolvedValue({
      ok: true,
      kind: 'mint',
      participant: 'readly',
      expiresAt: '2027-01-06T00:00:00Z',
      rotated: false,
    })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-mint'))
    const line = await screen.findByTestId('satellite-mint-line')
    expect(line.textContent).toContain('participant readly')
    expect(line.textContent).toContain('expires 2027-01-06T00:00:00Z')
  })

  it('Enqueue test record renders the queued count', async () => {
    vi.mocked(enqueueTestRecord).mockResolvedValue({ ok: true, kind: 'enqueue', queued: 1 })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-enqueue'))
    const line = await screen.findByTestId('satellite-enqueue-line')
    expect(line.textContent).toBe('1 test record queued locally — delivery rides flush')
  })

  it('Flush now renders accepted/remaining counts', async () => {
    vi.mocked(flushNow).mockResolvedValue({ ok: true, kind: 'flush', accepted: 1, remaining: 0 })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-flush'))
    const line = await screen.findByTestId('satellite-flush-line')
    expect(flushNow).toHaveBeenCalledTimes(1)
    expect(line.textContent).toBe('flush — accepted: 1, remaining: 0')
  })

  it('Refresh drain-state renders pending count and degraded-stale flag', async () => {
    vi.mocked(refreshDrainState).mockResolvedValue({
      ok: true,
      kind: 'drain-state',
      state: { lastSuccessfulDrainAt: null, pendingCount: 3, errorState: null, degradedStale: true },
    })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-drain'))
    const line = await screen.findByTestId('satellite-drain-line')
    expect(line.textContent).toContain('pending 3')
    expect(line.textContent).toContain('DEGRADED-STALE')
  })

  it('surfaces an action error verbatim (no silent failures)', async () => {
    vi.mocked(recognizeNow).mockResolvedValue({
      ok: false,
      kind: 'error',
      message: 'not pinned yet — Mint capability first',
    })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-recognize'))
    const err = await screen.findByTestId('satellite-error-line')
    expect(err.textContent).toBe('not pinned yet — Mint capability first')
    expect(err.getAttribute('role')).toBe('alert')
  })

  it('a first bad-signature verdict tints the summary as an ALARM', async () => {
    vi.mocked(recognizeNow).mockResolvedValue({
      ok: true,
      kind: 'recognize',
      description: { kind: 'bad-signature', surface: 'alarm', alarm: true, notice: false, degraded: false, label: 'ALARM: signature verification failed' },
      port: 7401,
      degraded: false,
      changedKey: false,
      alarm: true,
    })
    renderPanel()
    fireEvent.click(screen.getByTestId('satellite-recognize'))
    const line = await screen.findByTestId('satellite-recognize-line')
    expect(line.textContent).toContain('ALARM: signature verification failed')
    expect(screen.getByTestId('satellite-panel').getAttribute('data-kind')).toBe('alarm')
    expect(screen.getByTestId('satellite-summary').textContent).toContain('ALARM')
  })
})
