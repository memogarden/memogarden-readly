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
import type { CapabilityDocument, IdentityDocument, InstancePin } from './protocol/types';
import { type StoredCapability, type StoredPin, type Transport } from './store/storage';
import { type MintResult } from './store/capability';
import { type DrainRecord, type EnqueueOutcome, type FlushOutcome, type TypedDrainState } from './store/outbox';
/** Arguments for the facade's discover verb (pass-through to B). */
export interface FacadeDiscoverArgs {
    /** Candidate port from a `#sat-port=` fragment (B's first candidate). */
    fragmentPort?: number | null;
    /** Candidate port the caller persisted (B's second candidate). */
    storedPort?: number | null;
    /** Per-attempt client timeout (B default: 5000 ms, review O4). */
    timeoutMs?: number;
}
/**
 * Structural view of B's DiscoveryResult, trimmed to what the facade
 * plumbs (perCandidate stays B-internal). Kept structural so the
 * real Slice B return type assigns directly once merged.
 */
export interface FacadeDiscoveryResult {
    recognized: boolean;
    port?: number;
    doc?: IdentityDocument;
    degraded?: boolean;
    changedKeyValidChain?: boolean;
}
/**
 * Injectable discovery function (impl-spec §1.2 `discoverSatellite`
 * signature, as seen from the facade). Default once B merges:
 * `src/client/discovery`'s `discoverSatellite`.
 */
export type DiscoverFn = (args: {
    pinned: InstancePin;
    fragmentPort?: number | null;
    storedPort?: number | null;
    lastSeenKeyIdsByPort?: Record<string, string>;
    timeoutMs?: number;
}) => Promise<FacadeDiscoveryResult>;
export interface SatelliteClientOpts {
    /** Injectable discovery; default (post-Slice-B-merge) discoverSatellite. */
    discoveryFn?: DiscoverFn;
    /** Default CSRF token for mint (per-call override wins). */
    csrfToken?: string;
    /** Default mint URL; the recon'd core-lane route (recon:594-597). */
    mintUrl?: string;
    /** Shared default transport for every verb (tests, wrappers). */
    transport?: Transport;
}
export type FacadeErrorKind = 'unpinned' | 'discovery-unavailable' | 'csrf-required' | 'no-capability' | 'satellite-origin-required';
/** Typed facade precondition failure. */
export declare class FacadeError extends Error {
    readonly kind: FacadeErrorKind;
    constructor(kind: FacadeErrorKind, message: string);
}
/** Verb options that extend the client-level defaults per call. */
export interface FacadeMintOpts {
    mintUrl?: string;
    csrfToken?: string;
    transport?: Transport;
}
export interface FacadeFlushOpts {
    /** Satellite origin from the recognized handshake (e.g. `https://127.0.0.1:7401`). */
    satelliteOrigin?: string;
    /** Path override; default `/mg-satellite/outbox` (impl:608). */
    outboxPath?: string;
    batchSize?: number;
    /** Capability override; default = the STORED capability doc. */
    capabilityDoc?: CapabilityDocument;
    transport?: Transport;
}
export interface FacadeDrainStateOpts {
    satelliteOrigin?: string;
    /** Path override; default `/mg-satellite/drain-state` (impl:606). */
    drainStatePath?: string;
    capabilityDoc?: CapabilityDocument;
    transport?: Transport;
}
/** Store-backed status snapshot for PWA surfaces. */
export interface FacadeStatus {
    pin: StoredPin | null;
    capability: StoredCapability | null;
    pendingOutbox: number;
}
/** The PWA-facing client object (impl-spec §4 item 4). */
export interface SatelliteClient {
    discover(args?: FacadeDiscoverArgs): Promise<FacadeDiscoveryResult>;
    mint(opts?: FacadeMintOpts): Promise<MintResult>;
    enqueue(records: DrainRecord[]): Promise<EnqueueOutcome>;
    flush(opts?: FacadeFlushOpts): Promise<FlushOutcome>;
    drainState(opts?: FacadeDrainStateOpts): Promise<TypedDrainState>;
    status(): Promise<FacadeStatus>;
}
/**
 * Compose the satellite client. See the module docstring for the
 * composition story (A+C here; B's discovery injectable until merge).
 */
export declare function createSatelliteClient(opts?: SatelliteClientOpts): SatelliteClient;
