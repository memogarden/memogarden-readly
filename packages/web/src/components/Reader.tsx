import { useEffect, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import type { EntryDetail } from '../lib/api.js'

interface ReaderProps {
  entry: EntryDetail | null
  isLoading: boolean
  /** Entry nav via the bottom-docked action bar, within the current view's
   *  loaded rows (see App). */
  hasPrev: boolean
  hasNext: boolean
  onNavigate(delta: -1 | 1): void
  onClose(): void
  onToggleUnread(uuid: string): void
}

/** Reader pane. Feed HTML is untrusted third-party content: sanitized through
 *  DOMPurify before it ever touches the DOM (and styled, not framed).
 *
 *  Layout: scrollable article body with a sticky title header that collapses
 *  once scrolled past, and the action bar docked below the scroll area. */
export function Reader({ entry, isLoading, hasPrev, hasNext, onNavigate, onClose, onToggleUnread }: ReaderProps) {
  // A zero-height sentinel just above the sticky title block drives the
  // compact state: it leaves the scrollport exactly when the title pins, so
  // the header shrinks at the moment it sticks. Re-created per article — the
  // loading/empty states render no refs at all.
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)

  useEffect(() => {
    const root = scrollRef.current
    const sentinel = sentinelRef.current
    if (!root || !sentinel) return
    const io = new IntersectionObserver(([e]) => setCompact(!e.isIntersecting), { root })
    io.observe(sentinel)
    return () => io.disconnect()
  }, [entry?.uuid])

  if (isLoading) {
    return (
      <section className="reader">
        <p className="pane-status">Loading…</p>
      </section>
    )
  }
  if (!entry) {
    return (
      <section className="reader empty">
        <p className="pane-status">Select an article to read.</p>
      </section>
    )
  }

  const body =
    entry.contentType === 'text/plain'
      ? <pre className="reader-plain">{entry.description}</pre>
      : <div className="reader-html" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(entry.description) }} />

  // The title is the way out to the original article (new tab); entries
  // without a link render a plain heading.
  const title = entry.link ? (
    <a className="reader-titlelink" href={entry.link} target="_blank" rel="noopener noreferrer">
      {entry.title}
    </a>
  ) : (
    entry.title
  )

  return (
    <section className="reader">
      <div className="reader-scroll" ref={scrollRef}>
        <div ref={sentinelRef} aria-hidden="true" className="reader-sentinel" />
        <header className="reader-titlebar" data-compact={compact || undefined}>
          <h1 className="reader-title">{title}</h1>
          <div className="reader-meta-wrap">
            <p className="reader-meta">
              {entry.feedTitle ?? entry.feed}
              {entry.author ? ` · ${entry.author}` : ''}
              {entry.published ? ` · ${new Date(entry.published).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
            </p>
          </div>
        </header>
        <article className="reader-body">{body}</article>
      </div>
      <footer className="reader-actionbar">
        <button className="icon-btn back" aria-label="Close article" onClick={onClose}>
          ←
        </button>
        <button
          className="text-btn"
          disabled={!hasPrev}
          title="Read earlier this session"
          onClick={() => onNavigate(-1)}
        >
          ← Previous
        </button>
        <button
          className="text-btn"
          disabled={!hasNext}
          title="Forward in history, else the next unread article"
          onClick={() => onNavigate(1)}
        >
          Next →
        </button>
        <button className="text-btn" onClick={() => onToggleUnread(entry.uuid)}>
          Mark unread
        </button>
      </footer>
    </section>
  )
}
