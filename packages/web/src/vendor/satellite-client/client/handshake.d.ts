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
import type { InstancePin } from '../protocol/types';
import type { HandshakeResult } from './taxonomy';
/**
 * The injectable wire seam: any async function with `fetch`'s
 * signature. Defaults to global `fetch`. Tests inject a mock
 * transport that returns synthetic Responses or throws — this is how
 * the §12 wire-gate vectors (uppercase-nonce 400, wrong-key-id 404,
 * gate-order 404, wrong-host/wrong-origin) are exercised without a
 * live satellite (impl-spec §3 item 2).
 */
export type SatelliteTransport = (url: string, init: RequestInit) => Promise<Response>;
/** Context for `runHandshake` (impl-spec §1.2, normative shape). */
export interface HandshakeContext {
    /** The PWA-side trust anchor (per origin). */
    pinned: InstancePin;
    /**
     * Optional per-port last-seen app `key_id` map (from the pin store,
     * Slice C). When THIS port has an entry that differs from the
     * recognized document's `key_id`, the result carries
     * `changedKeyValidChain: true` (NOTICE row, spec:669). The caller
     * updates the stored entry after a recognition — the lib never
     * persists anything.
     */
    lastSeenKeyIdsByPort?: Map<number, string>;
    /**
     * Client timeout in ms (O4). `provisional(2026-12-28):` defaults to
     * `DEFAULT_TIMEOUT_MS` (5000); a timed-out fetch is UNREACHABLE.
     */
    timeoutMs?: number;
    /** Injectable transport; defaults to global `fetch`. */
    transport?: SatelliteTransport;
}
/**
 * A fresh single-use nonce: 24 crypto-random bytes → 48 lowercase
 * hex chars (§12's nonce_a shape; grammar 32-128 lowercase hex,
 * spec:193-198). Called fresh for EVERY handshake attempt; never
 * reused across attempts (single-use, §8).
 */
export declare function generateNonce(): string;
/**
 * Run one §7 handshake attempt against `port`. See the module
 * docstring for the normative behavior and outcome mapping. Exactly
 * one dial per call; the caller decides fall-through (use
 * `discoverSatellite` for the pinned candidate-order scan).
 */
export declare function runHandshake(port: number, ctx: HandshakeContext): Promise<HandshakeResult>;
