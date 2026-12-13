/** Vite build plugin: emit `precache-manifest.json` (every static asset the
 *  service worker should precache) and stamp `sw.js` with a hash of that
 *  manifest. Any content change produces different hashed chunk names, a
 *  different manifest, and therefore a different sw.js — so the browser sees
 *  a "new" worker on EVERY deploy, reinstalls, and re-precaches the fresh
 *  chunks. Pure helpers are exported for tests.
 */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { Plugin } from 'vite'

/** dist-relative file paths → precache URLs, anchored under `base` (the
 *  Vite-configured app base, e.g. `/apps/readly/`). Deterministic and sorted
 *  so the manifest hash only moves when the bundle actually changes. Never
 *  lists the worker itself or the manifest (both must always come from the
 *  network). */
export function collectPrecacheUrls(files: string[], base = '/'): string[] {
  const urls = new Set<string>()
  for (const f of files) {
    const rel = f.split(path.sep).join('/')
    if (rel === 'index.html') {
      urls.add(base)
      continue
    }
    if (rel === 'sw.js' || rel === 'precache-manifest.json') continue
    if (rel.startsWith('assets/') && (rel.endsWith('.js') || rel.endsWith('.css'))) {
      urls.add(`${base}${rel}`)
      continue
    }
    if (rel === 'manifest.webmanifest' || rel.startsWith('icons/')) urls.add(`${base}${rel}`)
  }
  return [...urls].sort()
}

/** SHA-256 of the manifest bytes, truncated to 12 hex chars. */
export function manifestHash(manifestJson: string): string {
  return createHash('sha256').update(manifestJson, 'utf8').digest('hex').slice(0, 12)
}

async function walkFiles(dir: string, base = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await walkFiles(path.join(dir, entry.name), rel)))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

export function readlyPrecache(): Plugin {
  // Resolved from the actual Vite config — never a CWD-relative 'dist' or a
  // guessed base.
  let resolvedOutDir = 'dist'
  let resolvedBase = '/'
  return {
    name: 'readly-precache',
    apply: 'build',
    configResolved(resolved) {
      resolvedOutDir = path.resolve(resolved.root, resolved.build.outDir)
      resolvedBase = resolved.base
    },
    async closeBundle() {
      let files: string[]
      try {
        files = await walkFiles(resolvedOutDir)
      } catch {
        return // no dist output (watch teardown) — nothing to stamp
      }
      const manifest = `${JSON.stringify({ urls: collectPrecacheUrls(files, resolvedBase) }, null, 2)}\n`
      await fs.writeFile(path.join(resolvedOutDir, 'precache-manifest.json'), manifest, 'utf8')
      const swPath = path.join(resolvedOutDir, 'sw.js')
      const sw = await fs.readFile(swPath, 'utf8').catch(() => null)
      if (sw === null) return // no worker in this build — nothing to stamp
      const base = sw.replace(/\n*\/\/ build: [0-9a-f]{12}\n*$/, '')
      await fs.writeFile(swPath, `${base}\n// build: ${manifestHash(manifest)}\n`, 'utf8')
    },
  }
}
