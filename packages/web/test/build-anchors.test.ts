/** Build-anchor drift guards — the source twins of the build greps. The
 *  public anchors (index.html head links, the web manifest) are hand-anchored
 *  to APP_BASE because public/ assets are NOT rewritten by Vite, so a stray
 *  edit back to root-absolute URLs must fail here, at test speed, before a
 *  deploy ever sees it. Mirrors the sw.js BASE-drift guard in sw.test.ts. */
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { APP_BASE } from '../src/lib/base.js'

// import.meta.dirname is the real filesystem dir even under vitest's jsdom
// environment (import.meta.url there is an http URL)
const WEB_DIR = path.join(import.meta.dirname, '..')
const INDEX = readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8')
const MANIFEST = JSON.parse(readFileSync(path.join(WEB_DIR, 'public', 'manifest.webmanifest'), 'utf8')) as {
  start_url?: string
  scope?: string
  id?: string
  icons?: Array<{ src?: string }>
}

describe('index.html — public anchors stay under APP_BASE', () => {
  it('anchors the manifest and apple-touch-icon links exactly', () => {
    const manifestHref = INDEX.match(/<link rel="manifest" href="([^"]+)"/)?.[1]
    expect(manifestHref).toBe(`${APP_BASE}manifest.webmanifest`)
    const touchHref = INDEX.match(/<link rel="apple-touch-icon" href="([^"]+)"/)?.[1]
    expect(touchHref).toBe(`${APP_BASE}icons/apple-touch-icon.png`)
  })

  it('has no root-absolute URL outside the app prefix (data: URIs exempt)', () => {
    // values only — the regex captures root-absolute href/src attributes
    const rootAbsolute = [...INDEX.matchAll(/\b(?:href|src)="(\/[^"]*)"/g)].map((m) => m[1] ?? '')
    // the ONE exemption is Vite's module entry (/src/main.tsx), which the
    // build rewrites under APP_BASE; the built dist is grep-guarded
    // separately (see the note in index.html). Asserting its presence pins
    // the exemption: if Vite's entry convention moves, update it consciously.
    expect(rootAbsolute).toContain('/src/main.tsx')
    const strangers = rootAbsolute.filter((u) => !u.startsWith(APP_BASE) && u !== '/src/main.tsx')
    expect(strangers).toEqual([])
  })
})

describe('manifest.webmanifest — PWA identity stays under APP_BASE', () => {
  it('anchors start_url, scope, and id exactly to the app prefix', () => {
    expect(MANIFEST.start_url).toBe(APP_BASE)
    expect(MANIFEST.scope).toBe(APP_BASE)
    expect(MANIFEST.id).toBe(APP_BASE)
  })

  it('anchors every icon under the app-prefix icons directory', () => {
    expect(MANIFEST.icons?.length).toBeGreaterThan(0)
    for (const icon of MANIFEST.icons ?? []) {
      expect(icon.src?.startsWith(`${APP_BASE}icons/`)).toBe(true)
    }
  })
})

describe('src/lib/base.ts — the anchor everything above derives from', () => {
  it('APP_BASE is the platform app prefix', () => {
    expect(APP_BASE).toBe('/apps/readly/')
  })
})
