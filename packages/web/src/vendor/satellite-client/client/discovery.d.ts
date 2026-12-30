/**
 * Discovery (§6): scan the PINNED candidate order for the satellite.
 *
 * Governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`,
 * §6 spec:441-489; candidate order review O18, spec:453-458:
 *  (1) a FRESH fragment port (app-assisted handoff, this launch),
 *  (2) the PERSISTED port (remembered from the last successful
 *      handshake, per origin),
 *  (3) the DEFAULT port 7401 ONCE.
 * De-duplicated, non-null entries only, in order — a candidate equal
 * to an earlier one is skipped (so 7401 is attempted at most once).
 *
 * SCAN RULE (impl-spec §1.2, pinned): fall through to the next
 * candidate ONLY on a pre-response failure (`unreachable`); ANY HTTP
 * response ends the scan with that verdict — a responding source is
 * information-bearing (taxonomy), and scanning onward past a
 * responding non-satellite is the port-fingerprinting behavior the
 * design avoids. All candidates unreachable → `{recognized: false}`
 * with all-absent outcomes: the local posture, NO alarm (§6) — a PWA
 * that has never met a satellite falls back to its normal lanes;
 * absence of a satellite is never a dead end (spec:482-484).
 *
 * Persistence is the CALLER's job (Slice C store + D): a successful
 * handshake is what earns a persisted port; a failed handshake
 * persists nothing (spec:472-477). The full handshake repeats at
 * every recognition point (§8) — nothing here is cached.
 */
import type { IdentityDocument, InstancePin } from '../protocol/types';
import { type SatelliteTransport } from './handshake';
import type { HandshakeResult } from './taxonomy';
/**
 * `provisional(2026-12-28):` the default satellite port (spec:444-448;
 * RFC-019 §10.5 allocated 7400-7409 for memogarden use after an IANA
 * check; the satellite takes :7401, :7400 serves the core). Named,
 * documented parameter — never a buried constant (impl-spec §6
 * constraint 3).
 */
export declare const DEFAULT_SATELLITE_PORT = 7401;
/** Where a candidate port came from (O18's order, tagged per entry). */
export type CandidateSource = 'fragment' | 'persisted' | 'default';
/** One tried candidate and its handshake outcome (in scan order). */
export interface CandidateOutcome {
    port: number;
    source: CandidateSource;
    outcome: HandshakeResult;
}
/** The result of `discoverSatellite` (impl-spec §1.2, normative shape). */
export interface DiscoveryResult {
    /** True iff SOME candidate's handshake reached `recognized`. */
    recognized: boolean;
    /** The port that recognized (present iff `recognized`). */
    port?: number;
    /** The verified identity document (present iff `recognized`). */
    doc?: IdentityDocument;
    /** A8 lapsed-attestation flag, propagated from the handshake. */
    degraded?: boolean;
    /** Changed-key NOTICE flag (spec:669), propagated from the handshake. */
    changedKeyValidChain?: boolean;
    /** Every candidate actually TRIED, in scan order. */
    perCandidate: CandidateOutcome[];
}
/** Options for `discoverSatellite` (impl-spec §1.2, normative shape). */
export interface DiscoveryOptions {
    /** The PWA-side trust anchor (per origin). */
    pinned: InstancePin;
    /** Fresh fragment port from `parseSatPortFragment(location.hash)`, or null. */
    fragmentPort?: number | null;
    /** Persisted port from the pin store, or null. */
    storedPort?: number | null;
    /** Per-port last-seen app key_ids (changed-key NOTICE input). */
    lastSeenKeyIdsByPort?: Map<number, string>;
    /** Client timeout override (O4; tests override for speed). */
    timeoutMs?: number;
    /** Injectable transport; defaults to global `fetch`. */
    transport?: SatelliteTransport;
}
/**
 * Scan the pinned candidate order, dialing `runHandshake` per
 * candidate, until a response ends the scan or the candidates run
 * out. See the module docstring for the normative scan rule.
 */
export declare function discoverSatellite(opts: DiscoveryOptions): Promise<DiscoveryResult>;
