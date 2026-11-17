# memogarden-readly — readly

RSS reader PWA on [MemoGarden](../) — the first app built with MemoGarden as
its backend. Replaces Feedly: shows unread articles from the MemoGarden RSS
provider's `Entry` facts, marks them read as you open them.

Named for what it does: read-ly. Sibling repo (own git history).

## Architecture

```
phone/laptop PWA → https://readly.ngjunsiang.me (Cloudflare edge + Access SSO)
  → cloudflared tunnel "tada" (ingress rule → 127.0.0.1:7428)
    → readly serve (this repo: static PWA + JSON API, one origin, loopback bind)
       └─ POST http://127.0.0.1:8600/mg  (MemoGarden Semantic API, X-API-Key)
```

The house pattern is tada's (`~/ngjunsiang/tada`): self-hosted single-origin
server, egress-only Cloudflare Tunnel, Access-gated at the edge, systemd user
units, PWA with in-app Access session recovery.

### Workspaces

| Package | Role |
|---|---|
| `packages/server` | `readly serve` — raw `node:http`; static host + JSON API; entry cache over `/mg`; read-state store |
| `packages/web` | PWA UI — Vite + React 19 + TanStack Query 5; DOMPurify-sanitized reader |

### Read state

**App-local by design** (decision 2026-11-18): `~/.local/share/readly/state.json`
maps `"<feed xml_url>\n<entry_id>"` (the platform identity chain) →
`{read, at}`. MemoGarden will eventually record URL visits as facts, subsuming
this file — the key shape is chosen so a future migration can reconcile.
Until then, read state does not pollute the fact store and MemoGarden stays
append-only.

### Why a server-side cache

The `/mg` query op has no metadata filters, no date ranges, and a 100/page
cap, and every row carries the full untruncated article body. `readly serve`
pages all `Entry`/`Subscription` facts into memory (top-up: newest-first,
stops at the first all-known page), serves trimmed list rows, per-entry
bodies on demand, and unread counts joined with the read-state store.

## Endpoints (readly serve)

| Route | Purpose |
|---|---|
| `GET /health` | probe target for sw.js + session watch |
| `GET /api/feeds` | subscriptions + unread/total counts |
| `GET /api/entries` | trimmed rows; `?unread=1&feed=<xml_url>&limit=&offset=` |
| `GET /api/entries/<uuid>` | full row incl. `description` + `content_type` |
| `POST /api/read` / `POST /api/unread` | `{uuids:[...]}`, idempotent |
| `GET /api/search?q=` | MemoGarden content search mapped onto the cache |
| `POST /api/sync` | force cache refresh (also every 5 min) |

## Develop

```sh
npm install
npm run build            # server (tsc) then web (vite)
npm test                 # vitest in both workspaces

# run the server against a live MemoGarden (loopback):
MEMOGARDEN_URL=http://127.0.0.1:8600 \
MEMOGARDEN_API_KEY=mg_sk_agent_... \
node packages/server/dist/bin/readly.js serve --port 7428

# web dev against the running server:
npm run web:dev          # vite proxies /api + /health to 127.0.0.1:7428
```

### Server config

| Env | Default | Meaning |
|---|---|---|
| `MEMOGARDEN_URL` | `http://127.0.0.1:8600` | MemoGarden API base |
| `MEMOGARDEN_API_KEY` | — | agent key (`mg_sk_agent_…`), sent as `X-API-Key` |
| `READLY_DATA_DIR` | `~/.local/share/readly` | state directory |
| `READLY_PORT` / `--port` | `7428` | bind port (always 127.0.0.1) |

## Deploy

Unit sources: `scripts/systemd/readly.service` (canonical copy tracked in
`~/sysinfo/systemd/user/`), installer `scripts/install-systemd-user.sh`.
Key custody: `~/.local/share/memogarden/agents/readly/env` (0600, Tier-1
pattern), wired via `EnvironmentFile=`. Edge: ingress rule in
`~/.cloudflared/config.yml` + `cloudflared tunnel route dns tada
readly.ngjunsiang.me`; Cloudflare Access app gates the hostname (created via
the Zero Trust dashboard, mirrors tada.ngjunsiang.me's policy).

## Known v1 limits

- Publisher revision Notes (feed edits) are ignored.
- "Mark all read" covers currently-loaded pages only.
- No keyboard navigation (j/k), no stars/saved, no push — follow-ups.
- When MemoGarden scope enforcement turns ON, the readly key needs a grant
  or RSS entries must leave triage (RFC-011 punch-list).
