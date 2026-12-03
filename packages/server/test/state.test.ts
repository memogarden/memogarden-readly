import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ReadStateStore } from '../src/state.js'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'readly-state-'))
}

describe('ReadStateStore', () => {
  it('marks keys read and persists across reopen', () => {
    const dir = tmpDir()
    const store = ReadStateStore.open(dir)
    expect(store.isRead('feed\nitem1')).toBe(false)

    const changed = store.mark(['feed\nitem1', 'feed\nitem2'], true)
    expect(changed).toBe(2)
    expect(store.isRead('feed\nitem1')).toBe(true)
    expect(store.isRead('feed\nitem2')).toBe(true)
    expect(store.size).toBe(2)

    const reopened = ReadStateStore.open(dir)
    expect(reopened.isRead('feed\nitem1')).toBe(true)
    expect(reopened.size).toBe(2)
  })

  it('records toggle timestamps and counts only real changes', () => {
    const store = ReadStateStore.open(tmpDir())
    store.mark(['a'], true)
    const first = store.get('a')
    expect(first?.read).toBe(true)
    expect(first?.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // idempotent re-mark changes nothing
    expect(store.mark(['a'], true)).toBe(0)
    expect(store.get('a')?.at).toBe(first?.at)

    // toggling to unread counts and flips
    expect(store.mark(['a'], false)).toBe(1)
    expect(store.isRead('a')).toBe(false)
    expect(store.get('a')?.read).toBe(false)
  })

  it('leaves a valid single state file with no tmp leftovers', () => {
    const dir = tmpDir()
    const store = ReadStateStore.open(dir)
    store.mark(['x', 'y'], true)
    store.mark(['x'], false)

    const files = fs.readdirSync(dir).sort()
    expect(files).toEqual(['state.json'])
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
    expect(parsed.version).toBe(1)
    expect(parsed.entries.x.read).toBe(false)
    expect(parsed.entries.y.read).toBe(true)
  })

  it('starts fresh on a corrupt state file', () => {
    const dir = tmpDir()
    fs.writeFileSync(path.join(dir, 'state.json'), '{not json')
    const store = ReadStateStore.open(dir)
    expect(store.size).toBe(0)
    expect(store.isRead('anything')).toBe(false)
  })

  it('changesSince returns current toggles at/after an instant, oldest first (cross-device sync)', () => {
    const store = ReadStateStore.open(tmpDir())
    store.mark(['a'], true)
    const aAt = store.get('a')!.at
    store.mark(['b'], true)
    const bAt = store.get('b')!.at
    store.mark(['a'], false) // latest state of 'a' (one record per key)
    const aAgainAt = store.get('a')!.at
    expect(Date.parse(aAgainAt)).toBeGreaterThanOrEqual(Date.parse(bAt))

    // from before the first toggle: every key with its current state,
    // oldest change first (one row per key — not a change log)
    const all = store.changesSince(Date.parse(aAt) - 1)
    expect(all.map((c) => c.key)).toEqual(['a', 'b'])
    expect(all.map((c) => c.read)).toEqual([false, true])

    // inclusive boundary: a change AT the instant is never skipped (same-ms)
    expect(store.changesSince(Date.parse(aAt)).map((c) => c.key)).toEqual(['a', 'b'])
    // 'b' toggled exactly at bAt; 'a' at aAgainAt >= bAt — both ride along
    expect(store.changesSince(Date.parse(bAt)).map((c) => c.key).sort()).toEqual(['a', 'b'])

    // strictly after the newest change: nothing
    const newest = Math.max(Date.parse(aAt), Date.parse(bAt), Date.parse(aAgainAt))
    expect(store.changesSince(newest + 1)).toEqual([])
  })
})
