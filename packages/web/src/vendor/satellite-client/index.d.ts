/**
 * memogarden-satellite-client — public entry (Slice A: protocol core).
 * Slices B (src/client) and C (src/store) re-export additively from
 * here; the facade composition lands in Slice C (src/facade.ts).
 */
export * from './protocol/types';
export * from './protocol/grammars';
export * from './protocol/hash';
export * from './protocol/canonical';
export * from './protocol/verify';
export * from './protocol/vectors';
export * from './client/fetchProfile';
export * from './client/taxonomy';
export * from './client/handshake';
export * from './client/discovery';
export * from './client/fragment';
export * from './store/storage';
export * from './store/capability';
export * from './store/outbox';
export * from './store/lna';
export * from './facade';
