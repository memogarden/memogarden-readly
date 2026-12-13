#!/usr/bin/env bash
# Scratch MemoGarden platform instance for the readly webapp-mode E2E.
#
# Boots the REAL api app from the main api checkout against a throwaway data
# dir, on ports that can never collide with production:
#
#   127.0.0.1:17400  platform surface (TOML [platform] port — serves /apps/<slug>/)
#   127.0.0.1:18600  legacy lane (admin bootstrap, JWT, provider plumbing)
#
# Production binds 8600 + 7400 are never touched: MEMOGARDEN_BINDS is set
# explicitly inside a scrubbed environment (env -i), and the script refuses to
# start if either scratch port is already in use. Kill it by the pid it writes
# to $READLY_E2E_SCRATCH/gunicorn.pid — never by process name (the workers are
# also called "memogarden").
#
# Environment:
#   READLY_E2E_SCRATCH     scratch root (default: ~/.cache/memogarden-readly-e2e)
#   READLY_E2E_API_REPO    api checkout whose venv + code run (default: ~/memogarden/memogarden-api)
#
# Runs in the foreground (exec gunicorn); background it from the caller.
set -euo pipefail

SCRATCH="${READLY_E2E_SCRATCH:-${XDG_CACHE_HOME:-$HOME/.cache}/memogarden-readly-e2e}"
API_REPO="${READLY_E2E_API_REPO:-$HOME/memogarden/memogarden-api}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ -x "$API_REPO/.venv/bin/gunicorn" ] || { echo "scratch: no gunicorn in $API_REPO/.venv" >&2; exit 1; }
[ -f "$API_REPO/gunicorn.conf.py" ] || { echo "scratch: $API_REPO is not an api checkout" >&2; exit 1; }
for port in 17400 18600; do
  if ss -ltn 2>/dev/null | grep -qE "[:.]${port}\b"; then
    echo "scratch: port $port is already in use — refusing to start" >&2
    exit 1
  fi
done

mkdir -p "$SCRATCH/data" "$SCRATCH/logs" "$SCRATCH/apps"
[ -f "$SCRATCH/config.toml" ] || printf '[platform]\nport = 17400\n' > "$SCRATCH/config.toml"
rm -f "$SCRATCH/gunicorn.pid"

exec env -i PATH="$PATH" HOME="$HOME" LANG="${LANG:-C.UTF-8}" \
  MEMOGARDEN_DATA_DIR="$SCRATCH/data" \
  MEMOGARDEN_CONFIG="$SCRATCH/config.toml" \
  MEMOGARDEN_APPS_DIR="$SCRATCH/apps" \
  MEMOGARDEN_BINDS=127.0.0.1:17400,127.0.0.1:18600 \
  MEMOGARDEN_PID_FILE="$SCRATCH/gunicorn.pid" \
  MEMOGARDEN_ACCESS_LOG="$SCRATCH/logs/access.log" \
  MEMOGARDEN_ERROR_LOG="$SCRATCH/logs/error.log" \
  "$API_REPO/.venv/bin/gunicorn" --config "$API_REPO/gunicorn.conf.py" --chdir "$API_REPO" \
  --pythonpath "$HERE" api_scratch:application
