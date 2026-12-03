/** Read/unread state — app-local by design (2026-11-18 decision): MemoGarden
 *  will eventually record URL visits as facts, subsuming this file; until
 *  then readly owns it and keys it by the platform identity chain
 *  `"<feed xml_url>\n<entry_id>"` so a future migration can reconcile.
 *
 * Writes are synchronous atomic (tmp + rename): batches are small, the file
 * stays tiny, and this process is the single writer.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

export interface ReadRecord {
  read: boolean
  /** ISO timestamp of the last toggle. */
  at: string
}

interface StateFile {
  version: 1
  entries: Record<string, ReadRecord>
}

export class ReadStateStore {
  private readonly file: string
  private readonly data: StateFile

  private constructor(file: string, data: StateFile) {
    this.file = file
    this.data = data
  }

  static open(dir: string): ReadStateStore {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'state.json')
    let data: StateFile = { version: 1, entries: {} }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StateFile
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        data = parsed
      }
    } catch {
      // first boot or unreadable file — start fresh
    }
    return new ReadStateStore(file, data)
  }

  get(key: string): ReadRecord | undefined {
    return this.data.entries[key]
  }

  isRead(key: string): boolean {
    return this.data.entries[key]?.read === true
  }

  get size(): number {
    return Object.keys(this.data.entries).length
  }

  /** Toggle a batch of keys. Idempotent: keys already in the requested state
   *  are left untouched (and not counted). Returns how many changed. */
  mark(keys: string[], read: boolean): number {
    let changed = 0
    for (const key of keys) {
      const current = this.data.entries[key]
      if (current?.read === read) continue
      this.data.entries[key] = { read, at: new Date().toISOString() }
      changed++
    }
    if (changed > 0) this.flush()
    return changed
  }

  /** All toggles recorded at or after `sinceMs` (epoch ms, inclusive so
   *  same-ms writes are never skipped), oldest first. Keys are the platform
   *  identity chain — callers map them onto entry uuids. Backs cross-device
   *  read-state propagation in GET /api/sync (`readChanges`). */
  changesSince(sinceMs: number): Array<{ key: string; read: boolean; at: string }> {
    const out: Array<{ key: string; read: boolean; at: string }> = []
    for (const [key, rec] of Object.entries(this.data.entries)) {
      const t = Date.parse(rec.at)
      if (!Number.isNaN(t) && t >= sinceMs) out.push({ key, read: rec.read, at: rec.at })
    }
    out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    return out
  }

  private flush(): void {
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.data))
    fs.renameSync(tmp, this.file)
  }
}
