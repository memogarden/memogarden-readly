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
import { extPolicyCheck, isValidNonce, isValidPortString, isValidTimestamp, isValidUuid, strictBase64Decode } from './grammars';
import { sha256Hex } from './hash';
import { buildAttestationString, buildProofString } from './canonical';
/** Document `proto` for v0.3 (bumped from `mg-satellite-2`; spec:250-253). */
const PROTO = 'mg-satellite-3';
const PUBKEY_B64_LEN = 44; // standard base64, WITH padding, of raw 32 bytes
const SIG_B64_LEN = 88; //   standard base64, WITH padding, of 64 bytes
function isRecord(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isString(v) {
    return typeof v === 'string';
}
/**
 * Strict base64 of an EXACT length (44-char pubkeys / 88-char sigs,
 * spec:180-184). Returns the decoded bytes, or null.
 */
function strictB64Len(s, length) {
    if (!isString(s) || s.length !== length)
        return null;
    return strictBase64Decode(s);
}
/**
 * Narrow cast (TS 5.9 DOM lib): BufferSource is typed as an
 * ArrayBuffer-backed view, our API surface uses the default
 * `Uint8Array` (ArrayBufferLike) per the pinned seam. Runtime bytes
 * are identical; the cast documents the narrowing.
 */
function asBufferSource(b) {
    return b;
}
/** Ed25519 verify over raw bytes via WebCrypto (RFC 8032 path). */
async function ed25519Verify(pubkeyRaw, sigRaw, data) {
    const key = await crypto.subtle.importKey('raw', asBufferSource(pubkeyRaw), { name: 'Ed25519' }, false, ['verify']);
    return crypto.subtle.verify({ name: 'Ed25519' }, key, asBufferSource(sigRaw), asBufferSource(data));
}
function fail(outcome, step, reason) {
    return { recognized: false, outcome, step, reason };
}
function bytesEqual(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++)
        if (a[i] !== b[i])
            return false;
    return true;
}
/** Epoch-ms of an exact-form timestamp (already grammar-validated). */
function timestampToEpochMs(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(s);
    if (m === null)
        throw new TypeError(`malformed timestamp: ${s}`);
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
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
export async function verifyIdentityDocument(doc, ctx) {
    // ---- context validation (client-side; throws, never a verdict) ----
    const pinnedRaw = strictBase64Decode(ctx.pinnedInstancePubkeyB64);
    if (pinnedRaw === null || ctx.pinnedInstancePubkeyB64.length !== PUBKEY_B64_LEN) {
        throw new TypeError('ctx.pinnedInstancePubkeyB64 is not a strict 44-char base64 pubkey');
    }
    if (!isValidUuid(ctx.pinnedInstanceId)) {
        throw new TypeError('ctx.pinnedInstanceId is not a canonical lowercase UUID');
    }
    if (!isValidNonce(ctx.clientNonce)) {
        throw new TypeError('ctx.clientNonce violates the nonce grammar (32-128 lowercase hex)');
    }
    if (!Number.isInteger(ctx.dialledPort) || ctx.dialledPort < 1 || ctx.dialledPort > 65535) {
        throw new TypeError('ctx.dialledPort is not an integer in 1-65535');
    }
    const d = doc;
    // ---- step 1: grammar + shape + ext policy (BEFORE any rebuild, C5) ----
    // Wire order mirrors the api reference: proto, instance_id, role,
    // shape, timestamps, strict base64, ext policy (both), port
    // grammar, nonce echo grammar. A document without a `proof` object
    // is not recognition-grade (the nonce-less mode is DELETED,
    // spec:565-569). `key_id` is decorative — MAY be checked or
    // ignored (spec:616-618); we require its presence as a field of
    // the shape but never trust its value.
    if (d.proto !== PROTO) {
        return fail('not-a-satellite', 1, `proto mismatch (expected ${PROTO})`);
    }
    if (!isString(d.instance_id) || !isValidUuid(d.instance_id)) {
        return fail('not-a-satellite', 1, 'instance_id fails the canonical UUID grammar');
    }
    if (d.role !== 'satellite') {
        return fail('not-a-satellite', 1, 'role mismatch (expected "satellite")');
    }
    if (!isString(d.key_id)) {
        return fail('not-a-satellite', 1, 'key_id missing');
    }
    if (!isString(d.app_pubkey)) {
        return fail('not-a-satellite', 1, 'app_pubkey missing');
    }
    if (!isRecord(d.attestation) || !isRecord(d.proof)) {
        return fail('not-a-satellite', 1, 'attestation/proof shape invalid (missing proof = never recognition-grade)');
    }
    const att = d.attestation;
    const proof = d.proof;
    if (!isString(att.instance_pubkey) ||
        !isString(att.sig) ||
        !isString(att.issued_at) ||
        !isString(att.expires_at) ||
        !isString(att.ext)) {
        return fail('not-a-satellite', 1, 'attestation fields missing or non-string');
    }
    if (!isString(proof.port) ||
        !isString(proof.nonce) ||
        !isString(proof.sig) ||
        !isString(proof.ext)) {
        return fail('not-a-satellite', 1, 'proof fields missing or non-string');
    }
    if (!isValidTimestamp(att.issued_at) || !isValidTimestamp(att.expires_at)) {
        return fail('not-a-satellite', 1, 'attestation timestamps not in the exact YYYY-MM-DDTHH:MM:SSZ form');
    }
    if (strictB64Len(d.app_pubkey, PUBKEY_B64_LEN) === null) {
        return fail('not-a-satellite', 1, 'app_pubkey fails strict base64 (44 chars)');
    }
    if (strictB64Len(att.instance_pubkey, PUBKEY_B64_LEN) === null) {
        return fail('not-a-satellite', 1, 'attestation.instance_pubkey fails strict base64 (44 chars)');
    }
    if (strictB64Len(att.sig, SIG_B64_LEN) === null) {
        return fail('not-a-satellite', 1, 'attestation.sig fails strict base64 (88 chars)');
    }
    if (strictB64Len(proof.sig, SIG_B64_LEN) === null) {
        return fail('not-a-satellite', 1, 'proof.sig fails strict base64 (88 chars)');
    }
    for (const [where, ext] of [
        ['attestation.ext', att.ext],
        ['proof.ext', proof.ext],
    ]) {
        const policy = extPolicyCheck(ext);
        if (!policy.ok) {
            return fail('not-a-satellite', 1, `${where}: ${policy.reason}`);
        }
    }
    if (!isValidPortString(proof.port)) {
        return fail('not-a-satellite', 1, 'proof.port is not a valid decimal port string (1-65535, no leading zero)');
    }
    if (!isValidNonce(proof.nonce)) {
        // Informational echo — its VALUE is never trusted, but the
        // grammar is a wire rule (spec:600-602).
        return fail('not-a-satellite', 1, 'proof.nonce echo fails the nonce grammar');
    }
    // ---- step 2: anchor match — the PINNED key, byte-for-byte ----
    // NEVER the document's own field as the anchor (rogue-anchor,
    // spec:603-608; §12 neg/rogue-anchor).
    const attestedInstanceRaw = strictBase64Decode(att.instance_pubkey);
    if (attestedInstanceRaw === null || !bytesEqual(attestedInstanceRaw, pinnedRaw)) {
        return fail('wrong-instance', 2, 'anchor mismatch: attestation.instance_pubkey != pinned instance pubkey');
    }
    // ---- step 3: attestation signature over the REBUILT string ----
    const attestationString = buildAttestationString({
        instanceId: d.instance_id,
        appPubkeyB64: d.app_pubkey,
        issuedAt: att.issued_at,
        expiresAt: att.expires_at,
        extHash: await sha256Hex(att.ext),
    });
    const attSigRaw = strictBase64Decode(att.sig);
    if (attSigRaw === null ||
        !(await ed25519Verify(pinnedRaw, attSigRaw, new TextEncoder().encode(attestationString)))) {
        return fail('bad-signature', 3, 'attestation signature invalid over the rebuilt string');
    }
    // ---- step 4: field sanity — pinned instance_id + dialled port ----
    if (d.instance_id !== ctx.pinnedInstanceId) {
        return fail('wrong-instance', 4, 'instance_id does not equal the pinned instance id');
    }
    if (proof.port !== String(ctx.dialledPort)) {
        // Relay closure (§8): signatures valid but the proof names the
        // satellite's OWN socket, not the one dialled. Mapped to
        // 'not-a-satellite' (absent at this port; no alarm) — see the
        // module docstring.
        return fail('not-a-satellite', 4, `proof.port (${proof.port}) does not equal the dialled port ${ctx.dialledPort} (relay indicator)`);
    }
    // ---- step 5: live proof — the CLIENT's nonce, attested app key ----
    const proofString = buildProofString({
        nonceHex: ctx.clientNonce,
        instanceId: d.instance_id,
        port: proof.port,
        attestationHash: await sha256Hex(attestationString),
        extHash: await sha256Hex(proof.ext),
    });
    const proofSigRaw = strictBase64Decode(proof.sig);
    if (proofSigRaw === null ||
        !(await ed25519Verify(strictBase64Decode(d.app_pubkey), proofSigRaw, new TextEncoder().encode(proofString)))) {
        return fail('bad-signature', 5, 'proof signature invalid (wrong nonce / wrong key / tampered transcript)');
    }
    // The proof.nonce echo is informational (spec:620-623); a
    // mismatch is deliberately NOT load-bearing and is not checked
    // beyond step 1's grammar.
    // ---- step 6: expiry — NOT a failure (A8) ----
    const expiresMs = timestampToEpochMs(att.expires_at);
    const now = ctx.now ?? Date.now();
    const degraded = expiresMs < now;
    return { recognized: true, degraded, doc };
}
