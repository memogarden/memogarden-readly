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
/** The default transport: the platform `fetch`. */
export function defaultTransport() {
    return (input, init) => globalThis.fetch(input, init);
}
export const SATELLITE_DB_NAME = 'memogarden-satellite';
export const SATELLITE_DB_VERSION = 1;
function requestToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}
function transactionDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    });
}
/** Open (creating on first use) the satellite IndexedDB database. */
export function openSatelliteDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(SATELLITE_DB_NAME, SATELLITE_DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('pins')) {
                db.createObjectStore('pins');
            }
            if (!db.objectStoreNames.contains('capabilities')) {
                db.createObjectStore('capabilities');
            }
            if (!db.objectStoreNames.contains('outbox')) {
                db.createObjectStore('outbox', { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    });
}
// ---- pin row ----------------------------------------------------------
/** Load the origin's stored pin, or null before the first mint. */
export async function loadPin() {
    const db = await openSatelliteDb();
    const raw = await requestToPromise(db.transaction('pins', 'readonly').objectStore('pins').get('pin'));
    db.close();
    // Narrow cast: rows are written only by this module's savePin — the
    // shape is the module's own invariant, not wire input.
    return raw === undefined ? null : raw;
}
/** Persist (overwrite) the origin's pin row. */
export async function savePin(pin) {
    const db = await openSatelliteDb();
    const tx = db.transaction('pins', 'readwrite');
    tx.objectStore('pins').put(pin, 'pin');
    await transactionDone(tx);
    db.close();
}
// ---- capability row ---------------------------------------------------
/** Load the stored capability row, or null before the first mint. */
export async function loadCapability() {
    const db = await openSatelliteDb();
    const raw = await requestToPromise(db
        .transaction('capabilities', 'readonly')
        .objectStore('capabilities')
        .get('capability'));
    db.close();
    // Narrow cast: rows are written only by this module's saveCapability.
    return raw === undefined ? null : raw;
}
/** Persist (overwrite) the capability row. fetchedAt defaults to now. */
export async function saveCapability(doc, fetchedAt = new Date().toISOString()) {
    const db = await openSatelliteDb();
    const tx = db.transaction('capabilities', 'readwrite');
    tx.objectStore('capabilities').put({ doc, fetchedAt }, 'capability');
    await transactionDone(tx);
    db.close();
}
// ---- outbox store -----------------------------------------------------
/** Append/upsert outbox entries (one transaction, sequential puts). */
export async function addOutboxEntries(entries) {
    const db = await openSatelliteDb();
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const entry of entries)
        store.put(entry);
    await transactionDone(tx);
    db.close();
}
/**
 * Load outbox entries, optionally filtered by state, in stable
 * FIFO-ish order (createdAt, tie-broken by id). Drain order is not
 * semantically pinned; this only keeps batches deterministic.
 */
export async function loadOutboxEntries(state) {
    const db = await openSatelliteDb();
    const raw = await requestToPromise(db.transaction('outbox', 'readonly').objectStore('outbox').getAll());
    db.close();
    // Narrow cast: rows are written only by addOutboxEntries/updateOutboxEntry.
    const all = (raw ?? []);
    const filtered = state === undefined ? all : all.filter((entry) => entry.state === state);
    return filtered.sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
            return a.createdAt < b.createdAt ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}
/** Overwrite one outbox entry (state transitions, attempt counts). */
export async function updateOutboxEntry(entry) {
    const db = await openSatelliteDb();
    const tx = db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(entry);
    await transactionDone(tx);
    db.close();
}
/** Remove accepted entries (one transaction). */
export async function removeOutboxEntries(ids) {
    const db = await openSatelliteDb();
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const id of ids)
        store.delete(id);
    await transactionDone(tx);
    db.close();
}
/** Count entries, optionally by state. */
export async function countOutboxEntries(state) {
    const entries = await loadOutboxEntries(state);
    return entries.length;
}
// ---- persistent storage ------------------------------------------------
/**
 * Request persistent storage (`navigator.storage.persist()`,
 * spec:955-959). Best-effort: resolves false when the API is absent
 * (non-secure context, unsupported engine) or refuses — the surface
 * decides what to show; pin loss is recoverable via the core lane.
 */
export async function requestPersistentStorage() {
    const storage = globalThis.navigator?.storage;
    if (typeof storage?.persist !== 'function')
        return false;
    try {
        return await storage.persist();
    }
    catch {
        return false;
    }
}
