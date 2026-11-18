#!/bin/sh
# Install (or update) + enable the readly systemd user service. Idempotent.
# Prerequisites: npm run build (both workspaces), ~/.local/bin/readly wrapper,
# ~/.local/share/memogarden/agents/readly/env custody file (0600).
set -e

UNIT_DIR="$HOME/.config/systemd/user"
UNIT_SRC="$(cd "$(dirname "$0")" && pwd)/systemd/readly.service"

# A manually started `readly serve` would hold port 7428 and starve the unit.
# Only kill our own serve process, never anything else on that port.
pkill -f 'node .*packages/server/dist/bin/readly\.js serve' 2>/dev/null && {
  echo "stopped a manually started readly serve"
  sleep 1
} || true

mkdir -p "$UNIT_DIR"
cp "$UNIT_SRC" "$UNIT_DIR/readly.service"
systemctl --user daemon-reload
systemctl --user enable --now readly.service

if loginctl enable-linger "$USER" 2>/dev/null; then
  echo "linger enabled — readly starts at boot, before login"
else
  echo "linger not enabled — readly starts at login instead (run 'loginctl enable-linger' later if wanted)"
fi

echo "readly.service is $(systemctl --user is-active readly.service). Logs: journalctl --user -u readly -f"
