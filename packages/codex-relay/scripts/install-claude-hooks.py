#!/usr/bin/env python3
"""Register the Agent Relay observer in Claude Code's user hooks.

Run manually (the relay never edits ~/.claude/settings.json itself):

    python3 packages/codex-relay/scripts/install-claude-hooks.py

Idempotent: backs up settings.json, then appends the relay forwarder to the
observer events below, keeping every existing hook entry untouched.
"""

import json
import shutil
import sys
import time
from pathlib import Path

SETTINGS = Path.home() / ".claude" / "settings.json"
FORWARDER = str(
    Path.home() / "Library" / "Application Support" / "codex-relay" / "hook-forward.sh"
)
COMMAND = f'"{FORWARDER}" claude'
EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PostToolUse", "Stop", "SubagentStop"]


def main() -> int:
    if not Path(FORWARDER).exists():
        print(f"forwarder missing: {FORWARDER}\nstart the relay once first", file=sys.stderr)
        return 1
    config = json.loads(SETTINGS.read_text())
    hooks = config.setdefault("hooks", {})
    changed = 0
    for event in EVENTS:
        groups = hooks.setdefault(event, [])
        already = any(
            "hook-forward.sh" in (hook.get("command") or "")
            for group in groups
            for hook in group.get("hooks", [])
        )
        if already:
            continue
        groups.append({"matcher": "", "hooks": [{"type": "command", "command": COMMAND}]})
        changed += 1
    if changed == 0:
        print("already installed; nothing to do")
        return 0
    backup = SETTINGS.with_name(f"settings.json.bak-{time.strftime('%Y%m%d-%H%M%S')}")
    shutil.copy2(SETTINGS, backup)
    SETTINGS.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n")
    print(f"installed on {changed} events; backup at {backup}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
