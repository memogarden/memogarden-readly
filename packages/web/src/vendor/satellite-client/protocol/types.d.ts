/**
 * Wire document types for the MG-satellite lane (Phase 3, Slice A).
 *
 * Shapes are pinned by the governing handshake spec v0.3
 * (`~/memogarden/plan/satellite_handshake_specification_v0_3.md`):
 *  - IdentityDocument  = spec:573-588 (the §7 response document),
 *    cross-checked byte-for-byte against the §12 filled document at
 *    spec:1157-1176.
 *  - CapabilityDocument = spec:394-404 (§5), §12 filled form at
 *    spec:1178-1191.
 *  - DrainStateDocument = phase2 impl spec `2c` (impl:666-675) —
 *    proto value `mg-satellite-drain-state-1` is DEFINED-BY-THAT-SPEC.
 *
 * Document fields keep the WIRE names (snake_case) so a parsed JSON
 * document can be typed directly. `ext` fields are JSON STRINGS (the
 * ext VALUE, not its JSON-escaped transport form), `{}` in v1
 * documents (spec:205-214). These interfaces type what the wire
 * CLAIMS to be — `verifyIdentityDocument` runtime-validates every
 * field before trusting it (the type is a claim, never a guarantee).
 */
/** §7 identity response document (spec:573-588). */
export interface IdentityDocument {
    proto: string;
    instance_id: string;
    role: string;
    app_pubkey: string;
    key_id: string;
    attestation: {
        instance_pubkey: string;
        sig: string;
        issued_at: string;
        expires_at: string;
        ext: string;
    };
    proof: {
        port: string;
        nonce: string;
        sig: string;
        ext: string;
    };
}
/** §5 capability document (spec:394-404). */
export interface CapabilityDocument {
    proto: string;
    instance_id: string;
    participant: string;
    scopes: string;
    issued_at: string;
    expires_at: string;
    ext: string;
    instance_pubkey: string;
    sig: string;
}
/**
 * §5/§2c drain-state document (phase2 impl spec impl:666-675). The
 * PWA surfaces DEGRADED-STALE from `degraded_stale` (visible, never
 * an alarm — spec:429-435).
 */
export interface DrainStateDocument {
    proto: string;
    last_successful_drain_at: string | null;
    pending_count: number;
    error_state: string | null;
    degraded_stale: boolean;
}
/**
 * The PWA-side trust anchor, held per origin (impl-spec §1.1). This
 * is what step 2's anchor match checks against — NEVER the
 * document's own fields (rogue-anchor, spec:547-551 / §12
 * neg/rogue-anchor). Persisted per origin in IndexedDB (Slice C).
 */
export interface InstancePin {
    instanceId: string;
    instancePubkeyB64: string;
    instanceKeyId: string;
}
/** Context for `verifyIdentityDocument` (impl-spec §1.1 verify.ts). */
export interface VerifyContext {
    /** The PINNED instance pubkey (base64, 44 chars) — the anchor. */
    pinnedInstancePubkeyB64: string;
    /** The pinned instance's id — step 4 compares `instance_id`. */
    pinnedInstanceId: string;
    /** The port the PWA actually DIALLED — step 4's relay closure. */
    dialledPort: number;
    /**
     * THIS handshake attempt's nonce — step 5 rebuilds the proof with
     * the CLIENT's nonce, never `proof.nonce` (an informational echo).
     */
    clientNonce: string;
    /**
     * Wall-clock override for the step-6 expiry comparison (epoch ms).
     * Defaults to `Date.now()`; tests pass a fixed value so vector
     * suites stay hermetic long after the §12 fixtures lapse.
     */
    now?: number;
}
/**
 * Failure outcome classes from the §7 taxonomy (spec:659-674):
 *  - 'not-a-satellite' — wrong shape / grammar / ext-policy failure,
 *    or the relay closure (proof.port ≠ dialled port). Absent, no
 *    alarm.
 *  - 'wrong-instance'  — anchor mismatch (step 2) or a document
 *    validly signed by the pinned key naming a DIFFERENT instance_id
 *    (step 4). "Satellite unrecognized" only, no alarm.
 *  - 'bad-signature'   — a signature fails under the right instance
 *    (steps 3/5). ALARM (once per (port, key_id) pair per session).
 */
export type VerifyFailureOutcome = 'not-a-satellite' | 'wrong-instance' | 'bad-signature';
/** §7 verification step that failed (steps 1-5; step 6 never fails). */
export type VerifyStep = 1 | 2 | 3 | 4 | 5;
/**
 * Outcome of `verifyIdentityDocument`:
 *  - recognized → steps 1–5 passed; `degraded` = attestation lapsed
 *    (step 6, A8: expiry is NEVER a failure — hygiene indicator).
 *  - not recognized → the source is NOT MemoGarden; treat per the
 *    taxonomy row for `outcome` (spec:590-592, 659-674).
 */
export type VerifyOutcome = {
    recognized: true;
    degraded: boolean;
    doc: IdentityDocument;
} | {
    recognized: false;
    outcome: VerifyFailureOutcome;
    step: VerifyStep;
    reason: string;
};
