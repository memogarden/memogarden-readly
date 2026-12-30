/**
 * SHA-256 helper (Slice A). Uses WebCrypto — the same path runs in
 * Node 26 and Chrome 137+ (PWA target).
 */
/**
 * Lowercase-hex SHA-256 of the input. String input is hashed as its
 * UTF-8 bytes. This gives the ext_hash semantics directly:
 * `ext_hash` = sha256 of the ext STRING VALUE bytes — the decoded
 * string itself, NOT its JSON-escaped transport form (ext = "{}" →
 * hash of the 2-byte string "{}", spec:225-229).
 */
export async function sha256Hex(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    // Narrow cast: TS 5.9's DOM lib types BufferSource as an
    // ArrayBuffer-backed view, while our API surface (per the pinned
    // seam) uses the default `Uint8Array` (ArrayBufferLike). Runtime
    // bytes are identical; this cast documents that narrowing.
    const source = bytes;
    const digest = await crypto.subtle.digest('SHA-256', source);
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}
