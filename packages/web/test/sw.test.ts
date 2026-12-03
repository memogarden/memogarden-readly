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
    expect(SW_SOURCE).toContain("const VERSION = 'v2'")
    expect(SW_SOURCE).toContain('/precache-manifest.json')
    expect(SW_SOURCE).toContain('Promise.allSettled')
    expect(SW_SOURCE).toContain('cache: \'no-store\'')
  })

  it('races navigations against the cached shell (300ms)', () => {
    expect(SW_SOURCE).toContain('const NAV_RACE_MS = 300')
    expect(SW_SOURCE).toContain('navigationRace')
  })

  it('carries the access-poisoning guard on every cache write', () => {
    expect(SW_SOURCE).toContain('function isLoginPageOrRedirect')
    for (const marker of ['opaqueredirect', 'res.status === 0', 'res.redirected', 'startsWith(\'/cdn-cgi/\')']) {
      expect(SW_SOURCE).toContain(marker)
    }
    // guard is consulted before every cache.put in the file
    const putSites = SW_SOURCE.split('cache.put(').length - 1
    const guardedSites = SW_SOURCE.split('isLoginPageOrRedirect(').length - 1
    expect(guardedSites).toBeGreaterThanOrEqual(putSites)
    // a dead-session navigation answers with the baked login redirect
    expect(SW_SOURCE).toContain('loginRedirect(req)')
  })

  it('keeps /api, /health and /cdn-cgi network-only', () => {
    expect(SW_SOURCE).toContain("'/health'")
    expect(SW_SOURCE).toContain("'/api/'")
    expect(SW_SOURCE).toContain("'/cdn-cgi/'")
  })
})
