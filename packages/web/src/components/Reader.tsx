import DOMPurify from 'dompurify'
import type { EntryDetail } from '../lib/api.js'

interface ReaderProps {
  entry: EntryDetail | null
  isLoading: boolean
  /** Entry nav within the current view's loaded rows (see App). */
  hasPrev: boolean
  hasNext: boolean
  onNavigate(delta: -1 | 1): void
  onClose(): void
  onToggleUnread(uuid: string): void
}

/** Reader pane. Feed HTML is untrusted third-party content: sanitized through
 *  DOMPurify before it ever touches the DOM (and styled, not framed). */
export function Reader({ entry, isLoading, hasPrev, hasNext, onNavigate, onClose, onToggleUnread }: ReaderProps) {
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

  return (
    <section className="reader">
      <header className="reader-header">
        <button className="icon-btn back" aria-label="Close article" onClick={onClose}>
          ←
        </button>
        <button
          className="text-btn"
          disabled={!hasPrev}
          title="Newer article"
          onClick={() => onNavigate(-1)}
        >
          ← Previous
        </button>
        <button
          className="text-btn"
          disabled={!hasNext}
          title="Older article"
          onClick={() => onNavigate(1)}
        >
          Next →
        </button>
        <button className="text-btn" onClick={() => onToggleUnread(entry.uuid)}>
          Mark unread
        </button>
        {entry.link && (
          <a className="text-btn" href={entry.link} target="_blank" rel="noopener noreferrer">
            Open original ↗
          </a>
        )}
      </header>
      <article className="reader-body">
        <h1 className="reader-title">{entry.title}</h1>
        <p className="reader-meta">
          {entry.feedTitle ?? entry.feed}
          {entry.author ? ` · ${entry.author}` : ''}
          {entry.published ? ` · ${new Date(entry.published).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
        </p>
        {body}
      </article>
    </section>
  )
}
