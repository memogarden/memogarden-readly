/**
 * IndexedDB persistence for ALL satellite-adjacent client state
 * (Slice C storage layer).
 *
 * NORMATIVE (review O15, spec:904-908): pins, capabilities, and the
 * outbox live in IndexedDB — NEVER in web storage. Service workers
 * cannot read web storage, so a pin held there would be invisible to
 * background outbox drains — and the background drain is the whole
 * point of the satellite (spec:944-950). This library contains no
 * web-storage API call; `test/storage.test.ts` mechanically asserts
 * the absence of web-storage usage patterns across src/.
 *
 * The per-origin partition is the browser's own: separate origins
 * (tunnel name, LAN name) hold separate IndexedDB databases — each
 * acquires its own pin and performs its own first handshake, and
 * losing one origin's storage does not lose the other's
 * (spec:951-959). Eviction still applies, so PWAs call
 * `requestPersistentStorage()`; eviction silently discards pins and
 * re-acquisition rides the verified core lane (which re-mints the
 * capability in the same flow, spec §5) — a chore, not a security
 * event (spec:955-959).
 *
 * Store layout — db `memogarden-satellite`, v1:
 *  - `pins`         — single row keyed 'pin': the origin's trust
 *    anchor (`InstancePin`) plus `lastSeenKeyIdsByPort`, the
 *    changed-key (valid chain) NOTICE input (spec:659-662; impl-spec
 *    §1 seam note).
 *  - `capabilities` — single row keyed 'capability': the current
 *    CapabilityDocument + fetchedAt.
 *  - `outbox`       — keyed by entry `id` (keyPath 'id'): the durable
 *    queue. Entries persist BEFORE any send ("durability before
 *    delivery", impl:626).
 *
 * This module also hosts the shared store-layer transport type: the
 * capability mint runs the CORE lane (credentials INCLUDED — the
 * BFF session is the auth), while satellite outbox/drain-state calls
 * run the loopback lane profile (credentials omitted; impl-spec §1.2)
 * — opposite profiles, same injectable shape.
 *
 * IndexedDB access requires a browser global (or an IDB shim in
 * tests: fake-indexeddb). Connections are opened per operation —
 * cheap in browsers, and it keeps test suites hermetic when the
 * factory is swapped between tests.
 */
import type { CapabilityDocument, InstancePin } from '../protocol/types';
import type { DrainRecord } from './outbox';
/**
 * Injectable fetch-style transport. Default: the platform `fetch`.
 * Callers may stub it in tests or wrap it (logging, timeouts).
 */
export type Transport = (input: string, init?: RequestInit) => Promise<Response>;
/** The default transport: the platform `fetch`. */
export declare function defaultTransport(): Transport;
/**
 * The stored pin row: the per-origin trust anchor plus the last-seen
 * APP key_id per dialled port. The key-id map feeds the changed-key
 * (valid chain) NOTICE (spec:659-662) — the handshake compares the
 * document's key_id against the port's stored last-seen, and the
 * caller updates this map after a recognized changed-key handshake.
 */
export interface StoredPin extends InstancePin {
    lastSeenKeyIdsByPort: Record<string, string>;
}
/** The stored capability row: current doc + when it was fetched. */
export interface StoredCapability {
    doc: CapabilityDocument;
    /**
     * Client-local wall clock (ISO-8601) at fetch. Metadata only —
     * never a wire field (§5 expiry is the SATELLITE's hygiene check;
     * a lapsed capability degrades, never locks out, A8).
     */
    fetchedAt: string;
}
/** Outbox entry lifecycle: awaiting send / send in progress. */
export type OutboxEntryState = 'pending' | 'inflight';
/** One durable outbox queue entry (impl-spec §1.3 storage shape). */
export interface OutboxEntry {
    id: string;
    record: DrainRecord;
    /** ISO-8601 wall clock at enqueue (metadata, not a wire field). */
    createdAt: string;
    /** Send attempts OBSERVED (increments even on pre-response failure). */
    attempts: number;
    state: OutboxEntryState;
}
export declare const SATELLITE_DB_NAME = "memogarden-satellite";
export declare const SATELLITE_DB_VERSION = 1;
/** Open (creating on first use) the satellite IndexedDB database. */
export declare function openSatelliteDb(): Promise<IDBDatabase>;
/** Load the origin's stored pin, or null before the first mint. */
export declare function loadPin(): Promise<StoredPin | null>;
/** Persist (overwrite) the origin's pin row. */
export declare function savePin(pin: StoredPin): Promise<void>;
/** Load the stored capability row, or null before the first mint. */
export declare function loadCapability(): Promise<StoredCapability | null>;
/** Persist (overwrite) the capability row. fetchedAt defaults to now. */
export declare function saveCapability(doc: CapabilityDocument, fetchedAt?: string): Promise<void>;
/** Append/upsert outbox entries (one transaction, sequential puts). */
export declare function addOutboxEntries(entries: OutboxEntry[]): Promise<void>;
/**
 * Load outbox entries, optionally filtered by state, in stable
 * FIFO-ish order (createdAt, tie-broken by id). Drain order is not
 * semantically pinned; this only keeps batches deterministic.
 */
export declare function loadOutboxEntries(state?: OutboxEntryState): Promise<OutboxEntry[]>;
/** Overwrite one outbox entry (state transitions, attempt counts). */
export declare function updateOutboxEntry(entry: OutboxEntry): Promise<void>;
/** Remove accepted entries (one transaction). */
export declare function removeOutboxEntries(ids: string[]): Promise<void>;
/** Count entries, optionally by state. */
export declare function countOutboxEntries(state?: OutboxEntryState): Promise<number>;
/**
 * Request persistent storage (`navigator.storage.persist()`,
 * spec:955-959). Best-effort: resolves false when the API is absent
 * (non-secure context, unsupported engine) or refuses — the surface
 * decides what to show; pin loss is recoverable via the core lane.
 */
export declare function requestPersistentStorage(): Promise<boolean>;
