#!/bin/sh
# readly CLI wrapper — mirrors the tada wrapper (no npm link; global prefix
# is root-owned). Point SERVER_DIST at the built server entry.
exec node "$HOME/memogarden/memogarden-readly/packages/server/dist/bin/readly.js" "$@"
