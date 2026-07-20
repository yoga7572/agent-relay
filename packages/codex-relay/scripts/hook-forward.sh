#!/usr/bin/env bash
# Forward editor hook payloads to the local Agent Relay (observe-only).
#
# Usage: hook-forward.sh <provider>   (provider: cursor | claude)
#
# Registered in the editor's hooks config. Reads the hook JSON from stdin,
# replies `{}` immediately so the agent loop is never blocked, then ships the
# payload to the relay in a detached curl. Failures are always swallowed: a
# dead relay must never break the editor.
set -u

provider="${1:-cursor}"
payload=$(cat)
printf '{}\n'

data_dir="$HOME/Library/Application Support/codex-relay"
secret_file="${CODEX_RELAY_HOOK_SECRET_FILE:-$data_dir/hook-secret}"
[ -r "$secret_file" ] || exit 0
secret=$(tr -d '[:space:]' < "$secret_file")
[ -n "$secret" ] || exit 0

port="${CODEX_RELAY_PORT:-}"
if [ -z "$port" ] && [ -r "$data_dir/server-state.json" ]; then
  port=$(/usr/bin/python3 -c "import json;print(json.load(open('$data_dir/server-state.json')).get('port',''))" 2>/dev/null)
fi
port="${port:-8787}"

(
  curl --silent --max-time 2 \
    -X POST "http://127.0.0.1:${port}/v1/hooks/${provider}" \
    -H "content-type: application/json" \
    -H "x-codex-relay-hook-secret: ${secret}" \
    --data-binary "$payload" >/dev/null 2>&1 &
) 2>/dev/null

exit 0
