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
export declare function sha256Hex(input: Uint8Array | string): Promise<string>;
