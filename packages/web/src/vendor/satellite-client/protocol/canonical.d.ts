/**
 * Canonical string builders (governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`
 * spec:205-231). Canonical strings are EXACT ASCII with `:`
 * separators — byte-for-byte (§12's vectors lock them).
 *
 * Verifiers MUST REBUILD canonical strings from the document's
 * parsed STRING fields exactly as constructed here — NEVER by
 * splitting a string on colons (RFC 3339 timestamps contain colons;
 * split-parsing is the classic malleability mistake, spec:243-248).
 * Rebuild uses the parsed string values exactly — never re-serialized
 * dates or numbers.
 *
 * `ext_hash` = lowercase hex sha256 of the ext STRING VALUE bytes
 * (spec:225-229) — compute it with `sha256Hex(extString)`.
 */
export interface AttestationStringFields {
    instanceId: string;
    appPubkeyB64: string;
    issuedAt: string;
    expiresAt: string;
    extHash: string;
}
/**
 * `mg-satellite-attestation-v2:<instance_id>:satellite:<app_pubkey_b64>:<issued_at>:<expires_at>:<ext_hash>`
 * (spec:218-219). The `satellite` role segment is a fixed literal.
 */
export declare function buildAttestationString(f: AttestationStringFields): string;
export interface ProofStringFields {
    nonceHex: string;
    instanceId: string;
    port: string;
    attestationHash: string;
    extHash: string;
}
/**
 * `mg-satellite-proof-v2:<nonce_hex>:<instance_id>:<port>:<attestation_hash>:<ext_hash>`
 * (spec:220-221). Transcript-bound (review C3): the verifier builds
 * this with the CLIENT's nonce — never `proof.nonce`, which is an
 * informational echo (spec:619-627). `attestation_hash` = sha256 of
 * the exact attestation canonical string.
 */
export declare function buildProofString(f: ProofStringFields): string;
export interface CapabilityStringFields {
    instanceId: string;
    participant: string;
    scopes: string;
    issuedAt: string;
    expiresAt: string;
    extHash: string;
}
/**
 * `mg-satellite-capability-v1:<instance_id>:<participant>:<scopes>:<issued_at>:<expires_at>:<ext_hash>`
 * (spec:222-223, review O1). Signed by the INSTANCE identity key;
 * the satellite verifies offline (§5).
 */
export declare function buildCapabilityString(f: CapabilityStringFields): string;
