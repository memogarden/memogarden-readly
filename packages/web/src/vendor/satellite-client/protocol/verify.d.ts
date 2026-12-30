/**
 * §7 identity-document verification, in §7's exact order (governing
 * spec `~/memogarden/plan/satellite_handshake_specification_v0_3.md`,
 * spec:590-632; step semantics mirrored from the in-repo api
 * reference implementation
 * `memogarden-api/tests/test_satellite_vectors.py:_verify_document`).
 *
 * VERIFICATION RULE (review O13, normative — spec:634-651): the lib
 * verifies Ed25519 signatures with WebCrypto (RFC 8032; canonical-S
 * enforcement is per engine). Mainstream WebCrypto engines accept
 * small-order keys with forged signatures — full strict point
 * validation is UNENFORCEABLE across engines, so PWA-side strict
 * point validation is BEST-EFFORT and the normative closure is
 * CORE-SIDE MINT VALIDATION: core-side mint/pin validation rejects
 * small-order and non-canonical pubkeys (normative, §4), so every
 * pubkey a PWA ever verifies against (the app key via attestation;
 * the instance key via the pin) passed through Core, and the proof
 * string's transcript binding forecloses signature substitution.
 *
 * ANY failure at steps 1–5 means the source is NOT MemoGarden (the
 * recognition rule, spec:590-592); treat per the taxonomy row
 * carried on the outcome. Step 6 (expiry) is NOT a failure — it sets
 * `degraded: true` (A8): recognition never fails on expiry alone.
 *
 * Outcome mapping (documented interpretation, see types.ts):
 *  - step 1 failures (shape/grammar/ext policy, missing proof) →
 *    'not-a-satellite';
 *  - step 4 port mismatch (relay closure) → 'not-a-satellite' (the
 *    §7 taxonomy has no relay row; a document whose proof names a
 *    different socket than the one dialled is not the satellite at
 *    this port — absent, no alarm);
 *  - step 2 anchor mismatch and step 4 instance_id mismatch →
 *    'wrong-instance' (no alarm);
 *  - step 3 / step 5 signature failures → 'bad-signature' (ALARM).
 *
 * Malformed CALLER context (e.g. a pinned key that fails strict
 * decode) throws TypeError — that is a client configuration error,
 * not a wire event, and must not masquerade as a taxonomy outcome.
 */
import type { IdentityDocument, VerifyContext, VerifyOutcome } from './types';
/**
 * Verify an identity document per §7's ordered steps 1–5, then A8's
 * expiry step 6. See the module docstring for the outcome mapping
 * and the O13 verification rule. `doc` is typed as
 * `IdentityDocument` for convenience; every field is runtime-
 * validated at step 1 before use (wire data is untrusted).
 *
 * The returned document on success is the input reference. Unknown
 * extra fields are IGNORED and carry NO weight — they are unsigned;
 * future signed fields arrive inside `ext` (review C6, spec:562-564).
 */
export declare function verifyIdentityDocument(doc: IdentityDocument, ctx: VerifyContext): Promise<VerifyOutcome>;
