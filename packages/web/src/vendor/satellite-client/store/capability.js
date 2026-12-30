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
import { extPolicyCheck, isValidTimestamp, isValidUuid, strictBase64Decode } from '../protocol/grammars';
import { sha256Hex } from '../protocol/hash';
import { defaultTransport, loadPin, saveCapability, savePin, } from './storage';
/** Wire proto constant of the capability document (spec:395). */
const CAPABILITY_PROTO = 'mg-satellite-capability-1';
/**
 * v1 scopes vocabulary, ordered (recon:629-631;
 * `api/instance_identity.py:82` `CAPABILITY_SCOPES_V1`).
 */
export const CAPABILITY_SCOPES_V1 = 'read,outbox';
const PARTICIPANT_GRAMMAR = /^[a-z][a-z0-9-]*$/;
const SCOPES_GRAMMAR = /^[a-z]+(,[a-z]+)*$/;
/** Typed mint failure (403 codes keep their exact wire spelling). */
export class CapabilityMintError extends Error {
    kind;
    status;
    serverCode;
    constructor(kind, message, opts) {
        super(message);
        this.name = 'CapabilityMintError';
        this.kind = kind;
        this.status = opts?.status;
        this.serverCode = opts?.serverCode;
    }
}
const WIRE_CODE_SESSION_ONLY = 'satellite_capability_session_only';
const WIRE_CODE_ORIGIN_BINDING = 'satellite_capability_origin_binding';
/** Best-effort `{"error": "<code>"}` reader for error bodies. */
async function readErrorCode(res) {
    try {
        const body = await res.json();
        if (typeof body === 'object' &&
            body !== null &&
            !Array.isArray(body) &&
            typeof body['error'] === 'string') {
            return body['error'];
        }
    }
    catch {
        // non-JSON error body — code stays unknown, message carries the status
    }
    return undefined;
}
/**
 * Light validation of a minted capability document (impl-spec §1.3).
 * Throws `CapabilityMintError` (kind 'invalid-document') on ANY
 * failure; returns the wire-typed document otherwise.
 */
export function validateCapabilityDocument(raw) {
    const fail = (why) => {
        throw new CapabilityMintError('invalid-document', `minted capability document rejected: ${why}`);
    };
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        fail('not a JSON object');
    }
    const d = raw;
    if (d['proto'] !== CAPABILITY_PROTO) {
        fail(`proto must be "${CAPABILITY_PROTO}"`);
    }
    if (typeof d['instance_id'] !== 'string' || !isValidUuid(d['instance_id'])) {
        fail('instance_id fails the §3 UUID grammar');
    }
    if (typeof d['participant'] !== 'string' ||
        !PARTICIPANT_GRAMMAR.test(d['participant'])) {
        fail('participant fails the §5 grammar ^[a-z][a-z0-9-]*$');
    }
    if (typeof d['scopes'] !== 'string' || !SCOPES_GRAMMAR.test(d['scopes'])) {
        fail('scopes fail the §5 grammar ^[a-z]+(,[a-z]+)*$');
    }
    const vocabulary = CAPABILITY_SCOPES_V1.split(',');
    const scopes = d['scopes'].split(',');
    for (const scope of scopes) {
        if (!vocabulary.includes(scope)) {
            fail(`scope "${scope}" is outside the v1 vocabulary (${CAPABILITY_SCOPES_V1})`);
        }
    }
    for (const field of ['issued_at', 'expires_at']) {
        const value = d[field];
        if (typeof value !== 'string' || !isValidTimestamp(value)) {
            fail(`${field} fails the §3 timestamp grammar`);
        }
    }
    const ext = d['ext'];
    if (typeof ext !== 'string') {
        fail('ext must be the ext JSON STRING (not a parsed object)');
    }
    else {
        const policy = extPolicyCheck(ext);
        if (!policy.ok)
            fail(`ext policy: ${policy.reason}`);
    }
    const pubkey = d['instance_pubkey'];
    if (typeof pubkey !== 'string' ||
        pubkey.length !== 44 ||
        strictBase64Decode(pubkey) === null) {
        fail('instance_pubkey is not a 44-char strict base64 Ed25519 key');
    }
    const sig = d['sig'];
    if (typeof sig !== 'string' ||
        sig.length !== 88 ||
        strictBase64Decode(sig) === null) {
        fail('sig is not an 88-char strict base64 Ed25519 signature');
    }
    // Unknown extra fields: ignored (spec:543-545 posture).
    return raw;
}
/**
 * Derive the instance key_id (spec:184): first 16 lowercase hex chars
 * of sha256 over the RAW pubkey bytes. Throws TypeError on a
 * non-strict-base64 key (caller bug — validated documents cannot hit
 * this).
 */
export async function deriveInstanceKeyId(instancePubkeyB64) {
    const bytes = strictBase64Decode(instancePubkeyB64);
    if (bytes === null) {
        throw new TypeError('instance_pubkey is not strict base64');
    }
    return (await sha256Hex(bytes)).slice(0, 16);
}
/**
 * Mint a capability from the core and run the pin lifecycle.
 * Persisted on success: the pin row (new or rotated) and the
 * capability row. See the module docstring for the lane profile and
 * the normative pin lifecycle.
 */
export async function mintCapability(opts) {
    const transport = opts.transport ?? defaultTransport();
    let res;
    try {
        res = await transport(opts.mintUrl, {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/json',
                'X-MG-CSRF': opts.csrfToken,
            },
            body: '{}',
        });
    }
    catch (cause) {
        throw new CapabilityMintError('network', `mint request failed before a response arrived: ${String(cause)}`);
    }
    if (res.status !== 200) {
        const code = await readErrorCode(res);
        if (res.status === 403 && code === WIRE_CODE_SESSION_ONLY) {
            throw new CapabilityMintError('session-only', 'mint refused: satellite_capability_session_only (HTTP 403) — the core lane requires the BFF session (mg_app_session); JWT/API-key lanes are rejected', { status: 403, serverCode: code });
        }
        if (res.status === 403 && code === WIRE_CODE_ORIGIN_BINDING) {
            throw new CapabilityMintError('origin-binding', 'mint refused: satellite_capability_origin_binding (HTTP 403) — the Referer must name an /apps/<slug>/ page on the platform origin', { status: 403, serverCode: code });
        }
        throw new CapabilityMintError('http', `mint returned HTTP ${res.status}${code ? ` (${code})` : ''}`, { status: res.status, serverCode: code });
    }
    let raw;
    try {
        raw = await res.json();
    }
    catch {
        throw new CapabilityMintError('invalid-document', 'mint 200 body is not valid JSON', { status: 200 });
    }
    const doc = validateCapabilityDocument(raw);
    const instanceKeyId = await deriveInstanceKeyId(doc.instance_pubkey);
    const stored = await loadPin();
    let pin;
    let rotated;
    if (stored === null) {
        // First mint: the doc over the verified core lane IS the pin
        // source (impl-spec §1.3).
        pin = {
            instanceId: doc.instance_id,
            instancePubkeyB64: doc.instance_pubkey,
            instanceKeyId,
            lastSeenKeyIdsByPort: {},
        };
        rotated = false;
    }
    else if (stored.instanceId !== doc.instance_id ||
        stored.instancePubkeyB64 !== doc.instance_pubkey) {
        // Core-side rotation: re-pin from CORE evidence — the only
        // legitimate re-pin source (spec:645-653). lastSeenKeyIdsByPort is
        // preserved: it maps ports to SATELLITE app key_ids, and any stale
        // mapping re-flags through the changed-key NOTICE on the next
        // handshake rather than being trusted silently.
        pin = {
            instanceId: doc.instance_id,
            instancePubkeyB64: doc.instance_pubkey,
            instanceKeyId,
            lastSeenKeyIdsByPort: stored.lastSeenKeyIdsByPort ?? {},
        };
        rotated = true;
    }
    else {
        pin = { ...stored, lastSeenKeyIdsByPort: stored.lastSeenKeyIdsByPort ?? {} };
        rotated = false;
    }
    await savePin(pin);
    await saveCapability(doc);
    return { doc, rotated, pin };
}
