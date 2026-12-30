// Satellite vendor guard: the vendored satellite-client bundle must stay
// byte-identical to the copy pinned in PROVENANCE.md (impl-spec §5.b item 1
// — "a guard test asserts the vendor dir + PROVENANCE exist and the lib
// HEAD hash matches the value pinned at integration time"). Any everyday
// edit, partial copy, or untracked rebuild drifts the manifest and fails
// here instead of shipping silently.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// import.meta.dirname is the real filesystem dir even under vitest's jsdom
// environment (import.meta.url there is an http URL). resolve() kills the
// `..` segment so relative-path slicing below stays length-exact (join()
// normalizes inside walk(), and an unnormalized base would truncate).
const VENDOR_DIR = resolve(import.meta.dirname, '../src/vendor/satellite-client')
const PROVENANCE = `${VENDOR_DIR}/PROVENANCE.md`

// The lib lane branch `feat/satellite-client-phase3` frozen HEAD at
// integration time (237/237 tests green). Update ONLY by re-vendoring
// (see PROVENANCE.md's copy command) — never by editing vendored files.
const PINNED_LIB_HEAD = '9ea1f00b1578231512f219f1fd6c2ac54ab3cadb'

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

describe('satellite vendor guard', () => {
  it('vendor dir + PROVENANCE.md exist with the pinned lib HEAD', () => {
    expect(statSync(VENDOR_DIR).isDirectory()).toBe(true)
    const prov = readFileSync(PROVENANCE, 'utf8')
    expect(prov).toContain(PINNED_LIB_HEAD)
    // the bundle's load-bearing entry points are present
    for (const f of ['index.js', 'facade.js', 'client/discovery.js', 'protocol/vectors.js', 'store/storage.js']) {
      expect(statSync(join(VENDOR_DIR, f)).isFile(), f).toBe(true)
    }
  })

  it('every vendored file matches the PROVENANCE sha256 manifest', () => {
    const prov = readFileSync(PROVENANCE, 'utf8')
    const manifest = new Map<string, string>()
    for (const line of prov.split('\n')) {
      const m = line.match(/^([0-9a-f]{64})  (\S+)$/)
      if (m) manifest.set(m[2].replace(/^\.\//, ''), m[1])
    }
    expect(manifest.size).toBeGreaterThan(0) // the manifest block parsed

    const onDisk = walk(VENDOR_DIR)
      .map((p) => p.slice(VENDOR_DIR.length + 1))
      .filter((p) => p !== 'PROVENANCE.md') // the manifest cannot self-hash

    expect(new Set(onDisk)).toEqual(new Set(manifest.keys()))
    for (const rel of onDisk) {
      const digest = createHash('sha256').update(readFileSync(join(VENDOR_DIR, rel))).digest('hex')
      expect(digest, rel).toBe(manifest.get(rel))
    }
  })
})
