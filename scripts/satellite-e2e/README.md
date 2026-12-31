# Satellite E2E rig (desktop half)

Drives the readly PWA's MG-satellite lane end-to-end in a real desktop
browser (impl-spec phase3 §5.b item 4; the desktop half of §5.d — the
phone pass is parent-owned). ONE node process, TWO servers:

- **Page server** `http://localhost:<PAGE_PORT>` (default 8746) — serves
  the BUILT readly dist at `/apps/readly/` (`APP_BASE`, `src/lib/base.ts`)
  plus the same-origin core-lane stubs:
  - `POST /mg/satellite-capability` — returns a REAL capability document,
    signed LIVE by the §12 vector instance seed through the vendored lib's
    canonical builder (seed → Ed25519 key via the RFC 8410 PKCS8 prefix
    wrapper, the lib's own test-helper pattern). Requires the rig's
    `X-MG-CSRF` double-submit echo.
  - `GET /auth/session` — 200 session + sets `mg_app_csrf` (every page
    response ensures the cookie, so `cachedCsrfToken()` finds it).
  - Note: the app's normal `POST /mg` data queries are NOT stubbed — the
    feed sidebar shows its error/empty states; the satellite panel is the
    surface under test.
- **Mock satellite** `https://127.0.0.1:<SAT_PORT>` (default 7401, the
  named provisional default) — §7 identity + §2c outbox/drain-state with
  the §12 VECTOR keys/documents, proof signed over the LIVE nonce +
  dialled port (the lib `test/client/mock.ts` pattern). Gate order
  Host → Origin → key_id → nonce (O8); Origin allowlist = the page origin
  (plus `SAT_ALLOW_ORIGINS` extras); CORS on every response to allowlisted
  origins incl. errors (O16); normative OPTIONS preflight. The outbox /
  drain-state routes verify the capability header OFFLINE (anchor +
  signature over the rebuilt canonical string) — a bad capability 401s
  exactly like production. Cert: self-signed P-256 generated into
  `.scratch/` (gitignored) via openssl on first boot.

## Launch (3 lines)

```
cd <this worktree root>
npm run build -w @readly/web          # skip if packages/web/dist is current
node scripts/satellite-e2e/server.mjs # page on :8746, satellite on :7401
```

### The gate: drive.mjs

`node scripts/satellite-e2e/drive.mjs` (second terminal; rig must be
running) walks the four steps in a REAL system Chrome
(`channel: 'chrome'`, fresh non-persistent context,
`ignoreHTTPSErrors: true` — the self-signed satellite cert makes the
loopback fetch unusable from a context that cannot ignore cert errors,
gate-run finding 3), asserts each step's panel state, saves a screenshot
per step into `.scratch/shots/`, and prints a PASS/FAIL line per step plus
a final GATE PASS/FAIL (exit code). Env: `PAGE_URL`, `HEADLESS=0` to
watch, `SHOTS_DIR`, `PLAYWRIGHT_DIR` (module override; default searches
known local playwright installs — readly itself carries no
browser-automation dependency).

### Cookie priming (gate-run findings 1 + 2)

Every rig response (page document, `/` redirect, session stub, mint
answers incl. 403) ensures the `mg_app_csrf` cookie is present AND equals
the rig's token — a cookie of the same name persisted from the REAL
platform in a reused browser profile is overwritten, not trusted, so it
can never wedge a mint. Consequences:
- A fresh page mints first-click: the document response primes the
  cookie, so no warm-up request is needed.
- A page already open BEFORE the cookie changed may hold a stale JS view
  (the composition reads the live cookie per click, and the SW may serve
  repeat navigations from its precache without a server round-trip): if a
  mint 403s once, the 403 answer itself resets the cookie — click Mint
  again; or fetch `/auth/session` / hard-reload to re-prime.
- drive.mjs is immune (fresh context every run): mint → recognize →
  enqueue → drain-state in order, first click each.

Env overrides: `PAGE_PORT` (8746), `SAT_PORT` (7401; if taken, use a free
port AND open the app with the fragment `#sat-port=<port>` — discovery's
first candidate), `READLY_DIST`, `CAP_TTL_DAYS` (7), `SAT_ALLOW_ORIGINS`.

## The manual steps (fresh origin: Mint FIRST)

The pin arrives over the verified core lane (the mint) — a fresh origin
has no pin, so "Recognize now" honestly reports that until you mint.
Panel: bottom-left `data-testid="satellite-panel"` — click its
`summary` (`satellite-summary`) to open. Every outcome renders as a line;
errors surface verbatim (`satellite-error-line`, role=alert) — no silent
failures.

1. **Mint capability** — button `data-testid="satellite-mint"` →
   `data-testid="satellite-mint-line"`:
   `capability minted — participant readly, expires <YYYY-MM-DDTHH:MM:SSZ>`.
2. **Recognize now** — button `data-testid="satellite-recognize"` →
   `data-testid="satellite-recognize-line"`:
   `RECOGNIZED — 127.0.0.1:<SAT_PORT>` (default SAT_PORT 7401 needs no
   fragment). Degraded/changed-key wording rides the taxonomy labels; a
   first bad-signature tints the summary `Satellite — ALARM: …`.
3. **Enqueue test record** — button `data-testid="satellite-enqueue"` →
   `data-testid="satellite-enqueue-line"`:
   `1 test record queued locally — delivery rides flush` (persists into
   IndexedDB db `memogarden-satellite`, outbox store — durability first).
4. **Flush now** (phase-4 enabler) — button `data-testid="satellite-flush"` →
   `data-testid="satellite-flush-line"`:
   `flush — accepted: 1, remaining: 0` (batches until the local outbox is
   empty; the rig log narrates `outbox accepted 1 record(s)`; entries stay
   queued on any failure — the error line carries the typed cause).
5. **Refresh drain-state** — button `data-testid="satellite-drain"` →
   `data-testid="satellite-drain-line"`:
   `drain-state — pending 1, last drain never` after the flush above (the
   mock never drains, so `degraded_stale` stays false).

Rig log lines (page/satellite) narrate every mint, identity serve, and
outbox/drain-state read — keep them in the E2E transcript.
