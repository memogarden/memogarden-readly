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
import { isValidPortString } from '../protocol/grammars';
/** The exact fragment key (spec:473-474). Case-sensitive, exact. */
const SAT_PORT_KEY = 'sat-port';
/**
 * Parse the `sat-port` fragment key out of a location hash string.
 * Accepts the exact key `sat-port` among the fragment's `key=value`
 * params (first occurrence wins); the value must pass the port
 * grammar (decimal 1-65535, no leading zero — §3 wire rule). Anything
 * else — absent key, malformed value, out-of-range, uppercase key —
 * returns null. Pure; never touches `location`.
 */
export function parseSatPortFragment(hash) {
    if (typeof hash !== 'string')
        return null;
    const raw = hash.startsWith('#') ? hash.slice(1) : hash;
    if (raw === '')
        return null;
    for (const part of raw.split('&')) {
        const eq = part.indexOf('=');
        if (eq === -1)
            continue;
        const key = part.slice(0, eq);
        if (key !== SAT_PORT_KEY)
            continue;
        const value = part.slice(eq + 1);
        return isValidPortString(value) ? Number(value) : null;
    }
    return null;
}
/**
 * Drop ONLY the `sat-port` fragment key from the current URL via
 * `history.replaceState` (no navigation, no history entry), preserving
 * any other fragment content. Caller invokes after a SUCCESSFUL
 * handshake (spec:475-477). No-op when there is nothing to drop or
 * when no `location`/`history` exists (non-browser context — e.g.
 * tests or a service worker without a page URL). The malformed or
 * valid value is dropped alike: the key itself is consumed once read.
 */
export function dropSatPortFragment() {
    const loc = globalThis.location;
    const hist = globalThis.history;
    if (loc === undefined || hist === undefined)
        return;
    const hash = loc.hash;
    if (!hash.includes(SAT_PORT_KEY))
        return;
    const params = hash
        .replace(/^#/, '')
        .split('&')
        .filter((part) => {
        const eq = part.indexOf('=');
        return !(eq !== -1 && part.slice(0, eq) === SAT_PORT_KEY);
    });
    const newHash = params.length > 0 ? `#${params.join('&')}` : '';
    hist.replaceState(null, '', loc.pathname + loc.search + newHash);
}
