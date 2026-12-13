import { describe, expect, it } from 'vitest'
import { MemoryBackend, openOfflineDb } from '../src/lib/offline-db.js'
import { entry, feed } from './offline-helpers.js'

describe('openOfflineDb', () => {
  it('falls back to the memory backend when indexedDB is absent (jsdom)', async () => {
    const db = await openOfflineDb()
    expect(db.kind).toBe('memory')
  })
})

describe('MemoryBackend', () => {
  it('round-trips feeds and entries', async () => {
    const db = new MemoryBackend()
    const f = feed({ total: 2, unread: 1 })
    const e1 = entry('a')
    const e2 = entry('b', { read: true })
    await db.putFeeds([f])
    await db.putEntries([e1, e2])
    expect(await db.getAllFeeds()).toEqual([f])
    expect(await db.getAllEntries()).toEqual([e1, e2])
  })

  it('writes only the rows passed (dirty-only contract)', async () => {
    const db = new MemoryBackend()
    await db.putEntries([entry('a'), entry('b')])
    await db.putEntries([{ ...entry('a'), read: true }])
    const rows = await db.getAllEntries()
    expect(rows.find((r) => r.id === 'a')?.read).toBe(true)
    expect(rows.find((r) => r.id === 'b')?.read).toBe(false)
    expect(rows).toHaveLength(2)
  })

  it('deletes exactly the feed rows passed (wholesale replacement vanishings)', async () => {
    const db = new MemoryBackend()
    const f1 = feed()
    const f2 = feed({ id: 'https://y/feed.xml', uuid: 'y-uuid', xmlUrl: 'https://y/feed.xml', title: 'Y' })
    await db.putFeeds([f1, f2])
    await db.deleteFeeds([f1.id])
    const feeds = await db.getAllFeeds()
    expect(feeds.map((f) => f.id)).toEqual(['https://y/feed.xml'])
  })

  it('stores and returns meta values', async () => {
    const db = new MemoryBackend()
    expect(await db.getMeta('lastSyncAt')).toBeUndefined()
    await db.setMeta('lastSyncAt', '2026-12-04T00:00:00.000Z')
    expect(await db.getMeta('lastSyncAt')).toBe('2026-12-04T00:00:00.000Z')
  })

  it('enqueues FIFO with ascending seq and drains by order', async () => {
    const db = new MemoryBackend()
    const s1 = await db.enqueueOp({ opId: 'op-1', kind: 'read', uuids: ['a'], enqueuedAt: 't1', attempts: 0, quarantined: false })
    const s2 = await db.enqueueOp({ opId: 'op-2', kind: 'unread', uuids: ['b'], enqueuedAt: 't2', attempts: 0, quarantined: false })
    expect(s1).toBeLessThan(s2)
    const ops = await db.getAllOps()
    expect(ops.map((o) => o.opId)).toEqual(['op-1', 'op-2'])
  })

  it('updates ops in place (quarantine) and deletes drained ones', async () => {
    const db = new MemoryBackend()
    const seq = await db.enqueueOp({ opId: 'op-1', kind: 'read', uuids: ['a'], enqueuedAt: 't1', attempts: 0, quarantined: false })
    await db.putOp({ opId: 'op-1', kind: 'read', uuids: ['a'], enqueuedAt: 't1', attempts: 3, quarantined: true, error: 'nope', seq })
    let ops = await db.getAllOps()
    expect(ops[0].quarantined).toBe(true)
    expect(ops[0].attempts).toBe(3)
    await db.deleteOps([seq])
    ops = await db.getAllOps()
    expect(ops).toHaveLength(0)
  })

  it('keeps op uuids independent of the caller array', async () => {
    const db = new MemoryBackend()
    const uuids = ['a', 'b']
    await db.enqueueOp({ opId: 'op-1', kind: 'read', uuids, enqueuedAt: 't1', attempts: 0, quarantined: false })
    uuids.push('c')
    const ops = await db.getAllOps()
    expect(ops[0].uuids).toEqual(['a', 'b'])
  })
})
