/**
 * Capability mint over the verified core lane (Slice C).
 *
 * `POST /mg/satellite-capability` (recon:594-637 §D1): BFF-session
 * authenticated — session cookie `mg_app_session` + CSRF via the
 * `X-MG-CSRF` header, JSON body `{}`, `credentials: "include"`. This
 * is THE OPPOSITE fetch profile from satellite fetches (impl-spec
 * §1.2 omits credentials on the loopback lane): the core lane REQUIRES
 * the cookie session. Non-session auth lanes fail closed with 403
 * `satellite_capability_session_only`; the participant binding comes
 * from the request's `/apps/<slug>/` Referer — fail-closed 403
 * `satellite_capability_origin_binding` (recon:601-612). Both codes
 * map to typed errors here by their EXACT wire spelling.
 *
 * PIN LIFECYCLE (normative, impl-spec §1.3 + spec:645-653): the
 * minted capability document IS the pin source — it arrives over the
 * VERIFIED CORE LANE, which makes core evidence the only legitimate
 * re-pin source (spec:645-653 re-pin rule; satellite evidence NEVER
 * triggers re-pin). First mint persists
 * `{instanceId, instancePubkeyB64, instanceKeyId}`. A stored pin whose
 * instance_id/pubkey differ from the minted document is a CORE-SIDE
 * ROTATION — update the pin and surface `{rotated: true}`.
 *
 * `instanceKeyId` derivation (spec:184): first 16 LOWERCASE hex chars
 * of sha256 over the RAW pubkey bytes — computed here from the
 * document's `instance_pubkey` (strict-decoded) via Slice A's
 * `sha256Hex`, and mechanically cross-checked in tests against the
 * §12 vector constants (`INSTANCE_PUBKEY_B64` → `7be65783475b3819`).
 *
 * Validation is deliberately LIGHT (impl-spec §1.3): shape + §5
 * grammars (participant `^[a-z][a-z0-9-]*$`; scopes
 * `^[a-z]+(,[a-z]+)*$` with every scope in the v1 vocabulary
 * `read,outbox`; §3 timestamps; ext policy) + base64/pubkey/sig
 * encodings. There is NO expiry check and NO signature verification
 * here: §5 makes expiry a SATELLITE-side hygiene surface (lapsed =
 * degraded, never a lockout, A8), and the satellite re-verifies the
 * signature offline against its held instance pubkey (spec:391-417).
 * Unknown extra document fields are ignored (the §6 posture,
 * spec:543-545).
 */
import type { CapabilityDocument } from '../protocol/types';
import { type StoredPin, type Transport } from './storage';
/**
 * v1 scopes vocabulary, ordered (recon:629-631;
 * `api/instance_identity.py:82` `CAPABILITY_SCOPES_V1`).
 */
export declare const CAPABILITY_SCOPES_V1 = "read,outbox";
/** Parameters for one mint call (impl-spec §1.3). */
export interface MintOpts {
    /** Full mint URL (e.g. the platform origin's `/mg/satellite-capability`). */
    mintUrl: string;
    /** CSRF token sent as the `X-MG-CSRF` header (recon:606-607). */
    csrfToken: string;
    /** Injectable transport; defaults to the platform fetch. */
    transport?: Transport;
}
/** Mint outcome: the validated doc, the pin now held, rotation flag. */
export interface MintResult {
    doc: CapabilityDocument;
    /** True iff a stored pin existed and the minted doc replaced it. */
    rotated: boolean;
    /** The (possibly brand-new or rotated) pin now persisted. */
    pin: StoredPin;
}
export type CapabilityErrorKind = 'session-only' | 'origin-binding' | 'invalid-document' | 'network' | 'http';
/** Typed mint failure (403 codes keep their exact wire spelling). */
export declare class CapabilityMintError extends Error {
    readonly kind: CapabilityErrorKind;
    readonly status?: number;
    readonly serverCode?: string;
    constructor(kind: CapabilityErrorKind, message: string, opts?: {
        status?: number;
        serverCode?: string;
    });
}
/**
 * Light validation of a minted capability document (impl-spec §1.3).
 * Throws `CapabilityMintError` (kind 'invalid-document') on ANY
 * failure; returns the wire-typed document otherwise.
 */
export declare function validateCapabilityDocument(raw: unknown): CapabilityDocument;
/**
 * Derive the instance key_id (spec:184): first 16 lowercase hex chars
 * of sha256 over the RAW pubkey bytes. Throws TypeError on a
 * non-strict-base64 key (caller bug — validated documents cannot hit
 * this).
 */
export declare function deriveInstanceKeyId(instancePubkeyB64: string): Promise<string>;
/**
 * Mint a capability from the core and run the pin lifecycle.
 * Persisted on success: the pin row (new or rotated) and the
 * capability row. See the module docstring for the lane profile and
 * the normative pin lifecycle.
 */
export declare function mintCapability(opts: MintOpts): Promise<MintResult>;
