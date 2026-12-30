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
import type { CapabilityDocument } from '../protocol/types';
import { type Transport } from './storage';
/**
 * A host-built §2a.5 drain record, passed through verbatim. The
 * lib's light guard (see module docstring) checks only the field
 * KINDS — record semantics belong to Core's drain worker.
 */
export type DrainRecord = Record<string, unknown>;
/** Number of records per POST by default. */
export declare const DEFAULT_FLUSH_BATCH_SIZE = 100;
/**
 * Named tunable (impl-spec §1.3 "default 100/batch, tunable param").
 * The satellite rejects > 1000 records or > 1 MiB bodies with 413
 * (impl:646-649) — the client default sits an order of magnitude
 * under the record cap. Not a spec provisional default (those are
 * port 7401 / 5 s timeout / 7 d capability); it is a client-side
 * batching choice.
 */
/** `enqueue` outcome: how many entries became durably queued. */
export interface EnqueueOutcome {
    queued: number;
}
export type OutboxErrorKind = 'capability_missing' | 'capability_invalid' | 'scope_denied' | 'too-large' | 'record-shape' | 'network' | 'unexpected-status';
/** Typed flush failure (kinds mirror impl:635-652's status codes). */
export declare class OutboxFlushError extends Error {
    readonly kind: OutboxErrorKind;
    readonly status?: number;
    constructor(kind: OutboxErrorKind, message: string, status?: number);
}
export interface FlushOpts {
    /** Full outbox URL (e.g. `https://127.0.0.1:7401/mg-satellite/outbox`). */
    outboxUrl: string;
    /** Capability document carried as the Authorization payload. */
    capabilityDoc: CapabilityDocument;
    /** Records per POST; default `DEFAULT_FLUSH_BATCH_SIZE` (100). */
    batchSize?: number;
    transport?: Transport;
}
export type FlushOutcome = {
    ok: true;
    accepted: number;
    remaining: number;
} | {
    ok: false;
    error: OutboxFlushError;
    remaining: number;
};
/**
 * Validate and PERSIST records to the outbox (durability first — the
 * satellite sees them only at flush time). All records are guarded
 * BEFORE any persist: one malformed record fails the whole call
 * without queueing anything.
 */
export declare function enqueue(records: DrainRecord[]): Promise<EnqueueOutcome>;
/**
 * Flush pending entries to the satellite, looping in batches until
 * the queue empties or the first non-202 outcome stops it. Entries
 * never leave the store on failure: every error path restores
 * 'pending' (offline posture, impl:651-652).
 */
export declare function flushOutbox(opts: FlushOpts): Promise<FlushOutcome>;
export interface DrainStateOpts {
    /** Full drain-state URL (e.g. `https://127.0.0.1:7401/mg-satellite/drain-state`). */
    drainStateUrl: string;
    capabilityDoc: CapabilityDocument;
    transport?: Transport;
}
/** Typed drain-state (impl:666-675, camelCase for PWA surfaces). */
export interface TypedDrainState {
    lastSuccessfulDrainAt: string | null;
    pendingCount: number;
    errorState: string | null;
    degradedStale: boolean;
}
export type DrainStateErrorKind = 'network' | 'http' | 'invalid-document';
export declare class DrainStateError extends Error {
    readonly kind: DrainStateErrorKind;
    readonly status?: number;
    constructor(kind: DrainStateErrorKind, message: string, status?: number);
}
/**
 * Read and validate the satellite's drain-state document (impl:655-687).
 * `proto` must be `mg-satellite-drain-state-1` (DEFINED-BY-THAT-SPEC);
 * field types are checked (`last_successful_drain_at` additionally
 * grammar-checked as a §3 timestamp when non-null); unknown extra
 * fields are ignored. Throws typed errors: network (pre-response),
 * http (non-200), invalid-document (proto/type failures).
 */
export declare function readDrainState(opts: DrainStateOpts): Promise<TypedDrainState>;
