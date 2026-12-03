/** The crash guard: a render-time exception must show the fallback (with a
 *  reload), never a blank page. */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '../src/components/ErrorBoundary.js'

function Bomb({ blow }: { blow: boolean }): never {
  if (blow) throw new Error('render boom')
  return null as never
}

describe('ErrorBoundary', () => {
  it('renders children until something throws', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender } = render(
      <ErrorBoundary>
        <Bomb blow={false} />
      </ErrorBoundary>,
    )
    rerender(
      <ErrorBoundary>
        <Bomb blow={true} />
      </ErrorBoundary>,
    )
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('render boom')).toBeTruthy()
    const reload = screen.getByText('Reload')
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { value: { ...original, reload: assign }, writable: true })
    fireEvent.click(reload)
    expect(assign).toHaveBeenCalled()
    spy.mockRestore()
  })
})
