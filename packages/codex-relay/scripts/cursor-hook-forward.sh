#!/usr/bin/env bash
# Forward Cursor hook payloads to the local Agent Relay (observe-only).
#
# Registered in ~/.cursor/hooks.json. Reads the hook JSON from stdin, replies
# `{}` immediately so the agent loop is never blocked, then ships the payload
# to the relay in a detached curl. Failures are always swallowed: a dead relay
# must never break Cursor.
set -u

payload=$(cat)
printf '{}\n'

secret_file="${CODEX_RELAY_HOOK_SECRET_FILE:-$HOME/Library/Application Support/codex-relay/hook-secret}"
[ -r "$secret_file" ] || exit 0
secret=$(tr -d '[:space:]' < "$secret_file")
[ -n "$secret" ] || exit 0

port="${CODEX_RELAY_PORT:-8787}"

(
  curl --silent --max-time 2 \
    -X POST "http://127.0.0.1:${port}/v1/hooks/cursor" \
    -H "content-type: application/json" \
    -H "x-codex-relay-hook-secret: ${secret}" \
    --data-binary "$payload" >/dev/null 2>&1 &
) 2>/dev/null

exit 0
