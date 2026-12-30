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
import { runHandshake } from './handshake';
/**
 * `provisional(2026-12-28):` the default satellite port (spec:444-448;
 * RFC-019 §10.5 allocated 7400-7409 for memogarden use after an IANA
 * check; the satellite takes :7401, :7400 serves the core). Named,
 * documented parameter — never a buried constant (impl-spec §6
 * constraint 3).
 */
export const DEFAULT_SATELLITE_PORT = 7401;
/** The pinned candidate order: fragment → persisted → default once. */
function buildCandidates(fragmentPort, storedPort) {
    const entries = [
        ['fragment', fragmentPort],
        ['persisted', storedPort],
        ['default', DEFAULT_SATELLITE_PORT],
    ];
    const candidates = [];
    const seen = new Set();
    for (const [source, port] of entries) {
        if (port === null || port === undefined)
            continue; // skip-null
        // Defensive: a candidate must be a valid port before it may dial
        // (the fragment is grammar-checked at parse; the persisted port
        // comes from storage — garbage there is skipped, never dialled).
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            continue;
        if (seen.has(port))
            continue; // dedup — default 7401 tried ONCE
        seen.add(port);
        candidates.push({ port, source });
    }
    return candidates;
}
/**
 * Scan the pinned candidate order, dialing `runHandshake` per
 * candidate, until a response ends the scan or the candidates run
 * out. See the module docstring for the normative scan rule.
 */
export async function discoverSatellite(opts) {
    const candidates = buildCandidates(opts.fragmentPort, opts.storedPort);
    const perCandidate = [];
    const handshakeCtx = {
        pinned: opts.pinned,
        ...(opts.lastSeenKeyIdsByPort !== undefined
            ? { lastSeenKeyIdsByPort: opts.lastSeenKeyIdsByPort }
            : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.transport !== undefined ? { transport: opts.transport } : {}),
    };
    for (const candidate of candidates) {
        const outcome = await runHandshake(candidate.port, handshakeCtx);
        perCandidate.push({ port: candidate.port, source: candidate.source, outcome });
        if (outcome.kind === 'unreachable')
            continue; // fall through ONLY here
        if (outcome.kind === 'recognized') {
            return {
                recognized: true,
                port: candidate.port,
                doc: outcome.doc,
                degraded: outcome.degraded,
                changedKeyValidChain: outcome.changedKeyValidChain,
                perCandidate,
            };
        }
        // ANY other response verdict (not-a-satellite / wrong-instance /
        // bad-signature) ENDS the scan with that verdict — stop-on-response.
        break;
    }
    return { recognized: false, perCandidate };
}
