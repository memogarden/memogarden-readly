/**
 * Local Network Access permission pattern (Slice C; spec:898-930 §11).
 *
 * The permission name is the GRANULAR `loopback-network`
 * (spec:912-917). The legacy combined name `local-network-access`
 * crashes the renderer on older Chrome versions WHEN QUERIED — so
 * the granular name is queried FIRST and the legacy alias ONLY as a
 * try/catch fallback, never the reverse (renderer-crash precedent).
 * When both queries fail the result is 'unsupported' — callers
 * surface best-effort and never block on the answer.
 *
 * GRANT-FIRST-DRAIN-LATER (normative, spec:918-929): the LNA
 * permission fires only from a foreground document, never from a
 * service worker. The foreground handshake itself — a real
 * IP-literal loopback fetch from a secure context — is the prompt
 * trigger; background drains REQUIRE a previously granted origin.
 * `shouldAttemptBackgroundDrain` is true ONLY for 'granted':
 * ungranted states fail fast and queue for retry after a foreground
 * grant (denial folds into UNREACHABLE in §6's model — the query is
 * what MAY label it, spec:926-928).
 */
export type LnaPermissionState = 'granted' | 'denied' | 'prompt';
/** Query outcome: a permission state, or 'unsupported'. */
export type LnaQueryResult = LnaPermissionState | 'unsupported';
/**
 * Query the LNA permission: granular `loopback-network` first, the
 * legacy `local-network-access` alias only in try/catch fallback,
 * 'unsupported' when both fail (or the Permissions API is absent).
 */
export declare function queryLnaPermission(): Promise<LnaQueryResult>;
/**
 * Background-drain gate (normative, spec:918-929): true ONLY for
 * 'granted'. A service-worker drain without a previously granted
 * origin fails as a network error — fail fast here instead, and let
 * the queue wait for a foreground grant.
 */
export declare function shouldAttemptBackgroundDrain(permissionState: LnaQueryResult): boolean;
