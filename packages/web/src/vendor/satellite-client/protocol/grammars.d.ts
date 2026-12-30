/**
 * §3 wire grammars as pure functions (governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`
 * spec:177-204; encodings table impl:709-772). Grammars are WIRE
 * rules, checked BEFORE any canonical-string rebuild (review C5,
 * spec:177-179). All functions take a string and return a boolean
 * (or `Uint8Array | null` for strict base64); no normalization is
 * ever offered — e.g. uppercase hex is REJECTED, never folded
 * (spec:193-198).
 */
/**
 * Nonce grammar: 32–128 LOWERCASE hex chars (16–64 bytes of client
 * entropy), single-use client-side; uppercase hex REJECTED, never
 * normalized (spec:193-198). The bound keeps the signed transcript
 * bounded — the endpoint is a signing oracle for attacker-chosen
 * nonces (review C3).
 */
export declare function isValidNonce(s: string): boolean;
/**
 * Port grammar (inside the proof): a decimal string of digits with
 * NO leading zero, value 1–65535 (review O18; spec:199-201) — taken
 * from the satellite's OWN bound socket, never the Host header.
 */
export declare function isValidPortString(s: string): boolean;
/**
 * Timestamp grammar: exactly `YYYY-MM-DDTHH:MM:SSZ` — an RFC 3339
 * UTC subset, NOT arbitrary offsets (spec:189-192). The FORM is the
 * wire rule (canonical-string rebuild uses the exact bytes); this
 * validator additionally range-checks the components (spec's MAY):
 * month 01-12, day 01-31, hour 00-23, minute/second 00-59. The year
 * stays form-only (4 digits). `issued_at` carries NO not-before
 * semantics in v1 (informational, spec:632).
 */
export declare function isValidTimestamp(s: string): boolean;
/**
 * `instance_id` grammar: canonical LOWERCASE UUID, 8-4-4-4-12
 * (spec:193).
 */
export declare function isValidUuid(s: string): boolean;
/**
 * Strict base64 (review C4; spec:202-204): decode → re-encode →
 * compare. Lenient decoders accept whitespace and non-canonical
 * trailing bits that re-encode differently — so a regex pre-gate
 * (canonical alphabet, canonical `=` padding only, length a
 * multiple of 4) is followed by an exact atob/btoa round-trip
 * comparison. Returns the decoded bytes, or null on ANY failure.
 *
 * Note: this primitive does not enforce field lengths — callers
 * enforce 44 chars for pubkeys and 88 for signatures (spec:180-184).
 */
export declare function strictBase64Decode(s: string): Uint8Array | null;
export type ExtPolicyResult = {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/**
 * Verifier ext policy (normative, review O5; spec:232-241): parse
 * the ext string as JSON — failure to parse, or a non-object (array,
 * null, primitive) → reject. Unknown keys are IGNORED unless marked
 * critical: a `"critical"` array listing any key the verifier does
 * not understand → REJECT. A v1 verifier understands NO ext keys, so
 * ANY non-empty critical list rejects under v1. Unknown
 * non-critical keys → accept and ignore. The ext_hash still protects
 * against stripping/downgrade — any ext change breaks the signature.
 */
export declare function extPolicyCheck(extString: string): ExtPolicyResult;
