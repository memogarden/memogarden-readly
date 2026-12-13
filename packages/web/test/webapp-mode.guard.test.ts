/** Webapp-mode source guard: no file under src may reference the retired
 *  readly-server API surface, the old health probe, or the Cloudflare Access
 *  login — the app talks to the platform directly now (/mg + /auth/session).
 *  This is the tripwire that keeps the cutover from regressing one stray
 *  import or comment at a time. */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// import.meta.dirname is the real filesystem dir even under vitest's jsdom
// environment (import.meta.url there is an http URL)
const SRC_DIR = `${import.meta.dirname}/../src`

const BANNED = [
  '/api/sync',
  '/api/read',
  '/api/unread',
  '/api/feeds',
  '/api/entries',
  '/health',
  'cdn-cgi',
  'ACCESS_LOGIN',
]

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = `${dir}/${name}`
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

describe('webapp-mode source guard', () => {
  it('no src file references the retired readly-server / Access surfaces', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      const content = readFileSync(file, 'utf8')
      for (const banned of BANNED) {
        if (content.includes(banned)) offenders.push(`${file}: ${banned}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
