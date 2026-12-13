import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App.js'
import { ErrorBoundary } from './components/ErrorBoundary.js'
import { initOffline, notifyAuthExpired, setPullListener } from './lib/offline.js'
import { setSessionExpiredHandler } from './lib/session.js'
import { registerServiceWorker } from './lib/sw-register.js'
import './styles.css'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
})

// Dead platform session (explicit 401, or a probe-confirmed network-level
// death) → the API layer raises this; the offline orchestrator pauses sync
// and the banner hosts the login panel — no redirect away from offline
// reading.
setSessionExpiredHandler(() => notifyAuthExpired())

// A background pull only fires this when it actually changed data; re-derive
// react-query caches from the replica then.
setPullListener(() => {
  void queryClient.invalidateQueries()
})

// Hydrate the offline replica before first paint needs it — read hooks await
// the same memoized promise.
void initOffline()

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  </StrictMode>,
)

// Path-scoped worker under the app prefix; also unregisters the legacy
// root-scoped worker on first load (same-origin cutover).
window.addEventListener('load', () => {
  void registerServiceWorker()
})
