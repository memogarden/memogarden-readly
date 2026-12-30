/**
 * App-assisted handoff via the URL FRAGMENT (§6, spec:472-477).
 *
 * The MG app may launch the browser with the satellite port passed
 * ONCE as a fragment (`...#sat-port=7401`) — a fragment reaches no
 * server, no history sync, no Referer header (never the query). The
 * PWA records the port after a SUCCESSFUL handshake only, and DROPS
 * the fragment from the URL; a failed handshake persists nothing.
 * (Recording is the caller's job — Slice C's store; this module owns
 * parse + drop.)
 */
/**
 * Parse the `sat-port` fragment key out of a location hash string.
 * Accepts the exact key `sat-port` among the fragment's `key=value`
 * params (first occurrence wins); the value must pass the port
 * grammar (decimal 1-65535, no leading zero — §3 wire rule). Anything
 * else — absent key, malformed value, out-of-range, uppercase key —
 * returns null. Pure; never touches `location`.
 */
export declare function parseSatPortFragment(hash: string): number | null;
/**
 * Drop ONLY the `sat-port` fragment key from the current URL via
 * `history.replaceState` (no navigation, no history entry), preserving
 * any other fragment content. Caller invokes after a SUCCESSFUL
 * handshake (spec:475-477). No-op when there is nothing to drop or
 * when no `location`/`history` exists (non-browser context — e.g.
 * tests or a service worker without a page URL). The malformed or
 * valid value is dropped alike: the key itself is consumed once read.
 */
export declare function dropSatPortFragment(): void;
