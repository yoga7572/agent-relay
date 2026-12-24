# Agent Relay

<p>
  <img src="./apps/mobile/assets/images/icon.png" alt="Agent Relay icon" width="96" />
</p>

Follow and steer coding agents running on your computer from your phone. Agent
Relay is a local relay server plus an Expo / React Native app.

This is a personal fork of [gronxb/codex-relay](https://github.com/gronxb/codex-relay),
maintained by [yoga7572](https://github.com/yoga7572) (Lambsmall Studio). The
relay server, the pairing flow, and the original mobile app come from upstream.
The fork is independent: it is not an official Codex Relay build, and it is not
affiliated with or endorsed by the upstream maintainers, OpenAI, Anthropic, or
Cursor.

## What this fork adds

- **More than one provider.** Claude Code and Cursor threads appear next to
  Codex threads in the same app. Thread ids carry a `claude:` or `cursor:`
  prefix, and the server routes on it. Cursor turns use the Agent Client
  Protocol; Claude turns use the CLI's bidirectional stream-json mode.
- **Live mirroring.** Claude Code and Cursor sessions you run on the computer
  are mirrored read-only to the phone by following their local transcripts, with
  optional editor hooks for faster updates.
- **Phone sync that survives reconnects.** Thread events are persisted with
  replay cursors, queued input is durable, and the app shows which client is
  driving a turn.
- **More control from the phone.** Fork, rename, review, and archive threads;
  manage git worktrees; attach documents and web-preview screenshots.
- **`doctor` command.** Checks whether the Codex, Claude, and Cursor CLIs are
  installed and signed in.

See [docs/MULTI-PROVIDER.md](./docs/MULTI-PROVIDER.md) (in Chinese) for the
provider design and [NOTICE](./NOTICE) for the full list of changes.

## Status

- There is no published build: no npm package, App Store listing, or Play Store
  listing. You run the server from this repository and build the app yourself.
  `npx codex-relay` installs the upstream package, not this fork.
- Claude and Cursor turns are covered by tests that use fake providers and
  protocol fixtures. Starting a turn from the phone against the real, signed-in
  CLIs has not been verified end to end.
- A Cursor session that is open in the IDE is read-only on the phone. Turns you
  start from the phone run in a separate ACP session.
- Codex Desktop sync is an opt-in canary and is off by default.
- Development happened on macOS. The hook forwarder script uses macOS paths.

## Quick start

You need Node.js 22.14 or newer, pnpm (the version is pinned in `package.json`),
and at least one of the Codex, Claude Code, or Cursor Agent CLIs, signed in.

```sh
git clone https://github.com/yoga7572/agent-relay.git
cd agent-relay
pnpm install
pnpm --filter codex-relay build   # the app and some tests import the built API schema
pnpm dev                          # starts the relay and prints a pairing QR code
```

`pnpm dev` runs the relay under a watchdog that restarts it. To run the CLI
directly, and to choose the workspace the agents work in:

```sh
CODEX_RELAY_WORKSPACE_PATH=/path/to/project pnpm codex-relay:cli
```

### Build the mobile app

The app needs a native development build; Expo Go is not enough.

```sh
pnpm dev:mobile:ios       # or: pnpm dev:mobile:android
```

The bundle id is `studio.lambsmall.agentrelay`. Change it in
`apps/mobile/app.config.ts` to one your own signing team can use.

### Pair

Scan the QR code from the app, then approve the code it shows:

```sh
pnpm codex-relay:cli approve XXXX-XXXX
```

## Commands

| Command                                    | What it does                                            |
| ------------------------------------------ | ------------------------------------------------------- |
| `pnpm dev`                                 | Start the relay under the watchdog.                     |
| `pnpm codex-relay:cli`                     | Start the relay in the foreground.                      |
| `pnpm codex-relay:cli --bg`                | Start the relay in the background.                      |
| `pnpm codex-relay:cli --shared-app-server` | Share live Codex sessions with an attached terminal.    |
| `pnpm codex-relay:cli qr`                  | Print the pairing QR of a running relay.                |
| `pnpm codex-relay:cli approve XXXX-XXXX`   | Approve a pending phone.                                |
| `pnpm codex-relay:cli clear`               | Sign out every paired phone.                            |
| `pnpm codex-relay:cli doctor`              | Check the provider CLIs.                                |
| `pnpm codex-relay:cli desktop-sync status` | Inspect the opt-in Codex Desktop shared-runtime canary. |

More detail on the server is in
[packages/codex-relay/README.md](./packages/codex-relay/README.md).

## Network and security

The relay listens on `0.0.0.0:8787` by default, and a paired phone can run agent
turns and a terminal on your computer. Use it on a network you trust, or over a
private network such as Tailscale. Set `HOST=127.0.0.1` to keep it local.

Never expose the Codex app-server on a non-loopback `ws://` address. The relay
refuses that configuration; use an SSH tunnel or a TLS reverse proxy.

For web previews over Tailscale, prefer
[Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve), because
the iOS web view needs HTTPS.

Push notifications are off in a default build of this fork. The app config
removes the iOS push entitlement so that a free Apple developer team can sign
it, and no Expo project id is included. To use push, remove
`with-no-push-entitlement.js` from the plugins and set
`EXPO_PUBLIC_EAS_PROJECT_ID`.

## Configuration

| Variable                            | Purpose                                                           |
| ----------------------------------- | ----------------------------------------------------------------- |
| `PORT`                              | Server port. Defaults to `8787`.                                  |
| `HOST`                              | Listen host. Defaults to `0.0.0.0`.                               |
| `CODEX_RELAY_WORKSPACE_PATH`        | Workspace the agents use.                                         |
| `CODEX_RELAY_HOME`                  | Directory for pairing data, state, and logs.                      |
| `CODEX_RELAY_APP_SERVER_MODE`       | `stdio` (default), `socket`, or `daemon`.                         |
| `CODEX_RELAY_APP_SERVER_REMOTE`     | Shared app-server endpoint: `unix://` or a loopback `ws://`.      |
| `CODEX_RELAY_APP_SERVER_AUTH_TOKEN` | Capability token for the shared app-server.                       |
| `CODEX_HOME`                        | Codex home directory. The active custom provider is read from it. |
| `CODEX_BIN`                         | Codex executable.                                                 |
| `CLAUDE_BIN`                        | Claude Code executable.                                           |
| `CURSOR_AGENT_BIN`                  | Cursor Agent executable.                                          |

## Development

```sh
pnpm typecheck
pnpm lint
TMPDIR=/tmp pnpm test
```

Build `codex-relay` once before running the tests. On macOS, set `TMPDIR=/tmp`:
the default temporary path is too long for the Unix sockets the tests open. A few
tests read `~/.codex`, so they can fail if you have a custom Codex provider
configured.

## License

[Apache-2.0](./LICENSE), the same as upstream. See [NOTICE](./NOTICE) for
attribution and [TRADEMARKS.md](./TRADEMARKS.md) for names and marks.
