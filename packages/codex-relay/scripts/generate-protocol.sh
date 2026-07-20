#!/usr/bin/env bash
# Regenerate the vendored Codex app-server protocol schemas from the
# installed codex CLI. Run after upgrading codex, then let the protocol
# drift test confirm the relay still speaks the current protocol.
#
#   packages/codex-relay/scripts/generate-protocol.sh
set -euo pipefail

package_dir="$(cd "$(dirname "$0")/.." && pwd)"
out_dir="$package_dir/protocol"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

codex app-server generate-json-schema -o "$tmp_dir"

for root in ClientRequest ClientNotification ServerRequest ServerNotification; do
  cp "$tmp_dir/$root.json" "$out_dir/$root.json"
done

codex_version="$(codex --version | awk '{print $2}')"
printf '{"codexCliVersion":"%s","generatedAt":"%s"}\n' \
  "$codex_version" "$(date +%Y-%m-%d)" > "$out_dir/version.json"

echo "vendored protocol schemas for codex-cli $codex_version -> $out_dir"
