/**
 * The §7 failure taxonomy, TYPED (Slice B).
 *
 * Governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`,
 * taxonomy table spec:659-674. Every handshake/discovery outcome a
 * surface can see is one row of that table (or the RECOGNIZED
 * non-failure state with its DEGRADED / changed-key NOTICE flags):
 *
 *  - Unreachable       — ANY pre-response failure (connection refused,
 *    TLS failure, missing CORS, LNA denial, client timeout). Surface:
 *    absent — local posture; NO alarm (§6).
 *  - Not-a-satellite   — wrong key_id → 404; wrong shape; grammar
 *    failure. Surface: absent (not MemoGarden); no alarm.
 *  - Wrong instance    — anchor mismatch (attestation from a different
 *    instance). Surface: "satellite unrecognized" ONLY; no alarm.
 *  - Bad signature     — signature fails under the right instance.
 *    Surface: ALARM — once per (port, key_id) pair per session
 *    (spec:672-674), never auto-recover, never auto-re-pin.
 *  - Recognized        — steps 1-5 passed. Flags: `degraded` (lapsed
 *    attestation under an otherwise-valid chain, A8 — RECOGNIZED +
 *    DEGRADED indicator, no alarm) and `changedKeyValidChain` (a
 *    previously recognized (port, key_id) now presents a DIFFERENT
 *    key and steps 1-5 pass under it — NOTICE "satellite key changed
 *    — reinstall or rotation?"; NOT an alarm, spec:669 NOTICE row).
 *
 * Degraded-stale (drain-state, spec:667) is Slice C's surface; it
 * does not appear in handshake outcomes.
 *
 * RE-PIN RULE (normative, spec:645-653): satellite-side evidence
 * NEVER prompts a re-pin — re-pin flows start ONLY from the verified
 * core lane. This library offers no re-pin path; wrong-instance
 * surfaces ONLY as "satellite unrecognized".
 */
/** The §7 NOTICE wording (spec:669), verbatim. */
export const CHANGED_KEY_NOTICE = 'NOTICE: satellite key changed — reinstall or rotation?';
/**
 * Map a handshake outcome to its taxonomy row for surfaces. Pure —
 * it never mutates the ALARM dedup set (a surface calls
 * `markAlarmed` itself AFTER it actually displays an alarm, so a
 * surface that never renders never suppresses a later alarm).
 */
export function describeOutcome(o) {
    switch (o.kind) {
        case 'unreachable':
            return {
                kind: o.kind,
                surface: 'absent',
                alarm: false,
                notice: false,
                degraded: false,
                label: 'satellite absent',
            };
        case 'not-a-satellite':
            return {
                kind: o.kind,
                surface: 'absent',
                alarm: false,
                notice: false,
                degraded: false,
                label: 'not MemoGarden — absent',
            };
        case 'wrong-instance':
            return {
                kind: o.kind,
                surface: 'unrecognized',
                alarm: false,
                notice: false,
                degraded: false,
                label: 'satellite unrecognized',
            };
        case 'bad-signature':
            return {
                kind: o.kind,
                surface: 'alarm',
                alarm: true,
                notice: false,
                degraded: false,
                label: 'ALARM: signature verification failed',
            };
        case 'recognized': {
            const label = o.changedKeyValidChain
                ? CHANGED_KEY_NOTICE + (o.degraded ? ' — DEGRADED (lapsed attestation)' : '')
                : o.degraded
                    ? 'RECOGNIZED — DEGRADED (lapsed attestation)'
                    : 'RECOGNIZED';
            return {
                kind: o.kind,
                surface: 'recognized',
                alarm: false,
                notice: o.changedKeyValidChain,
                degraded: o.degraded,
                label,
            };
        }
    }
}
/**
 * ALARM dedup (spec:672-674: "surface to the user immediately (once
 * per (port, key_id) pair per session)"). A session-scoped set of
 * (port, key_id) pairs — module-instance lifetime, which is the
 * honest "session": one per page load in a document, one per service
 * worker instance between restarts. The set is deliberately NOT
 * persisted and NOT exposable beyond these two predicates.
 */
const alarmedPairs = new Set();
function pairKey(port, keyId) {
    return `${port}:${keyId}`;
}
/** Record that the (port, key_id) alarm has been surfaced this session. */
export function markAlarmed(port, keyId) {
    alarmedPairs.add(pairKey(port, keyId));
}
/** Has the (port, key_id) alarm already been surfaced this session? */
export function isAlarmed(port, keyId) {
    return alarmedPairs.has(pairKey(port, keyId));
}
