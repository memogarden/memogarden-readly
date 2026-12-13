#!/usr/bin/env node
/** Assemble an installable MemoGarden app package for readly (client-platform
 *  spec §4.1): one directory per app under the platform's apps root —
 *
 *      <out>/readly/memogarden.app.yaml   the repo-root manifest, verbatim
 *      <out>/readly/dist/                 the built web bundle (packages/web/dist)
 *
 *  Install = point MEMOGARDEN_APPS_DIR (or TOML `[platform] apps_dir`) at
 *  `<out>`, or copy `<out>/readly` into an existing apps root. The platform
 *  then serves entry.webapp at /apps/readly/ (spec §11.2). The slug must equal
 *  the directory name; the platform validates the rest when it loads the app.
 *
 *  Usage:
 *    npm run package:app                        # build + package → build/apps
 *    node scripts/package-app.mjs --out <dir>   # package an existing build
 *
 *  Only touches `<out>/readly`. Run it from a checkout whose web build is the
 *  platform build — a root-anchored (pre-webapp-mode) dist is refused below.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SLUG = 'readly'
const APP_BASE = '/apps/readly/'
const DIST = path.join(ROOT, 'packages', 'web', 'dist')
const MANIFEST = path.join(ROOT, 'memogarden.app.yaml')

function fail(message) {
  console.error(`package-app: ${message}`)
  process.exit(1)
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}

const out = path.resolve(arg('--out', path.join(ROOT, 'build', 'apps')))
const target = path.join(out, SLUG)

// --- preconditions ----------------------------------------------------------

const indexPath = path.join(DIST, 'index.html')
if (!existsSync(indexPath)) fail(`no web build at ${DIST} — run: npm run build -w @readly/web`)
for (const required of ['sw.js', 'manifest.webmanifest', 'precache-manifest.json']) {
  if (!existsSync(path.join(DIST, required))) fail(`web build is missing ${required}`)
}
if (!existsSync(MANIFEST)) fail(`missing ${MANIFEST}`)

// A platform build anchors every asset under the app prefix. A root-anchored
// dist is the legacy origin-root build (still what readly.service serves from
// the primary checkout) — installing that would 404 on every asset.
const html = readFileSync(indexPath, 'utf8')
if (html.includes('src="/assets/') || html.includes('href="/manifest.webmanifest')) {
  fail(`dist/index.html is root-anchored (pre-webapp-mode build) — rebuild with base ${APP_BASE}`)
}
if (!html.includes(APP_BASE)) fail(`dist/index.html does not reference ${APP_BASE}`)

const slug = /^slug:\s*(\S+)\s*$/m.exec(readFileSync(MANIFEST, 'utf8'))?.[1]
if (slug !== SLUG) fail(`manifest slug is ${slug ?? 'missing'}, expected ${SLUG}`)

// --- assemble ---------------------------------------------------------------

// Only ever replace a directory that is already a readly package — never an
// unrelated folder that merely shares the name.
if (existsSync(target)) {
  if (!existsSync(path.join(target, 'memogarden.app.yaml'))) {
    fail(`refusing to replace ${target} — not a readly app package (no memogarden.app.yaml)`)
  }
  rmSync(target, { recursive: true, force: true })
}
mkdirSync(target, { recursive: true })
cpSync(MANIFEST, path.join(target, 'memogarden.app.yaml'))
cpSync(DIST, path.join(target, 'dist'), { recursive: true })

const files = readdirSync(path.join(target, 'dist'), { recursive: true }).filter((f) => statSync(path.join(target, 'dist', f)).isFile())
console.log(`package-app: wrote ${target}`)
console.log(`package-app:   memogarden.app.yaml (slug ${slug}, entry.webapp dist/)`)
console.log(`package-app:   dist/ — ${files.length} files, ${(files.map((f) => statSync(path.join(target, 'dist', f)).size).reduce((a, b) => a + b, 0) / 1024).toFixed(0)} KiB`)
