/**
 * Outbox enqueue + flush + drain-state (Slice C).
 *
 * Wire surface (impl:608-687):
 *  - `POST /mg-satellite/outbox` — body `{"records": [...]}`; records
 *    are HOST-BUILT §2a.5 drain records passed through verbatim (the
 *    lib does NOT build, repair, or re-shape records — impl:608-628).
 *    This lib enforces only a LIGHT guard (object; string
 *    `internal_uuid`/`type`/`op`; object `payload`; `retire` ops
 *    carry a non-empty payload) at enqueue, before anything persists —
 *    a malformed record is a caller bug, and the satellite would 400
 *    the whole batch anyway (impl:630-634).
 *  - Auth: `Authorization: MG-Satellite <JSON.stringify(capabilityDoc)>`
 *    (spec:419-427 — a custom header, so every call is non-simple and
 *    preflighted). Fetch profile per impl-spec §1.2: credentials
 *    OMITTED, redirect 'error', cache 'no-store' — the loopback lane,
 *    the OPPOSITE profile from the core-lane mint.
 *  - Outcome mapping (impl:625-652): 202 `{accepted: n}` → remove the
 *    accepted entries; 401 `capability_missing`/`capability_invalid`
 *    → keep entries, typed error; 403 `scope_denied` → keep entries,
 *    typed error; 413 (batch > 1000 records / > 1 MiB) → keep
 *    entries, split-hint error; 400 `record_shape` → keep entries,
 *    typed error; pre-response failure → entries stay PENDING
 *    (offline posture, impl:651-652). The satellite accepts lapsed
 *    capabilities as 202 (A8) — a lapse surfaces via drain-state's
 *    degraded flags, never via enqueue rejection.
 *
 * DURABILITY BEFORE DELIVERY (impl:626, mirrored client-side): entries
 * are persisted at enqueue ('pending'), the in-flight marking is
 * persisted BEFORE the request fires, and every non-202 outcome
 * RESTORES entries to 'pending' — a crash or offline stretch loses
 * nothing; at worst a malformed 202 ack re-sends a persisted batch
 * (surfaced as a typed error, never guessed away).
 *
 * Drain-state (impl:655-687): `GET /mg-satellite/drain-state` with the
 * capability header; the response document's
 * `proto === 'mg-satellite-drain-state-1'` (DEFINED-BY-THAT-SPEC,
 * impl:674) and field types are validated; the typed result carries
 * the DEGRADED-STALE input (`degraded_stale`) for PWA surfaces
 * (spec:429-435).
 */
import { isValidTimestamp } from '../protocol/grammars';
import { addOutboxEntries, countOutboxEntries, defaultTransport, loadOutboxEntries, removeOutboxEntries, } from './storage';
/** Number of records per POST by default. */
export const DEFAULT_FLUSH_BATCH_SIZE = 100;
/** Typed flush failure (kinds mirror impl:635-652's status codes). */
export class OutboxFlushError extends Error {
    kind;
    status;
    constructor(kind, message, status) {
        super(message);
        this.name = 'OutboxFlushError';
        this.kind = kind;
        this.status = status;
    }
}
/**
 * Light guard on a host-built record (impl:608-628 field KINDS only).
 * Throws TypeError — a caller bug, never a queue state.
 */
function guardRecord(raw, index) {
    const fail = (why) => {
        throw new TypeError(`records[${index}]: ${why} (host-built §2a.5 drain records are passed through verbatim — the lib does not build or repair them)`);
    };
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        fail('record must be a JSON object');
    }
    const rec = raw;
    if (typeof rec['internal_uuid'] !== 'string') {
        fail('internal_uuid must be a string');
    }
    if (typeof rec['type'] !== 'string') {
        fail('type must be a string');
    }
    if (typeof rec['op'] !== 'string') {
        fail('op must be a string');
    }
    const payload = rec['payload'];
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        fail('payload must be a JSON object');
    }
    // Narrow cast: the guard above established payload is a JSON object.
    if (rec['op'] === 'retire' && Object.keys(payload).length === 0) {
        fail('retire ops carry a non-empty payload');
    }
    return rec;
}
/**
 * Validate and PERSIST records to the outbox (durability first — the
 * satellite sees them only at flush time). All records are guarded
 * BEFORE any persist: one malformed record fails the whole call
 * without queueing anything.
 */
export async function enqueue(records) {
    const guarded = records.map(guardRecord);
    const now = new Date().toISOString();
    const entries = guarded.map((record) => ({
        id: crypto.randomUUID(),
        record,
        createdAt: now,
        attempts: 0,
        state: 'pending',
    }));
    await addOutboxEntries(entries);
    return { queued: entries.length };
}
async function restorePending(entries) {
    await addOutboxEntries(entries.map((entry) => ({ ...entry, state: 'pending' })));
}
function capabilityHeader(doc) {
    return `MG-Satellite ${JSON.stringify(doc)}`;
}
/**
 * Flush pending entries to the satellite, looping in batches until
 * the queue empties or the first non-202 outcome stops it. Entries
 * never leave the store on failure: every error path restores
 * 'pending' (offline posture, impl:651-652).
 */
export async function flushOutbox(opts) {
    const transport = opts.transport ?? defaultTransport();
    const batchSize = opts.batchSize ?? DEFAULT_FLUSH_BATCH_SIZE;
    let acceptedTotal = 0;
    for (;;) {
        const pending = await loadOutboxEntries('pending');
        if (pending.length === 0) {
            return { ok: true, accepted: acceptedTotal, remaining: 0 };
        }
        const batch = pending.slice(0, batchSize);
        // Persist-before-send, continued: the inflight marking (with the
        // attempt increment) is durable BEFORE the request fires — a
        // crash mid-flight leaves a visible entry, never a lost record.
        const inflight = batch.map((entry) => ({
            ...entry,
            attempts: entry.attempts + 1,
            state: 'inflight',
        }));
        await addOutboxEntries(inflight);
        let res;
        try {
            res = await transport(opts.outboxUrl, {
                method: 'POST',
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: capabilityHeader(opts.capabilityDoc),
                },
                body: JSON.stringify({ records: batch.map((entry) => entry.record) }),
            });
        }
        catch (cause) {
            // Pre-response failure: entries stay pending (impl:651-652).
            await restorePending(inflight);
            const remaining = await countOutboxEntries('pending');
            return {
                ok: false,
                error: new OutboxFlushError('network', `outbox request failed before a response arrived: ${String(cause)}`),
                remaining,
            };
        }
        if (res.status === 202) {
            let accepted;
            try {
                accepted = (await res.json())['accepted'];
            }
            catch {
                accepted = undefined;
            }
            if (typeof accepted !== 'number' ||
                !Number.isInteger(accepted) ||
                accepted < 0 ||
                accepted > batch.length) {
                // Malformed ack — a satellite bug. Entries go back to pending;
                // if the satellite DID persist the batch, a retry re-sends it
                // (duplicate-ack risk is SURFACED as an error, never guessed).
                await restorePending(inflight);
                const remaining = await countOutboxEntries('pending');
                return {
                    ok: false,
                    error: new OutboxFlushError('unexpected-status', `202 ack carried a malformed body (expected {"accepted": <int 0..${batch.length}>}) — entries kept pending`),
                    remaining,
                };
            }
            if (accepted === 0) {
                // Progress guard: a 202 that accepts nothing would loop forever.
                await restorePending(inflight);
                const remaining = await countOutboxEntries('pending');
                return {
                    ok: false,
                    error: new OutboxFlushError('unexpected-status', `202 acked 0 of ${batch.length} records — entries kept pending`),
                    remaining,
                };
            }
            await removeOutboxEntries(batch.slice(0, accepted).map((e) => e.id));
            if (accepted < batch.length) {
                // Unaccepted tail: neither acked nor rejected — back to pending
                // so the next loop iteration re-batches and re-sends them.
                await restorePending(inflight.slice(accepted));
            }
            acceptedTotal += accepted;
            continue;
        }
        // Error mapping (impl:635-652) — every non-202 KEEPS the entries.
        const code = await readErrorCodeBody(res);
        let error;
        switch (res.status) {
            case 401:
                error = new OutboxFlushError(code === 'capability_missing' ? 'capability_missing' : 'capability_invalid', `outbox rejected: ${code ?? 'capability_invalid'} (HTTP 401) — entries kept pending; re-mint the capability`, 401);
                break;
            case 403:
                error = new OutboxFlushError('scope_denied', 'outbox rejected: scope_denied (HTTP 403) — entries kept pending; the minted capability lacks the outbox scope', 403);
                break;
            case 413:
                error = new OutboxFlushError('too-large', `outbox batch too large (HTTP 413; the satellite caps 1000 records / 1 MiB, impl:646-649) — retry with a smaller batchSize (was ${batchSize})`, 413);
                break;
            case 400:
                error = new OutboxFlushError('record-shape', `outbox rejected a record on shape (HTTP 400${code ? ` ${code}` : ''}) — entries kept pending; this batch blocks the queue head until repaired or dropped by the caller`, 400);
                break;
            default:
                // Includes 404 (Host/Origin gate — never reveal the satellite,
                // impl:651-652) and any other status.
                error = new OutboxFlushError('unexpected-status', `outbox returned HTTP ${res.status}${code ? ` (${code})` : ''} — entries kept pending`, res.status);
        }
        await restorePending(inflight);
        const remaining = await countOutboxEntries('pending');
        return { ok: false, error, remaining };
    }
}
/** Best-effort `{"error": "<code>"}` reader (mirrors capability.ts). */
async function readErrorCodeBody(res) {
    try {
        const body = await res.json();
        if (typeof body === 'object' &&
            body !== null &&
            !Array.isArray(body) &&
            typeof body['error'] === 'string') {
            return body['error'];
        }
    }
    catch {
        // non-JSON error body — code stays unknown
    }
    return undefined;
}
export class DrainStateError extends Error {
    kind;
    status;
    constructor(kind, message, status) {
        super(message);
        this.name = 'DrainStateError';
        this.kind = kind;
        this.status = status;
    }
}
const DRAIN_STATE_PROTO = 'mg-satellite-drain-state-1';
/**
 * Read and validate the satellite's drain-state document (impl:655-687).
 * `proto` must be `mg-satellite-drain-state-1` (DEFINED-BY-THAT-SPEC);
 * field types are checked (`last_successful_drain_at` additionally
 * grammar-checked as a §3 timestamp when non-null); unknown extra
 * fields are ignored. Throws typed errors: network (pre-response),
 * http (non-200), invalid-document (proto/type failures).
 */
export async function readDrainState(opts) {
    const transport = opts.transport ?? defaultTransport();
    let res;
    try {
        res = await transport(opts.drainStateUrl, {
            method: 'GET',
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            headers: { Authorization: capabilityHeader(opts.capabilityDoc) },
        });
    }
    catch (cause) {
        throw new DrainStateError('network', `drain-state request failed before a response arrived: ${String(cause)}`);
    }
    if (res.status !== 200) {
        throw new DrainStateError('http', `drain-state returned HTTP ${res.status}`, res.status);
    }
    let raw;
    try {
        raw = await res.json();
    }
    catch {
        throw new DrainStateError('invalid-document', 'drain-state 200 body is not valid JSON');
    }
    const fail = (why) => {
        throw new DrainStateError('invalid-document', `drain-state document rejected: ${why}`);
    };
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        fail('not a JSON object');
    }
    const d = raw;
    if (d['proto'] !== DRAIN_STATE_PROTO) {
        fail(`proto must be "${DRAIN_STATE_PROTO}" (got ${JSON.stringify(d['proto'] ?? null)})`);
    }
    const lastSuccessfulDrainAt = d['last_successful_drain_at'];
    if (lastSuccessfulDrainAt !== null &&
        (typeof lastSuccessfulDrainAt !== 'string' ||
            !isValidTimestamp(lastSuccessfulDrainAt))) {
        fail('last_successful_drain_at must be null or a §3 timestamp string');
    }
    const pendingCount = d['pending_count'];
    if (typeof pendingCount !== 'number' || !Number.isInteger(pendingCount) || pendingCount < 0) {
        fail('pending_count must be a non-negative integer');
    }
    const errorState = d['error_state'];
    if (errorState !== null && typeof errorState !== 'string') {
        fail('error_state must be null or a string (never key material, impl:685-686)');
    }
    const degradedStale = d['degraded_stale'];
    if (typeof degradedStale !== 'boolean') {
        fail('degraded_stale must be a boolean');
    }
    return {
        // Narrow casts: the guards above validated each field's type.
        lastSuccessfulDrainAt: lastSuccessfulDrainAt,
        pendingCount: pendingCount,
        errorState: errorState,
        degradedStale: degradedStale,
    };
}
