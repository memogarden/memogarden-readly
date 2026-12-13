/** Layer 1 statics: the precache plugin's pure helpers, and the built (or
 *  source) service worker carrying the offline-first guard machinery. The
 *  REAL build artifacts (dist/precache-manifest.json + stamped sw.js) are
 *  additionally checked by the build greps in the webapp-mode pilot. */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectPrecacheUrls, manifestHash } from '../precache-plugin.js'
import { APP_BASE } from '../src/lib/base.js'

const SW_SOURCE = readFileSync(path.join(import.meta.dirname, '..', 'public', 'sw.js'), 'utf8')

const FIXTURE_FILES = [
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

/** Non-comment source lines — where real code (and code-drift) lives. Used
 *  for assertions about call sites that comments would otherwise inflate. */
function codeLines(source: string): string[] {
  return source.split('\n').filter((l) => {
    const t = l.trim()
    return t !== '' && !t.startsWith('*') && !t.startsWith('/*') && !t.startsWith('//')
  })
}

describe('collectPrecacheUrls', () => {
  it('maps the built bundle to precache URLs deterministically (default root base)', () => {
    expect(collectPrecacheUrls(FIXTURE_FILES)).toEqual([
      '/',
      '/assets/index-abc123.js',
      '/assets/index-def456.css',
      '/icons/icon-192.png',
      '/icons/maskable-512.png',
      '/manifest.webmanifest',
    ])
  })

  it('anchors every URL under the configured base (platform app prefix)', () => {
    expect(collectPrecacheUrls(FIXTURE_FILES, '/apps/readly/')).toEqual([
      '/apps/readly/',
      '/apps/readly/assets/index-abc123.js',
      '/apps/readly/assets/index-def456.css',
      '/apps/readly/icons/icon-192.png',
      '/apps/readly/icons/maskable-512.png',
      '/apps/readly/manifest.webmanifest',
    ])
  })

  it('never lists the worker or the manifest itself', () => {
    const urls = collectPrecacheUrls(['sw.js', 'precache-manifest.json', 'index.html'])
    expect(urls).toEqual(['/'])
    expect(collectPrecacheUrls(['sw.js', 'precache-manifest.json', 'index.html'], '/apps/readly/')).toEqual([
      '/apps/readly/',
    ])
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

describe('public/sw.js — offline-first machinery on the platform origin', () => {
  it('anchors BASE to APP_BASE — no drift between the worker and the app', () => {
    const declared = SW_SOURCE.match(/const BASE = '([^']+)'/)
    expect(declared).not.toBeNull()
    expect(declared?.[1]).toBe(APP_BASE)
    expect(SW_SOURCE).toContain('const VERSION = \'v4\'')
    expect(SW_SOURCE).toContain('const SHELL_URL = BASE')
    expect(SW_SOURCE).toContain('readly-shell-${VERSION}')
    expect(SW_SOURCE).toContain('readly-runtime-${VERSION}')
  })

  it('pass-through is exactly the precache manifest under BASE; nothing else', () => {
    expect(SW_SOURCE).toContain('const PASS_EXACT = new Set([`${BASE}precache-manifest.json`])')
    expect(SW_SOURCE).toContain('const PASS_PREFIX = []')
    expect(SW_SOURCE).toContain('PASS_EXACT.has(url.pathname)')
  })

  it('anchors the fallback shell and cacheFirst prefixes under BASE', () => {
    expect(SW_SOURCE).toContain('`${BASE}manifest.webmanifest`')
    for (const icon of ['icon-192.png', 'icon-512.png', 'maskable-192.png', 'maskable-512.png']) {
      expect(SW_SOURCE).toContain(`\`\${BASE}icons/${icon}\``)
    }
    expect(SW_SOURCE).toContain('`${BASE}assets/`')
    expect(SW_SOURCE).toContain('`${BASE}icons/`')
  })

  it('bumps the version and precaches from the build manifest', () => {
    expect(SW_SOURCE).toContain('`${BASE}precache-manifest.json`')
    expect(SW_SOURCE).toContain('Promise.allSettled')
    expect(SW_SOURCE).toContain('cache: \'no-store\'')
  })

  it('races navigations against the cached shell (300ms) and a non-OK answer never wins', () => {
    expect(SW_SOURCE).toContain('const NAV_RACE_MS = 300')
    expect(SW_SOURCE).toContain('navigationRace')
    // navigationRace: a non-OK network answer loses the race to the cache
    expect(SW_SOURCE).toContain('if (!res.ok) return null')
    expect(SW_SOURCE).toContain("winner === 'timeout' || winner === null")
    // networkFirstNavigation: only a 200 wins; errors fall through to the shell
    expect(SW_SOURCE).toContain('if (fresh && fresh.ok)')
  })

  it('keeps the 503 text fallback when there is no cached shell and the network fails', () => {
    expect(SW_SOURCE).toContain('readly is offline and has no cached shell')
    expect(SW_SOURCE).toContain('status: 503')
  })

  it('retires every Cloudflare Access artifact', () => {
    // absent everywhere — code AND comments (the build greps dist/sw.js)
    for (const absent of ['ACCESS_LOGIN', 'loginRedirect', 'isAuthRedirect', 'cdn-cgi', 'ngjunsiang']) {
      expect(SW_SOURCE).not.toContain(absent)
    }
    // the retired backend's routes are gone by name everywhere
    expect(SW_SOURCE).not.toContain('/health')
    expect(SW_SOURCE).not.toContain("'/api/'")
    expect(SW_SOURCE).not.toContain('/precache-manifest.json\'') // root-anchored, pre-v4 path shape
  })

  it('funnels every cache write through the guarded GET-only choke point', () => {
    // exactly one real .put( call site — inside cachePut
    const putCallLines = codeLines(SW_SOURCE).filter((l) => /\b(?:cache|runtime)\w*\.put\(/.test(l))
    expect(putCallLines).toHaveLength(1)
    expect(putCallLines[0]).toContain('cache.put(request, res)')
    // the choke point gates on GET and the cache guard
    expect(SW_SOURCE).toContain("request.method !== 'GET' || !isCacheable(res)")
    expect(SW_SOURCE).toContain('res.ok && res.type === \'basic\' && !res.redirected')
    // the fetch handler itself only ever handles GET/HEAD
    expect(SW_SOURCE).toContain("req.method !== 'GET' && req.method !== 'HEAD'")
  })

  it('manages only its own readly-* caches by explicit name', () => {
    expect(SW_SOURCE).toContain(
      ".filter((k) => k.startsWith('readly-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)",
    )
    // every caches.match names its cache — no unscoped lookups on a
    // one-origin CacheStorage shared with sibling apps
    const matchLines = codeLines(SW_SOURCE).filter((l) => l.includes('caches.match('))
    expect(matchLines.length).toBeGreaterThan(0)
    for (const l of matchLines) expect(l).toContain('cacheName')
  })
})
