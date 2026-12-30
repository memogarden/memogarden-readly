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
export {};
