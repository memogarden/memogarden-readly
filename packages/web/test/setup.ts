// jsdom defaults are fine for the lib-level tests, plus a minimal
// IntersectionObserver stub for the reader's sticky-header sentinel
// (jsdom has no layout, so the callback simply never fires).
class IOStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
  root = null
  rootMargin = ''
  thresholds = []
}
// @ts-expect-error augmenting the jsdom global
globalThis.IntersectionObserver ??= IOStub

export {}
