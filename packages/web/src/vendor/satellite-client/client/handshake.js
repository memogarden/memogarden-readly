/**
 * The §7 handshake DRIVER (Slice B): dial one candidate port, apply
 * the normative fetch profile, and run Slice A's
 * `verifyIdentityDocument` (§7 steps 1-5 + A8) on whatever comes back.
 *
 * Governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`:
 *  - Request form spec:494-499 —
 *    `GET https://127.0.0.1:<port>/mg-satellite/identity?nonce=<nonce_hex>&key_id=<instance_key_id>`
 *    (param order EXACT, matching the §12 vector-filled request,
 *    spec:1074-1081; the lib is unauthenticated — no Authorization
 *    header on this lane).
 *  - Nonce: fresh per attempt, 24 bytes of crypto entropy → 48
 *    lowercase hex (§12's nonce_a shape, spec:1025-1040), SINGLE-USE —
 *    a recorded response fails the next handshake's fresh nonce (§8,
 *    spec:695-698). The proof rebuilds with the CLIENT's nonce (Slice
 *    A's verify), so a response is only recognition-grade for the
 *    attempt that generated its nonce.
 *  - Fetch profile O17 + timeout O4 (spec:543-555): see
 *    `fetchProfile.ts`; a timed-out fetch = UNREACHABLE, never a
 *    verification failure.
 *  - Outcome model O3 (§6, spec:459-471): ONE pre-response state —
 *    ANY pre-response failure (fetch throw, TLS failure, missing
 *    CORS, LNA denial, timeout) maps to `{present: false, kind:
 *    'unreachable'}`; distinct outcomes exist ONLY once an HTTP
 *    response arrives. ANY non-200 maps to not-a-satellite (the wire
 *    gates answer 400/404; a responding source is information-bearing).
 *  - Recognition points (§8, spec:716-734): the caller runs this
 *    fresh at each recognition point (SW start, (re)foregrounding,
 *    persisted-port validation, recovery from DEGRADED) and never
 *    trusts a cached recognition result — this module holds no state.
 *  - Changed key, valid chain (spec:669 NOTICE row): recognized +
 *    this port's stored last-seen app `key_id` differs from the
 *    document's `key_id` → `changedKeyValidChain: true`. The CALLER
 *    updates the stored last-seen afterward (D composes this; the lib
 *    never persists).
 *
 * Interpretation notes (impl-spec §1.2 outcome mapping, refined):
 *  - 200 with a content-type that is not `application/json` →
 *    not-a-satellite (spec:528-530: success = 200 + that content
 *    type, "verifiers MAY enforce" — we enforce; wrong shape row).
 *  - 200 `application/json` whose body fails JSON.parse or parses to
 *    a non-object → not-a-satellite (wrong shape; Slice A's step 1
 *    would reject it anyway).
 *  - A response whose BODY read fails after headers arrived (network
 *    cut mid-body) is treated as UNREACHABLE: §6 places distinct
 *    outcomes only after a response ARRIVES, and an unreadable body
 *    means no complete response arrived — fall-through continues the
 *    scan.
 *
 * Malformed CALLER context (bad port, a pinned key/id/key_id that
 * fails its grammar) throws TypeError BEFORE any dial — client
 * configuration error, never a wire outcome (same convention as
 * Slice A's verify).
 */
import { verifyIdentityDocument } from '../protocol/verify';
import { DEFAULT_TIMEOUT_MS, SATELLITE_FETCH_PROFILE } from './fetchProfile';
/**
 * A fresh single-use nonce: 24 crypto-random bytes → 48 lowercase
 * hex chars (§12's nonce_a shape; grammar 32-128 lowercase hex,
 * spec:193-198). Called fresh for EVERY handshake attempt; never
 * reused across attempts (single-use, §8).
 */
export function generateNonce() {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    let hex = '';
    for (const b of bytes)
        hex += b.toString(16).padStart(2, '0');
    return hex;
}
/** The pinned instance key_id grammar (16 lowercase hex, spec:520). */
const KEY_ID_RE = /^[0-9a-f]{16}$/;
function defaultTransport(url, init) {
    return fetch(url, init);
}
/**
 * Run one §7 handshake attempt against `port`. See the module
 * docstring for the normative behavior and outcome mapping. Exactly
 * one dial per call; the caller decides fall-through (use
 * `discoverSatellite` for the pinned candidate-order scan).
 */
export async function runHandshake(port, ctx) {
    // ---- caller-context validation (throws BEFORE any dial) ----
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new TypeError(`port is not an integer in 1-65535: ${port}`);
    }
    const keyId = ctx.pinned.instanceKeyId;
    if (!KEY_ID_RE.test(keyId)) {
        // Also the URL-injection guard: the key_id is interpolated into
        // the request URL, so a non-conforming value must never reach it.
        throw new TypeError('ctx.pinned.instanceKeyId is not 16 lowercase hex chars (spec:520)');
    }
    const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const transport = ctx.transport ?? defaultTransport;
    // ---- the fresh single-use nonce for THIS attempt ----
    const nonce = generateNonce();
    // Exact param order per the §12 vector-filled request (spec:1074-1081):
    // nonce first, then key_id. Built by interpolation so the order is
    // guaranteed (both values are grammar-checked lowercase hex — no
    // encoding surprises).
    const url = `https://127.0.0.1:${port}/mg-satellite/identity` +
        `?nonce=${nonce}&key_id=${keyId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
        try {
            response = await transport(url, {
                method: 'GET',
                ...SATELLITE_FETCH_PROFILE,
                signal: controller.signal,
            });
        }
        catch {
            // ANY pre-response failure — fetch throw, TLS failure, missing
            // CORS, LNA denial, or the O4 timeout aborting the signal — is
            // the ONE pre-response state (review O3, §6): UNREACHABLE.
            // Never a verification failure, never an alarm.
            return { present: false, kind: 'unreachable' };
        }
    }
    finally {
        clearTimeout(timer);
    }
    // ---- a response exists: distinct outcomes apply (§6) ----
    if (response.status !== 200) {
        // The wire gates answer 400 (nonce) / 404 (key_id, host, origin) —
        // ANY non-200 is not MemoGarden at this port (indistinguishable
        // from an unknown path by design, spec:519-527).
        return {
            present: true,
            kind: 'not-a-satellite',
            reason: `HTTP ${response.status}`,
        };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.startsWith('application/json')) {
        // spec:528-530 — success is 200 + application/json (MAY enforce;
        // we do). Wrong shape → not-a-satellite.
        return {
            present: true,
            kind: 'not-a-satellite',
            reason: `content-type is not application/json: ${contentType || '(none)'}`,
        };
    }
    let bodyText;
    try {
        bodyText = await response.text();
    }
    catch {
        // Body read failed after headers (network cut mid-body): no
        // complete response arrived → UNREACHABLE (see docstring).
        return { present: false, kind: 'unreachable' };
    }
    let parsed;
    try {
        parsed = JSON.parse(bodyText);
    }
    catch {
        return {
            present: true,
            kind: 'not-a-satellite',
            reason: '200 body is not valid JSON',
        };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
            present: true,
            kind: 'not-a-satellite',
            reason: '200 body is not a JSON object',
        };
    }
    // ---- §7 verification, steps 1-5 + A8 (Slice A owns the order) ----
    const outcome = await verifyIdentityDocument(parsed, {
        pinnedInstancePubkeyB64: ctx.pinned.instancePubkeyB64,
        pinnedInstanceId: ctx.pinned.instanceId,
        dialledPort: port,
        clientNonce: nonce, // THIS attempt's nonce — never a stored one
    });
    if (outcome.recognized) {
        const lastSeen = ctx.lastSeenKeyIdsByPort?.get(port);
        const changedKeyValidChain = lastSeen !== undefined && lastSeen !== outcome.doc.key_id;
        return {
            present: true,
            kind: 'recognized',
            doc: outcome.doc,
            degraded: outcome.degraded,
            changedKeyValidChain,
        };
    }
    const step = outcome.step;
    switch (outcome.outcome) {
        case 'wrong-instance':
            return { present: true, kind: 'wrong-instance', step, reason: outcome.reason };
        case 'bad-signature':
            return { present: true, kind: 'bad-signature', step, reason: outcome.reason };
        case 'not-a-satellite':
            return {
                present: true,
                kind: 'not-a-satellite',
                step,
                reason: outcome.reason,
            };
    }
}
