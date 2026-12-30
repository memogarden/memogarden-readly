/**
 * §12 LOCKED test-vector constants — copied VERBATIM from the
 * governing spec (`~/memogarden/plan/satellite_handshake_specification_v0_3.md`,
 * §12, spec:1009–1192). Cross-checked byte-for-byte against the
 * in-repo api tests
 * (`memogarden-api/tests/test_satellite_vectors.py:54-169` constants;
 * negative values :128-169) — see `test/VECTOR_PROVENANCE.md` for the
 * recorded cross-check result.
 *
 * Generated + machine-verified 2026-12-28 (spec:987-1007): the seeds
 * are PUBLISHED — the signing side is reproducible from them (review
 * D1); the instance_id is SYNTHETIC (review D3); the keys are
 * throwaway and attest nothing.
 *
 * SCOPE: PWA-relevant vectors only. The Mint/CSR-side vectors
 * (pos/mint-*, pos/csr-*, neg/mint-*, neg/csr-*) are REGISTRATION-
 * SIDE (core + satellite app), NOT PWA scope — their §12 check ids
 * are deliberately NOT exercised by this library's tests; the mint
 * constants below are retained purely for provenance/cross-check
 * completeness. Wire-gate vectors (neg/uppercase-nonce,
 * neg/wrong-key-id, neg/gate-order, neg/wrong-host, neg/wrong-origin)
 * need a live wire and are tested in Slice B against a mock
 * transport.
 */
// ---------------------------------------------------------------------------
// Published seeds (spec:1025-1033) — throwaway; signing reproducible
// ---------------------------------------------------------------------------
export const INSTANCE_SEED_HEX = '78fb7961d3f702c4707ab0565c4cf34ffa35e509d3879a5df7678dbd02666433';
export const APP_SEED_HEX = '5ef2c4be3ad2451c1ab5e54fdd88074ec8bc696a2c66044cc492df437f49d0d6';
export const IMPOSTOR_SEED_HEX = '52465b4d094d63432989cdfecb420ddec67c202cc122fc3e703ff82d60f47c2e';
export const ROGUE_SEED_HEX = 'eb01d7af26301129aa3f180356b597b95d34f0d250bd38079fdfe4301fc5de5b';
export const TLS_SEED_HEX = '75439990f79064b34b0f22481728690f1c13cac3200bf826ba885e009d0730d4';
export const NONCE_A_HEX = 'd782f50dba7795488d1c646bcd906c9016a28b0bd7b2a88d';
export const NONCE_B_HEX = 'b1d329b3b190c60c7bd517d95d2865cc5e11d5fc99c05bc6';
// ---------------------------------------------------------------------------
// Keys and scalars (spec:1039-1056)
// ---------------------------------------------------------------------------
export const INSTANCE_ID = 'c80a7982-8a94-479d-ae7f-4d11c188a898';
export const INSTANCE_PUBKEY_B64 = 'tURmL1sGbqGQN9LBC9Iq8q45q4lrKTSchSt1AfGrT34=';
export const INSTANCE_KEY_ID = '7be65783475b3819';
export const APP_PUBKEY_B64 = 'QmOu/x2yLb/6u5SDs6TUemSBGnaXdVXGz4euOBaEfAU=';
export const APP_KEY_ID = '001115f622565cc8';
export const IMPOSTOR_PUBKEY_B64 = 'qoGMDthgiqHsfjZsHRvBy4nxN45uDdP5y8mfYFzgaqU=';
export const ROGUE_PUBKEY_B64 = 'mYXcNBZAm+daCAVHyBdi1xOsIly5udePrUygHWsxNm8=';
export const TLS_SPKI_HASH_HEX = '7759729213f4924bfb46a69e414e45633c13ec8a951e6761a6885591d3d1def4';
export const PORT = '7401';
export const ISSUED_AT = '2026-12-28T00:00:00Z';
export const EXPIRES_AT = '2027-03-28T00:00:00Z';
export const EXT_HASH_HEX = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
export const ATTESTATION_HASH_HEX = 'e7d19de0723bbcf7e880927bd9f0beae9487a8975d49b75a4e98bd2b0d228efe';
export const PARTICIPANT = 'billy';
export const SCOPES = 'read,outbox';
// ---------------------------------------------------------------------------
// Canonical strings (exact ASCII; the vectors lock them) — spec:1062-1065
// ---------------------------------------------------------------------------
export const MINT_STRING = 'mg-satellite-mint-v2:c80a7982-8a94-479d-ae7f-4d11c188a898:QmOu/x2yLb/6u5SDs6TUemSBGnaXdVXGz4euOBaEfAU=:7759729213f4924bfb46a69e414e45633c13ec8a951e6761a6885591d3d1def4:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
export const ATTESTATION_STRING = 'mg-satellite-attestation-v2:c80a7982-8a94-479d-ae7f-4d11c188a898:satellite:QmOu/x2yLb/6u5SDs6TUemSBGnaXdVXGz4euOBaEfAU=:2026-12-28T00:00:00Z:2027-03-28T00:00:00Z:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
export const PROOF_STRING = 'mg-satellite-proof-v2:d782f50dba7795488d1c646bcd906c9016a28b0bd7b2a88d:c80a7982-8a94-479d-ae7f-4d11c188a898:7401:e7d19de0723bbcf7e880927bd9f0beae9487a8975d49b75a4e98bd2b0d228efe:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
export const CAPABILITY_STRING = 'mg-satellite-capability-v1:c80a7982-8a94-479d-ae7f-4d11c188a898:billy:read,outbox:2026-12-28T00:00:00Z:2027-03-28T00:00:00Z:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
// ---------------------------------------------------------------------------
// Signatures (64-byte Ed25519, standard base64 with padding) — spec:1068-1071
// ---------------------------------------------------------------------------
export const MINT_SIG_B64 = 'CaIieqD3//VbINGrt9OtEMA0aVqZkrrLM7RzxGUsWoewxNODdiI677XzldkQSAVIgxFmmYxLeP9dA3Y+plAiCA==';
export const ATTESTATION_SIG_B64 = 'Yra+SfatkTzl4DL33UtBahYYPnslZgHJrKvhQik4EIGT+6cgGZdTVuLque+ckL4Mj6hUL+QUR+np1oIs3IvEBQ==';
export const PROOF_SIG_B64 = 'kq18C+VlAyPHlW87WKIj6HV4Kc/H0+wporHmkEaEZaiu13xkOP9/44nAJdAvG3x8IWw1GdJSteAfy3yuw/TQAA==';
export const CAPABILITY_SIG_B64 = 'eVXFu8Rla/+OFLNUmD3qq7/SHOBmilyVo70cVj1ZOaOopBBhfQ8hqIKupsQT/a4QPcgoz+K9UoAke83XVIQDCQ==';
// ---------------------------------------------------------------------------
// Vector-filled request URL + authorization header — spec:1077-1080
// ---------------------------------------------------------------------------
export const VECTOR_REQUEST_URL = 'https://127.0.0.1:7401/mg-satellite/identity?nonce=d782f50dba7795488d1c646bcd906c9016a28b0bd7b2a88d&key_id=7be65783475b3819';
export const VECTOR_AUTHORIZATION_HEADER = 'MG-Satellite {"proto":"mg-satellite-capability-1","instance_id":"c80a7982-8a94-479d-ae7f-4d11c188a898","participant":"billy","scopes":"read,outbox","issued_at":"2026-12-28T00:00:00Z","expires_at":"2027-03-28T00:00:00Z","ext":"{}","instance_pubkey":"tURmL1sGbqGQN9LBC9Iq8q45q4lrKTSchSt1AfGrT34=","sig":"eVXFu8Rla/+OFLNUmD3qq7/SHOBmilyVo70cVj1ZOaOopBBhfQ8hqIKupsQT/a4QPcgoz+K9UoAke83XVIQDCQ=="}';
// ---------------------------------------------------------------------------
// Negative-vector table values (exact) — spec:1128-1155
// ---------------------------------------------------------------------------
/** neg/rogue-anchor: rogue key signs the UNCHANGED attestation string. */
export const ROGUE_ATTESTATION_SIG_B64 = 'kvEIFGYn2ssJcCgdE+TcuuKzqkTkQY7t9YWcijCjjW03xWr+FYf89krNSplT0etQBkZBIo74PgiVOUjHMLEqCw==';
/** neg/wrong-nonce: signed over nonce_b; the echo stays nonce_b. */
export const WRONG_NONCE_PROOF_SIG_B64 = 'EPX3W/Q4pbaq7m9SFD2M+/osJXTgvodV0QlJD725K0PenZSB3y3N1ukN7sj6HieIZehFHHhx3De6wxIZEnruDg==';
/** neg/tampered-sig: ATTESTATION_SIG_B64 with the last byte ^ 0x01. */
export const TAMPERED_ATTESTATION_SIG_B64 = 'Yra+SfatkTzl4DL33UtBahYYPnslZgHJrKvhQik4EIGT+6cgGZdTVuLque+ckL4Mj6hUL+QUR+np1oIs3IvEBA==';
/** neg/wrong-key: impostor key signs the proof transcript. */
export const WRONG_KEY_PROOF_SIG_B64 = 'WmY7VsZgUXFcNF1tW+yLu0eH637TDABFTl2hgG5MN4tAsGeNDjW2MDBg94gDnGGTF14B8aA2z6JHbbf567ayDw==';
/** neg/mint-wrong-key: impostor signs the mint v2 string (registration-side). */
export const MINT_WRONG_KEY_SIG_B64 = '5MHSgxAX24DDMDviynL79emIGxK+FdDKmx2l6qeRaacxxvSPhZqLMi9mDhXR6Zpx80usT5Yj8nzriP8I0TFGCA==';
/** neg/capability-wrong-key: impostor signs the capability string. */
export const CAPABILITY_WRONG_KEY_SIG_B64 = 'Yb9S36eNusABSo4TweykMyC8FQUPXxGEoEwzuOXdgK/Mz/TnwxaX0UqsTdi72QicouuY+lMMG+jxAshw8xPPCw==';
/** neg/lenient-base64: lenient decode = same 32 bytes; re-encode differs. */
export const LENIENT_APP_PUBKEY_B64 = 'QmOu/x2yLb/6u5SDs6TUemSBGnaXdVXGz4euOBaEfAV=';
/** neg/wrong-instance-id: attested-but-wrong instance_id (re-signed). */
export const WRONG_INSTANCE_ID = '6ae2e755-806c-4908-a953-f6316210c562';
/** neg/tampered-field: attestation no longer covers this instance_id. */
export const TAMPERED_INSTANCE_ID = '8b573825-1fae-4e28-9031-96171ab90731';
/** neg/mint-small-order: the neutral element encoding (core-side rejection). */
export const SMALL_ORDER_PUBKEY_HEX = '0100000000000000000000000000000000000000000000000000000000000000';
/** neg/csr-wrong-key: impostor TLS SPKI hash (well-formed CSR, wrong key). */
export const IMPOSTOR_TLS_SPKI_HEX = 'f03ecaca980842e26490fe63e223b58d4df2d56c789d400650c30a168b16f6b7';
/** neg/capability-wrong-scope: scopes 'read' only — outbox not granted. */
export const CAPABILITY_WRONG_SCOPE_STRING = 'mg-satellite-capability-v1:c80a7982-8a94-479d-ae7f-4d11c188a898:billy:read:2026-12-28T00:00:00Z:2027-03-28T00:00:00Z:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
/** pos/ext-noncritical ext value (both ext fields; re-signed). */
export const EXT_NONCRITICAL = '{"future_field":"v1"}';
/** neg/ext-critical ext value (both ext fields; re-signed). */
export const EXT_CRITICAL = '{"critical":["future_field"],"future_field":"v1"}';
/** neg/malformed-timestamp value (space, not T). */
export const MALFORMED_TIMESTAMP = '2026-12-28 00:00:00Z';
/** neg/malformed-port value (leading zero). */
export const MALFORMED_PORT = '07401';
/** neg/relay-port value (genuine satellite re-signed on another socket). */
export const RELAY_PORT = '9999';
/** neg/uppercase-nonce value (wire gate — Slice B). */
export const NONCE_A_UPPERCASE = 'D782F50DBA7795488D1C646BCD906C9016A28B0BD7B2A88D';
/** The §12 identity document, exactly what the endpoint serves on 200. */
export const IDENTITY_DOCUMENT_FIXTURE = {
    proto: 'mg-satellite-3',
    instance_id: 'c80a7982-8a94-479d-ae7f-4d11c188a898',
    role: 'satellite',
    app_pubkey: 'QmOu/x2yLb/6u5SDs6TUemSBGnaXdVXGz4euOBaEfAU=',
    key_id: '001115f622565cc8',
    attestation: {
        instance_pubkey: 'tURmL1sGbqGQN9LBC9Iq8q45q4lrKTSchSt1AfGrT34=',
        sig: 'Yra+SfatkTzl4DL33UtBahYYPnslZgHJrKvhQik4EIGT+6cgGZdTVuLque+ckL4Mj6hUL+QUR+np1oIs3IvEBQ==',
        issued_at: '2026-12-28T00:00:00Z',
        expires_at: '2027-03-28T00:00:00Z',
        ext: '{}',
    },
    proof: {
        port: '7401',
        nonce: 'd782f50dba7795488d1c646bcd906c9016a28b0bd7b2a88d',
        sig: 'kq18C+VlAyPHlW87WKIj6HV4Kc/H0+wporHmkEaEZaiu13xkOP9/44nAJdAvG3x8IWw1GdJSteAfy3yuw/TQAA==',
        ext: '{}',
    },
};
/** The §12 capability document, exactly what the Authorization header carries. */
export const CAPABILITY_DOCUMENT_FIXTURE = {
    proto: 'mg-satellite-capability-1',
    instance_id: 'c80a7982-8a94-479d-ae7f-4d11c188a898',
    participant: 'billy',
    scopes: 'read,outbox',
    issued_at: '2026-12-28T00:00:00Z',
    expires_at: '2027-03-28T00:00:00Z',
    ext: '{}',
    instance_pubkey: 'tURmL1sGbqGQN9LBC9Iq8q45q4lrKTSchSt1AfGrT34=',
    sig: 'eVXFu8Rla/+OFLNUmD3qq7/SHOBmilyVo70cVj1ZOaOopBBhfQ8hqIKupsQT/a4QPcgoz+K9UoAke83XVIQDCQ==',
};
