/** Minimal MemoGarden client — the slice of the Semantic API readly needs.
 *
 * Transport is `POST /mg` with X-API-Key (docs/api.md: API keys are never
 * Bearer). Query results come newest-`realized_at` first with a hard
 * 100/page cap, so callers page via `start_index` — that ordering is what
 * makes the cache's newest-first top-up stop condition work.
 */

export interface MemoFactRow {
  uuid: string
  type: string
  data: Record<string, unknown>
  metadata?: Record<string, unknown> | null
  realized_at?: string | null
  canonical_at?: string | null
}

export interface QueryPage {
  results: MemoFactRow[]
  total: number
}

export interface MemoClientOptions {
  baseUrl?: string
  apiKey?: string
  /** Page size for query paging; the server caps at 100. */
  pageSize?: number
  fetchImpl?: typeof fetch
}

export class MemoError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'MemoError'
    this.status = status
  }
}

/** Anything with queryFacts + searchFactUuids — the real client or a test fake. */
export interface MemoSource {
  readonly baseUrl: string
  queryFacts(type: string, onPage: (page: QueryPage) => boolean | void): Promise<number>
  searchFactUuids(query: string, limit?: number): Promise<string[]>
}

export class MemoClient implements MemoSource {
  readonly baseUrl: string
  private readonly apiKey: string
  private readonly pageSize: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: MemoClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.MEMOGARDEN_URL ?? 'http://127.0.0.1:8600').replace(/\/+$/, '')
    this.apiKey = opts.apiKey ?? process.env.MEMOGARDEN_API_KEY ?? ''
    this.pageSize = Math.min(opts.pageSize ?? 100, 100)
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private async call(op: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: Response
    try {
      res = await this.fetchImpl(`${this.baseUrl}/mg`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify(op),
        signal: AbortSignal.timeout(60_000),
      })
    } catch (e) {
      throw new MemoError(`memogarden unreachable at ${this.baseUrl}: ${(e as Error).message}`, 502)
    }
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; result?: unknown; error?: string }
      | null
    if (!res.ok || !body || body.ok !== true) {
      throw new MemoError(
        body?.error ?? `memogarden /mg ${String(op.op)} failed with HTTP ${res.status}`,
        res.status >= 400 ? res.status : 502,
      )
    }
    return (body.result ?? {}) as Record<string, unknown>
  }

  /** Page through facts of one type newest-first, handing each page to
   *  `onPage`. `onPage` returns false to stop early — the cache's top-up
   *  uses that for its all-known-page stop condition. Resolves with the
   *  last-seen total. */
  async queryFacts(type: string, onPage: (page: QueryPage) => boolean | void): Promise<number> {
    let start = 0
    let total = 0
    for (;;) {
      const result = await this.call({
        op: 'query',
        target_type: 'fact',
        type,
        start_index: start,
        count: this.pageSize,
      })
      const rows = Array.isArray(result.results) ? (result.results as MemoFactRow[]) : []
      if (typeof result.total === 'number') total = result.total
      if (onPage({ results: rows, total }) === false) return total
      if (rows.length < this.pageSize) return total
      start += this.pageSize
    }
  }

  /** Content search → fact uuids, capped. The search handler returns full
   *  fact rows under `result.results`; parsing stays defensive about shape. */
  async searchFactUuids(query: string, limit = 50): Promise<string[]> {
    const result = await this.call({ op: 'search', query, target_type: 'fact', coverage: 'content' })
    const rows: unknown[] = Array.isArray(result)
      ? result
      : Array.isArray((result as { results?: unknown }).results)
        ? (result as { results: unknown[] }).results
        : []
    const uuids: string[] = []
    for (const row of rows) {
      const uuid = typeof row === 'string' ? row : (row as MemoFactRow | null)?.uuid
      if (typeof uuid === 'string' && uuid) uuids.push(uuid)
      if (uuids.length >= limit) break
    }
    return uuids
  }
}
