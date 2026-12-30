/**
 * createSatelliteClient — the facade composing the landed layers into
 * the PWA-facing object (impl-spec §4 item 4): {discover, mint,
 * enqueue, flush, drainState, status}. This is the ONLY module a PWA
 * needs to import; the A (protocol) and C (store) layers stay
 * importable directly.
 *
 * SEAM NOTE (Slice C, authored pre-Slice-B-merge): Slice B
 * (src/client — discovery/handshake/taxonomy) lands in a parallel
 * worktree and merges into this branch afterward. The facade
 * therefore takes the discovery function as an INJECTABLE parameter
 * (`opts.discoveryFn`, matching impl-spec §1.2's `discoverSatellite`
 * signature); once B merges, that function is the natural default
 * (src/client/discovery). Until then, `client.discover()` without an
 * injected fn throws a typed FacadeError('discovery-unavailable') —
 * every other verb works.
 *
 * Store-backed plumbing the facade OWNS (impl-spec §1 seam note):
 *  - discover() loads the stored pin and passes it (the pin is the
 *    handshake's step-2 anchor) plus `lastSeenKeyIdsByPort`; a
 *    recognized changed-key result UPDATES the store's last-seen map
 *    (the NOTICE surface itself stays with the calling app).
 *  - flush()/drainState() use the STORED capability document for the
 *    Authorization payload — mint first. Re-minting on every core
 *    contact (spec:379-381) is the caller's cadence; the lib never
 *    silently re-mints.
 */
import { loadCapability, loadPin, savePin, countOutboxEntries, } from './store/storage';
import { mintCapability } from './store/capability';
import { enqueue as enqueueRecords, flushOutbox, readDrainState, } from './store/outbox';
/** Typed facade precondition failure. */
export class FacadeError extends Error {
    kind;
    constructor(kind, message) {
        super(message);
        this.name = 'FacadeError';
        this.kind = kind;
    }
}
function joinUrl(origin, path) {
    const trimmed = origin.endsWith('/') ? origin.slice(0, -1) : origin;
    const suffix = path.startsWith('/') ? path : `/${path}`;
    return `${trimmed}${suffix}`;
}
/**
 * Compose the satellite client. See the module docstring for the
 * composition story (A+C here; B's discovery injectable until merge).
 */
export function createSatelliteClient(opts = {}) {
    return {
        async discover(args) {
            const pin = await loadPin();
            if (pin === null) {
                throw new FacadeError('unpinned', 'no stored pin for this origin — complete a first core-lane mint (client.mint) before any handshake (the pin is the step-2 anchor)');
            }
            if (opts.discoveryFn === undefined) {
                throw new FacadeError('discovery-unavailable', 'no discovery function injected — pass opts.discoveryFn (Slice B discoverSatellite is the natural default once src/client merges)');
            }
            const result = await opts.discoveryFn({
                pinned: pin,
                fragmentPort: args?.fragmentPort ?? null,
                storedPort: args?.storedPort ?? null,
                lastSeenKeyIdsByPort: pin.lastSeenKeyIdsByPort,
                timeoutMs: args?.timeoutMs,
            });
            if (result.recognized &&
                result.changedKeyValidChain === true &&
                typeof result.port === 'number' &&
                result.doc !== undefined) {
                // Store-backed changed-key plumbing (impl-spec §1 seam note):
                // persist the new last-seen key_id for this port; the NOTICE
                // surface decision belongs to the calling app.
                await savePin({
                    ...pin,
                    lastSeenKeyIdsByPort: {
                        ...pin.lastSeenKeyIdsByPort,
                        [String(result.port)]: result.doc.key_id,
                    },
                });
            }
            return result;
        },
        async mint(mintOpts) {
            const csrfToken = mintOpts?.csrfToken ?? opts.csrfToken;
            if (csrfToken === undefined) {
                throw new FacadeError('csrf-required', 'no CSRF token — pass opts.csrfToken at createSatelliteClient or per mint call (the core lane requires the X-MG-CSRF header, recon:606-607)');
            }
            const mintParams = {
                mintUrl: mintOpts?.mintUrl ?? opts.mintUrl ?? '/mg/satellite-capability',
                csrfToken,
            };
            if (mintOpts?.transport !== undefined) {
                mintParams.transport = mintOpts.transport;
            }
            else if (opts.transport !== undefined) {
                mintParams.transport = opts.transport;
            }
            return mintCapability(mintParams);
        },
        enqueue(records) {
            return enqueueRecords(records);
        },
        async flush(flushOpts) {
            const origin = flushOpts?.satelliteOrigin;
            if (origin === undefined) {
                throw new FacadeError('satellite-origin-required', 'no satellite origin — pass the recognized handshake origin (e.g. https://127.0.0.1:7401)');
            }
            let capabilityDoc = flushOpts?.capabilityDoc;
            if (capabilityDoc === undefined) {
                const stored = await loadCapability();
                if (stored === null) {
                    throw new FacadeError('no-capability', 'no stored capability — mint first (client.mint); the lib never silently re-mints');
                }
                capabilityDoc = stored.doc;
            }
            return flushOutbox({
                outboxUrl: joinUrl(origin, flushOpts?.outboxPath ?? '/mg-satellite/outbox'),
                capabilityDoc,
                batchSize: flushOpts?.batchSize,
                transport: flushOpts?.transport ?? opts.transport,
            });
        },
        async drainState(drainOpts) {
            const origin = drainOpts?.satelliteOrigin;
            if (origin === undefined) {
                throw new FacadeError('satellite-origin-required', 'no satellite origin — pass the recognized handshake origin (e.g. https://127.0.0.1:7401)');
            }
            let capabilityDoc = drainOpts?.capabilityDoc;
            if (capabilityDoc === undefined) {
                const stored = await loadCapability();
                if (stored === null) {
                    throw new FacadeError('no-capability', 'no stored capability — mint first (client.mint); the lib never silently re-mints');
                }
                capabilityDoc = stored.doc;
            }
            const transport = drainOpts?.transport ?? opts.transport;
            return readDrainState({
                drainStateUrl: joinUrl(origin, drainOpts?.drainStatePath ?? '/mg-satellite/drain-state'),
                capabilityDoc,
                ...(transport !== undefined ? { transport } : {}),
            });
        },
        async status() {
            const [pin, capability, pendingOutbox] = await Promise.all([
                loadPin(),
                loadCapability(),
                countOutboxEntries('pending'),
            ]);
            return { pin, capability, pendingOutbox };
        },
    };
}
