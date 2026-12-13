"""Scratch-only WSGI wrapper for the readly webapp-mode E2E.

The real api app, plus ONE route the platform cannot offer: a root-scoped
service-worker script. It exists purely to rehearse the same-origin cutover,
where readly's legacy scope-`/` worker (v3) is still installed beneath the new
app's prefix and must be evicted on first load (src/lib/sw-register.ts).
Never loaded outside scripts/e2e-scratch/boot.sh — never in production.
"""

_LEGACY_SW = b"/* legacy readly root worker (E2E rehearsal) */\nself.addEventListener('fetch', () => {});\n"


def application(environ, start_response):
    if environ.get("PATH_INFO") == "/legacy-sw.js":
        start_response(
            "200 OK",
            [
                ("Content-Type", "application/javascript"),
                ("Service-Worker-Allowed", "/"),
                ("Cache-Control", "no-store"),
                ("Content-Length", str(len(_LEGACY_SW))),
            ],
        )
        return [_LEGACY_SW]

    from api.main import app as real_app

    return real_app(environ, start_response)
