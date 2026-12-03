/** Layer 1 statics: the precache plugin's pure helpers, and the built (or
 *  source) service worker carrying the offline-first guard machinery. The
 *  REAL build artifacts (dist/precache-manifest.json + stamped sw.js) are
 *  asserted by the Playwright E2E (scripts/e2e-offline.mjs). */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectPrecacheUrls, manifestHash } from '../precache-plugin.js'

const SW_SOURCE = readFileSync(path.join(import.meta.dirname, '..', 'public', 'sw.js'), 'utf8')

describe('collectPrecacheUrls', () => {
  it('maps the built bundle to precache URLs deterministically', () => {
    const files = [
      'index.html',
      path.join('assets', 'index-abc123.js'),
      path.join('assets', 'index-def456.css'),
      'sw.js',
      'precache-manifest.json',
      'manifest.webmanifest',
      path.join('icons', 'icon-192.png'),
      path.join('icons', 'maskable-512.png'),
      'some-stray.txt',
    ]
    expect(collectPrecacheUrls(files)).toEqual([
      '/',
      '/assets/index-abc123.js',
      '/assets/index-def456.css',
      '/icons/icon-192.png',
      '/icons/maskable-512.png',
      '/manifest.webmanifest',
    ])
  })

  it('never lists the worker or the manifest itself', () => {
    const urls = collectPrecacheUrls(['sw.js', 'precache-manifest.json', 'index.html'])
    expect(urls).toEqual(['/'])
  })
})

describe('manifestHash', () => {
  it('is a stable 12-hex digest that moves with content', () => {
    const a = manifestHash(JSON.stringify({ urls: ['/'] }))
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    expect(a).toBe(manifestHash(JSON.stringify({ urls: ['/'] })))
    expect(a).not.toBe(manifestHash(JSON.stringify({ urls: ['/other'] })))
  })
})

describe('public/sw.js — offline-first machinery', () => {
  it('bumps the version and precaches from the build manifest', () => {
    expect(SW_SOURCE).toContain("const VERSION = 'v3'")
    expect(SW_SOURCE).toContain('/precache-manifest.json')
    expect(SW_SOURCE).toContain('Promise.allSettled')
    expect(SW_SOURCE).toContain('cache: \'no-store\'')
  })

  it('races navigations against the cached shell (300ms)', () => {
    expect(SW_SOURCE).toContain('const NAV_RACE_MS = 300')
    expect(SW_SOURCE).toContain('navigationRace')
  })

  it('falls back to the cached shell on a non-OK navigation (deploy 502/503)', () => {
    // navigationRace: a non-OK network answer loses the race to the cache
    expect(SW_SOURCE).toContain('return { res }')
    expect(SW_SOURCE).toContain('deploy 502/503')
    expect(SW_SOURCE).toContain('lose the race so the cached app paints')
    // networkFirstNavigation: only a 200 wins; errors fall through to the shell
    expect(SW_SOURCE).toContain('fresh && fresh.ok && !isLoginPageOrRedirect(fresh)')
  })

  it('carries the access-poisoning guard on every cache write', () => {
    expect(SW_SOURCE).toContain('function isLoginPageOrRedirect')
    for (const marker of ['opaqueredirect', 'res.status === 0', 'res.redirected', 'startsWith(\'/cdn-cgi/\')']) {
      expect(SW_SOURCE).toContain(marker)
    }
    // guard is consulted around every real cache.put/runtime.put call
    // (comment mentions of cache.put() don't count as call sites)
    const putCallLines = SW_SOURCE.split('\n').filter(
      (l) => {
        const t = l.trim()
        return /\b(?:cache|runtime)\w*\.put\(/.test(l) && !t.startsWith('*') && !t.startsWith('/*') && !t.startsWith('//')
      },
    )
    expect(putCallLines.length).toBe(5) // precache, nav race, nav network-first, cacheFirst ×2
    const guardSites = SW_SOURCE.split('isLoginPageOrRedirect(').length - 1
    expect(guardSites).toBeGreaterThanOrEqual(putCallLines.length)
    // a dead-session navigation answers with the baked login redirect
    expect(SW_SOURCE).toContain('loginRedirect(req)')
  })

  it('never cache.put()s a HEAD fetch (background refresh would throw → 504)', () => {
    // both cacheFirst write sites are gated on GET
    expect(SW_SOURCE.match(/req\.method === 'GET' && res/g)?.length).toBe(2)
    expect(SW_SOURCE).toContain("req.method === 'GET'")
  })

  it('keeps /api, /health and /cdn-cgi network-only', () => {
    expect(SW_SOURCE).toContain("'/health'")
    expect(SW_SOURCE).toContain("'/api/'")
    expect(SW_SOURCE).toContain("'/cdn-cgi/'")
  })
})
