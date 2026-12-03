import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Top-level crash guard: a render-time exception must never leave a blank
 *  page. Offers a reload — which boots straight into the offline replica, so
 *  a crash during a bad pull can't lock the reader out. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('readly crashed:', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="crash" role="alert">
        <p>readly hit an unexpected error.</p>
        <pre className="crash-detail">{this.state.error.message}</pre>
        <button className="text-btn" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    )
  }
}
