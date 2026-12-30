/**
 * The normative CLIENT fetch profile for every satellite fetch (Slice B).
 *
 * Review O17 (governing spec
 * `~/memogarden/plan/satellite_handshake_specification_v0_3.md`,
 * spec:543-549): every satellite fetch carries
 * `credentials: "omit"`, `redirect: "error"`, `cache: "no-store"`.
 * Reasons (spec:546-549): cookies on 127.0.0.1 are NOT port-scoped —
 * any local server's cookies would ride a satellite fetch; redirects
 * must never forward handshake queries outward; identity documents
 * are never cached.
 *
 * This is the OPPOSITE lane from the verified-core mint fetch (Slice
 * C), which uses `credentials: "include"` — do not mix the profiles.
 */
/**
 * The normative satellite fetch profile (O17, spec:543-549). Spread
 * into every RequestInit the lib builds. Exported so surfaces (and
 * tests) can assert the profile rather than re-hard-code it.
 */
export declare const SATELLITE_FETCH_PROFILE: {
    readonly credentials: "omit";
    readonly redirect: "error";
    readonly cache: "no-store";
};
/**
 * The normative client timeout (review O4, spec:550-555).
 * `provisional(2026-12-28):` 5 s default — loopback operations
 * complete in milliseconds; the timeout bounds the frozen-listener
 * hang (§11). A timed-out fetch = UNREACHABLE (§6) — never a
 * verification failure, never an alarm. Exposed as a named, documented
 * parameter (impl-spec §6 constraint 3); override per call with
 * `timeoutMs` (tests override for speed).
 */
export declare const DEFAULT_TIMEOUT_MS = 5000;
