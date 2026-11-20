/** Reader button-bar nav: prev/next walk the current view's loaded rows
 *  (App passes hasPrev/hasNext/onNavigate); disabled at the boundaries. */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Reader } from '../src/components/Reader.js'
import type { EntryDetail } from '../src/lib/api.js'

function detail(uuid: string): EntryDetail {
  return {
    uuid,
    feed: 'https://x/feed',
    feedTitle: 'X',
    entryId: uuid,
    title: uuid,
    link: null,
    published: null,
    author: null,
    snippet: '',
    canonicalAt: '',
    read: true,
    description: '<p>hi</p>',
    contentType: 'text/html',
  }
}

function renderReader(props: Partial<Parameters<typeof Reader>[0]> = {}) {
  const onNavigate = vi.fn()
  render(
    <Reader
      entry={detail('u1')}
      isLoading={false}
      hasPrev
      hasNext
      onNavigate={onNavigate}
      onClose={vi.fn()}
      onToggleUnread={vi.fn()}
      {...props}
    />,
  )
  return { onNavigate }
}

describe('Reader prev/next', () => {
  it('renders prev/next in the button bar and navigates on click', () => {
    const { onNavigate } = renderReader()
    fireEvent.click(screen.getByText('← Previous'))
    expect(onNavigate).toHaveBeenCalledWith(-1)
    fireEvent.click(screen.getByText('Next →'))
    expect(onNavigate).toHaveBeenCalledWith(1)
  })

  it('disables prev at the top of the list and next at the bottom', () => {
    renderReader({ hasPrev: false, hasNext: false })
    expect((screen.getByText('← Previous') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByText('Next →') as HTMLButtonElement).disabled).toBe(true)
  })

  it('still sanitizes untrusted feed HTML through DOMPurify', () => {
    renderReader({
      entry: { ...detail('u1'), description: '<p>ok</p><script>alert(1)</script>' },
    })
    expect(document.querySelector('script')).toBeNull()
    expect(screen.getByText('ok').tagName).toBe('P')
  })

  it('opens the original from the header title, not an action-bar button', () => {
    renderReader({ entry: { ...detail('u1'), link: 'https://x/post' } })
    const link = screen.getByRole('link', { name: 'u1' })
    expect(link.getAttribute('href')).toBe('https://x/post')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    // the action bar must not grow the button back
    expect(screen.queryByText('Open original')).toBeNull()
  })

  it('renders a plain heading when the entry has no link', () => {
    renderReader({ entry: { ...detail('u1'), link: null } })
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('u1').tagName).toBe('H1')
  })
})
