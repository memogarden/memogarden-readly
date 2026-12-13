# memogarden-readly — readly

RSS reader PWA on [MemoGarden](../) — the first app built with MemoGarden as
its backend. Replaces Feedly: shows unread articles from the MemoGarden RSS
provider's `Entry` facts, marks them read as you open them.

Named for what it does: read-ly. Sibling repo (own git history).

## Architecture (webapp mode)

```
phone/laptop PWA → ONE MemoGarden origin, app surface /apps/readly/
                   (platform :7400 class; this repo's E2E scratch rides 17400)
  browser IS the client — no readly server in the loop:
    POST /mg             data (query / search / factProbe) — session cookie + X-MG-CSRF
    POST /auth/session   BFF login (mg_app_session HttpOnly + mg_app_csrf JS-readable)
    IndexedDB            readly-offline replica — the authoritative read state
```

The repo ships a MemoGarden **app package** (`memogarden.app.yaml` + the
built bundle, assembled by `scripts/package-app.mjs`); the platform serves it
at `/apps/readly/` (client-platform spec §11.2). Read/unread marks are local
commits: they apply to the replica and never leave the device, so they work
with the platform down.

**Until cutover**, the live deployment still runs the old shape: `readly
serve` (packages/server) on 127.0.0.1:7428 behind the tada tunnel + Access,
serving the pre-webapp build. Re-pointing the tunnel and retiring that
server/port/key are operator steps (see Deploy); `packages/server` is kept
until then.

The house pattern stays tada's (`~/ngjunsiang/tada`): self-hosted,
egress-only Cloudflare Tunnel, systemd user units — minus the per-app origin.
Apps are served BY the platform now, and auth is the platform's BFF session,
not an edge wall.

### Workspaces

| Package | Role |
|---|---|
| `packages/web` | the app — Vite + React 19 + TanStack Query 5; direct `/mg` client (`src/lib/api.ts`), IDB offline core (`src/lib/offline.ts`), DOMPurify-sanitized reader |
| `packages/server` | LEGACY — the pre-webapp `readly serve` origin; retires at the operator cutover |
| `memogarden.app.yaml` + `scripts/package-app.mjs` | the installable app package (manifest + built dist) |
| `scripts/e2e-webapp.mjs` + `scripts/e2e-scratch/` | headless browser E2E + its scratch platform harness (the real api app, throwaway data dir, 17400+18600) |

### Read state

**IndexedDB is authoritative** (webapp-mode pilot, per device): the
`readly-offline` database stores every entry row with its `read` flag, and a
mark applies to the replica + store locally. The outbox row is pure crash
insurance — applied and deleted inline — so marks work fully offline. The old
server-side `state.json` retires with :7428.

The identity chain still rules inheritance: rows are keyed by fact uuid, but
the pull inherits read flags across `"<feed xml_url>\n<entry_id>"` — a
re-created fact for an article you already read stays read instead of
resurfacing unread. MemoGarden will eventually record URL visits as facts
(spec §13.2); until read state has that Core schema home, cross-device
read-state sync is PAUSED (each device owns its own flags) and the fact store
stays append-only.

### Why the browser pulls directly

The `/mg` query op has no field projection — every Entry row carries the full
untruncated article body — and a hard 100/page cap, so re-fetching everything
on every pull is a non-starter. The pull is a probe-guarded top-up walk: a
1-row query per fact type (`factProbe`: total + newest uuid, which catches
both additions and supersede-and-replace) detects change cheaply, and only a
moved probe walks pages newest-first under a persisted `realized_at`
high-water mark (stop strictly below it — below-the-mark rows were covered by
the last completed walk). An idle pull costs two 1-row queries and moves zero
article bodies.

## Client surface

Everything the app calls lives in `src/lib/api.ts`; transport is `POST /mg`
on the platform origin:

| Call | Purpose |
|---|---|
| `POST /mg` `op: query` | paged fact queries — newest-`realized_at` first, 100/page, full bodies |
| `POST /mg` `op: search` | content search → fact uuids (kept for parity; the UI searches its replica) |
| `api.factProbe` | 1-row query per type — the cheap change detector |
| `POST/GET /auth/session` | BFF login / whoami probe; 401 ⇒ the in-app login banner, never a redirect |
| CSRF | double-submit: the `mg_app_csrf` cookie echoed in `X-MG-CSRF`; a 403 `csrf_failed` refreshes via `/auth/session` and retries once |

## Develop

```sh
npm install
npm test                 # vitest in both workspaces (packages/server is legacy but still tested)

npm run package:app      # build web + assemble the app package → build/apps/readly
node scripts/package-app.mjs --out <dir>   # package an existing build

# web dev against a SCRATCH platform instance (never a production port):
READLY_DEV_API=http://127.0.0.1:17400 npm run web:dev
# unset READLY_DEV_API = no proxy at all, a bare `vite` stays harmless

# the browser E2E — boots its own scratch platform on 17400 + 18600:
node scripts/e2e-webapp.mjs    # --rebuild forces a fresh web build first
```

`scripts/e2e-webapp.mjs` drives the whole webapp-mode story headless: login +
CSRF, the first two-page walk, local marks (outbox stays empty), twin
inheritance, offline durability across reloads, session rotation + re-login.
It REFUSES to run when either scratch port is busy or the scratch pidfile
points at a foreign process — it never signals anything it did not verify as
the scratch instance (`api_scratch:application` in the cmdline). The harness
(`scripts/e2e-scratch/`) boots the REAL api app from `~/memogarden/
memogarden-api` against a throwaway data dir; unit tests cover the wire
contracts and offline logic without a browser.

## Deploy — operator steps, do at cutover

The app ships as a package; the edge moves, nothing else does:

1. Install the package (`build/apps/readly`) at the platform's apps root;
   verify `/apps/readly/` end to end on the platform origin.
2. Re-point the tada tunnel ingress (readly.ngjunsiang.me → platform
   surface); verify through the edge.
3. Remove the Cloudflare Access app — auth is the platform's BFF session now.
4. Retire `readly.service` (`scripts/systemd/readly.service`), port 7428, and
   the readly agent key (`~/.local/share/memogarden/agents/readly/env`).

## Known limits

- Cross-device read-state sync is paused — IndexedDB is per-device until read
  state has a Core schema home (spec §13.2).
- "Mark all read" covers currently-loaded pages only.
- Publisher revision Notes (feed edits) are ignored.
- No keyboard navigation (j/k), no stars/saved, no push — follow-ups.
