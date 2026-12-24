# Agent Relay server and CLI

The local bridge server for the Agent Relay mobile app. It is a fork of the
[Codex Relay](https://github.com/gronxb/codex-relay) CLI and is not published to npm.
Run the commands below from the root of this repository.

Agent Relay is an independent project. It is not affiliated with, endorsed by, or sponsored by the upstream maintainers, OpenAI, Anthropic, or Cursor.

## Requirements

- Node.js 22.14 or newer
- Codex CLI installed and signed in on the computer running the relay
- The Agent Relay mobile app on the same network, Tailscale network, or another route that can reach your computer

## Start the Relay

Set `CODEX_RELAY_WORKSPACE_PATH` to the workspace you want the agents to use, then run:

```sh
pnpm codex-relay:cli
```

The CLI prints a QR code, a mobile URL, and a `codex-relay://pair...` pairing payload. Scan the QR code from the mobile app. If the relay detects multiple possible network addresses, the QR includes them and the app automatically uses the first address it can reach. If scanning is not available, paste the full pairing payload into the app.

When the app shows an approval code, approve it on the computer:

```sh
pnpm codex-relay:cli approve XXXX-XXXX
```

After approval, the phone can list Codex threads, start new work, stream messages, and handle approval prompts from the local Codex runtime.

## Shared Codex Desktop, Terminal, and Mobile Sessions

By default, Agent Relay starts a private app-server process. A terminal TUI that was started separately can resume the same saved thread, but it does not receive the relay process's live events.

Agent Relay never overrides the binary used by Codex Desktop. The legacy `--codex-desktop` flag only clears old Desktop overrides and starts safe private mode:

```sh
pnpm --filter codex-relay dev -- --codex-desktop
```

Desktop sharing remains disabled until an explicit compatibility canary enables the managed daemon. The relay never quits or restarts Codex Desktop automatically.

To share only a relay-owned app-server between mobile and a terminal, use the older socket mode:

```sh
pnpm codex-relay:cli --shared-app-server
```

When a shared app-server is already running, the relay attaches to it instead of starting another one. If the relay's own socket connection resets, it reconnects without deliberately stopping the shared app-server.

Then connect a new terminal TUI to the shared app-server. On macOS, Linux, or WSL:

```sh
codex resume --remote unix://
```

On native Windows, use the loopback WebSocket endpoint:

```powershell
codex resume --remote ws://127.0.0.1:8788
```

Pass a thread ID after the remote endpoint to open a specific thread. The relay prints the attach command at startup. Mobile and the connected terminal can then observe the same live sessions through one socket-backed app-server. An already-running standalone TUI cannot be converted in place; exit it and reconnect with `--remote`.

Shared mode uses Codex's experimental app-server transport. A directly connected terminal TUI has its own WebSocket connection, which the relay cannot observe or reconnect. If that terminal reports a socket reset while the thread continues on mobile, reconnect it with the matching remote endpoint above and append the thread ID if needed.

Shared mode requires a recent Codex CLI with app-server and `resume --remote` support. It uses a Unix socket on macOS, Linux, and WSL, or a loopback-only WebSocket on Windows. If those features are unavailable, update Codex or omit `--shared-app-server` to keep the existing private mode.

## Background Mode

To keep the relay running after the command returns:

```sh
pnpm codex-relay:cli --bg
```

Background mode writes its log, process state, and pairing data to the relay data directory: `CODEX_RELAY_HOME` if set, otherwise `~/Library/Application Support/codex-relay` on macOS, `%APPDATA%\codex-relay` on Windows, and `$XDG_DATA_HOME/codex-relay` or `~/.local/share/codex-relay` elsewhere.

Print the current pairing QR again:

```sh
pnpm codex-relay:cli qr
```

Stop a background server with the printed process id:

```sh
kill -TERM <pid>
```

## Commands

```sh
pnpm codex-relay:cli
```

Start the relay in the foreground.

```sh
pnpm codex-relay:cli --bg
```

Start the relay in the background.

```sh
pnpm codex-relay:cli --shared-app-server
```

Start the relay through Codex's shared app-server socket.

```sh
pnpm codex-relay:cli qr
```

Print the latest pairing QR for an already running relay.

```sh
pnpm codex-relay:cli approve XXXX-XXXX
```

Approve a pending mobile pairing request.

```sh
pnpm codex-relay:cli --dangerously-auto-approve
```

Start the relay and automatically approve mobile pairing requests. Use this only for controlled review or demo environments.

## Configuration

The relay listens on `0.0.0.0:8787` by default. Configure it with environment variables:

For custom Codex providers, the relay mirrors Codex App/CLI configuration: it resolves the active `model_provider` and `env_key` from `~/.codex/config.toml` and loads only that key from `~/.codex/.env` without logging the value.

| Variable                               | Purpose                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------- |
| `PORT`                                 | Server port. Defaults to `8787`.                                                       |
| `HOST`                                 | Listen host. Defaults to `0.0.0.0`.                                                    |
| `CODEX_RELAY_WORKSPACE_PATH`           | Workspace path Codex should use. Defaults to the server's working directory.           |
| `CODEX_RELAY_AUTH_DB_PATH`             | Pairing and session database path. Defaults to `auth.db` in the relay data directory.  |
| `CODEX_RELAY_APPROVAL_SECRET`          | Secret used by the local approve command. Usually generated automatically.             |
| `CODEX_RELAY_DANGEROUSLY_AUTO_APPROVE` | Set to `1` to auto-approve mobile pairing requests. Prefer the CLI flag for local use. |
| `CODEX_RELAY_APP_SERVER_MODE`          | Set to `socket` for shared terminal/mobile sessions. Defaults to `stdio`.              |
| `CODEX_HOME`                           | Codex home directory, used when reading Codex session metadata.                        |
| `CODEX_BIN`                            | Codex CLI executable path.                                                             |

Examples:

```sh
PORT=8788 pnpm codex-relay:cli
```

```sh
CODEX_RELAY_WORKSPACE_PATH=/path/to/project pnpm codex-relay:cli
```

## Network Notes

The phone must be able to reach one of the URLs printed by the relay.

- On the same Wi-Fi network, the relay usually prints a local network address.
- On Tailscale, the relay prefers your Tailscale address when it can detect one.
- If several Wi-Fi, VPN, or virtual network addresses are available, the QR includes all detected candidates and the app tries them automatically.

## Troubleshooting

If `pnpm codex-relay:cli qr` cannot find a server, start one first:

```sh
pnpm codex-relay:cli
```

If the relay says another process is using the local pairing database, use the existing server:

```sh
pnpm codex-relay:cli qr
```

Or stop the background process shown by the CLI:

```sh
kill -TERM <pid>
```

If the mobile app cannot connect, confirm that the phone can reach the printed `Mobile:` URL and that the chosen port is not blocked by a firewall.

Connection checklist:

- Are the phone and computer on the same Wi-Fi or LAN?
- If keeping the same network is difficult, are both devices connected through Tailscale or another reachable private network?
- Can the phone open the exact `Mobile:` URL printed by the relay?
- Does the computer firewall allow inbound traffic on the relay port, usually `8787`?
