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
import type { IdentityDocument, VerifyStep } from '../protocol/types';
/**
 * The §7 taxonomy as the outcome of ONE handshake attempt (the
 * `HandshakeResult` the impl-spec §1.2 seam pins for
 * `runHandshake`). `present` distinguishes the pre-response state
 * (nothing answered — review O3's single UNREACHABLE model) from the
 * post-response states (a verdict exists). Failure kinds carry the
 * §7 verification `step` + `reason` when the verdict came from
 * document verification (absent for wire-status verdicts).
 */
export type HandshakeResult = 
/** Any pre-response failure — the satellite is ABSENT (§6, no alarm). */
{
    present: false;
    kind: 'unreachable';
}
/**
 * Any non-200 HTTP response, or a 200 whose body is not a
 * recognition-grade document (wrong content-type, unparseable JSON,
 * non-object JSON, or a step-1/step-4-relay verification failure):
 * not MemoGarden — absent; no alarm. The scan STOPS here (a
 * responding source is information-bearing; scanning onward past a
 * responding non-satellite is the port-fingerprinting behavior the
 * design avoids).
 */
 | {
    present: true;
    kind: 'not-a-satellite';
    step?: VerifyStep;
    reason?: string;
}
/** Anchor/instance mismatch — "satellite unrecognized" ONLY; no alarm. */
 | {
    present: true;
    kind: 'wrong-instance';
    step: VerifyStep;
    reason: string;
}
/** Signature failure under the right instance — ALARM (dedup below). */
 | {
    present: true;
    kind: 'bad-signature';
    step: VerifyStep;
    reason: string;
}
/** Steps 1-5 passed. `changedKeyValidChain` = the NOTICE row (spec:669). */
 | {
    present: true;
    kind: 'recognized';
    doc: IdentityDocument;
    degraded: boolean;
    changedKeyValidChain: boolean;
};
/** The `kind` discriminant of `HandshakeResult`. */
export type SatelliteOutcomeKind = HandshakeResult['kind'];
/**
 * How a surface should CLASSIFY an outcome (the taxonomy's Surface
 * column). `absent` covers unreachable + not-a-satellite (both surface
 * as the satellite being absent); `unrecognized` is the wrong-instance
 * wording; `alarm` is the immediate-user-attention row; `recognized`
 * is the healthy state (flags carried alongside).
 */
export type SurfaceClass = 'absent' | 'unrecognized' | 'alarm' | 'recognized';
/** The taxonomy verdict `describeOutcome` hands to a surface. */
export interface OutcomeDescription {
    kind: SatelliteOutcomeKind;
    surface: SurfaceClass;
    /** True ONLY for the bad-signature row (surface immediately, deduped). */
    alarm: boolean;
    /** True for the changed-key NOTICE row (spec:669) — not an alarm. */
    notice: boolean;
    /** True for the DEGRADED indicator (A8 lapsed attestation). */
    degraded: boolean;
    /** The §7 surface wording for the row. */
    label: string;
}
/** The §7 NOTICE wording (spec:669), verbatim. */
export declare const CHANGED_KEY_NOTICE = "NOTICE: satellite key changed \u2014 reinstall or rotation?";
/**
 * Map a handshake outcome to its taxonomy row for surfaces. Pure —
 * it never mutates the ALARM dedup set (a surface calls
 * `markAlarmed` itself AFTER it actually displays an alarm, so a
 * surface that never renders never suppresses a later alarm).
 */
export declare function describeOutcome(o: HandshakeResult): OutcomeDescription;
/** Record that the (port, key_id) alarm has been surfaced this session. */
export declare function markAlarmed(port: number, keyId: string): void;
/** Has the (port, key_id) alarm already been surfaced this session? */
export declare function isAlarmed(port: number, keyId: string): boolean;
