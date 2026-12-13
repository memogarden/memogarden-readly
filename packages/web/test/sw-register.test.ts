import { afterEach, describe, expect, it, vi } from 'vitest'
import { SW_SCOPE, SW_URL } from '../src/lib/base.js'
import { isBroaderScope, registerServiceWorker, unregisterBroaderWorkers } from '../src/lib/sw-register.js'

// Registrations always share the page's origin — the comparison keys on it.
const ORIGIN = window.location.origin
const OURS = `${ORIGIN}${SW_SCOPE}`

type FakeRegistration = ServiceWorkerRegistration & { unregister: ReturnType<typeof vi.fn> }

function registration(scope: string, outcome: boolean | Error = true): FakeRegistration {
  const unregister = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  return { scope, unregister } as unknown as FakeRegistration
}

function installServiceWorkerContainer(regs: ServiceWorkerRegistration[]) {
  const register = vi.fn(async () => ({}) as unknown as ServiceWorkerRegistration)
  const getRegistrations = vi.fn(async () => regs)
  Object.defineProperty(window.navigator, 'serviceWorker', {
    value: { register, getRegistrations },
    configurable: true,
  })
  return { register, getRegistrations }
}

afterEach(() => {
  // jsdom has no serviceWorker container — drop the per-test fake
  delete (window.navigator as { serviceWorker?: unknown }).serviceWorker
})

describe('isBroaderScope', () => {
  it('flags a registration that covers our prefix without being exactly it', () => {
    expect(isBroaderScope(`${ORIGIN}/`, OURS)).toBe(true)
    expect(isBroaderScope(`${ORIGIN}/apps/`, OURS)).toBe(true)
  })

  it('never flags our own scope, a narrower one, a sibling app, or another origin', () => {
    expect(isBroaderScope(OURS, OURS)).toBe(false)
    expect(isBroaderScope(`${ORIGIN}/apps/readly/deep/`, OURS)).toBe(false)
    expect(isBroaderScope(`${ORIGIN}/apps/other-app/`, OURS)).toBe(false)
    expect(isBroaderScope('https://readly.example.com/', OURS)).toBe(false)
    expect(isBroaderScope('not a url', OURS)).toBe(false)
  })
})

describe('unregisterBroaderWorkers', () => {
  it('unregisters only the broader registrations and counts the ones that went', async () => {
    const legacy = registration(`${ORIGIN}/`)
    const sibling = registration(`${ORIGIN}/apps/other-app/`)
    const ours = registration(OURS)
    const stuck = registration(`${ORIGIN}/apps/`, new Error('nope'))

    expect(await unregisterBroaderWorkers([legacy, sibling, ours, stuck], OURS)).toBe(1)
    expect(legacy.unregister).toHaveBeenCalledTimes(1)
    expect(stuck.unregister).toHaveBeenCalledTimes(1) // attempted — retried next boot
    expect(sibling.unregister).not.toHaveBeenCalled()
    expect(ours.unregister).not.toHaveBeenCalled()
  })
})

describe('registerServiceWorker', () => {
  it('unregisters the legacy root worker BEFORE registering the path-scoped one', async () => {
    const legacy = registration(`${ORIGIN}/`)
    const { register, getRegistrations } = installServiceWorkerContainer([legacy])

    await registerServiceWorker()

    expect(getRegistrations).toHaveBeenCalledTimes(1)
    expect(legacy.unregister).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]).toBe(SW_URL)
    expect(register.mock.calls[0]?.[1]).toEqual({ scope: SW_SCOPE })
  })

  it('still registers ours when the legacy worker refuses to unregister', async () => {
    const legacy = registration(`${ORIGIN}/`, new Error('unregister failed'))
    const { register } = installServiceWorkerContainer([legacy])

    await registerServiceWorker()

    expect(register).toHaveBeenCalledTimes(1)
  })

  it('swallows a failed registration — the app stays usable online', async () => {
    installServiceWorkerContainer([])
    Object.defineProperty(window.navigator, 'serviceWorker', {
      value: {
        getRegistrations: async () => [],
        register: async () => {
          throw new Error('blocked')
        },
      },
      configurable: true,
    })

    await expect(registerServiceWorker()).resolves.toBeUndefined()
  })

  it('is a no-op without a service-worker container', async () => {
    await expect(registerServiceWorker()).resolves.toBeUndefined()
  })
})
