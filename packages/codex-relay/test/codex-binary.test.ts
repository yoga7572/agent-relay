import { describe, expect, it } from "vitest";

import {
  resolveCodexAppServerMode,
  resolveCodexAppServerSpawn,
  resolveCodexManagedAppServerStart,
  resolveCodexSharedAppServerConnectAddress,
  resolveCodexSharedAppServerSpawn,
} from "../src/codex-binary.js";

describe("Codex app-server spawn resolution", () => {
  it("uses a shell for the default npm command on Windows", () => {
    const spawnConfig = resolveCodexAppServerSpawn({
      env: {},
      platform: "win32",
    });

    expect(spawnConfig).toEqual({
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      shell: true,
      windowsHide: true,
    });
  });

  it("uses a shell for Windows command shims", () => {
    const spawnConfig = resolveCodexAppServerSpawn({
      env: { CODEX_BIN: "C:\\Users\\leore\\AppData\\Roaming\\npm\\codex.cmd" },
      platform: "win32",
    });

    expect(spawnConfig).toEqual({
      command: "C:\\Users\\leore\\AppData\\Roaming\\npm\\codex.cmd",
      args: ["app-server", "--listen", "stdio://"],
      shell: true,
      windowsHide: true,
    });
  });

  it("spawns executables directly on Windows", () => {
    const spawnConfig = resolveCodexAppServerSpawn({
      env: { CODEX_BIN: "C:\\Program Files\\Codex\\codex.exe" },
      platform: "win32",
    });

    expect(spawnConfig).toEqual({
      command: "C:\\Program Files\\Codex\\codex.exe",
      args: ["app-server", "--listen", "stdio://"],
      shell: false,
      windowsHide: true,
    });
  });

  it("spawns the command directly on POSIX platforms", () => {
    const spawnConfig = resolveCodexAppServerSpawn({
      env: {},
      platform: "linux",
    });

    expect(spawnConfig).toEqual({
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      shell: false,
      windowsHide: false,
    });
  });

  it("listens on the shared Unix socket in shared mode", () => {
    expect(
      resolveCodexSharedAppServerSpawn({
        env: { CODEX_HOME: "/tmp/codex-home" },
        platform: "linux",
      }),
    ).toEqual({
      command: "codex",
      args: ["app-server", "--listen", "unix:///tmp/codex-home/agent-relay/app-server.sock"],
      shell: false,
      windowsHide: false,
    });
  });

  it("listens on an isolated desktop Unix socket when configured", () => {
    expect(
      resolveCodexSharedAppServerSpawn({
        env: {
          CODEX_BIN: "/Applications/ChatGPT.app/Contents/Resources/codex",
          CODEX_RELAY_APP_SERVER_SOCKET_PATH: "/tmp/agent-relay.sock",
        },
        platform: "darwin",
      }),
    ).toEqual({
      command: "/Applications/ChatGPT.app/Contents/Resources/codex",
      args: ["app-server", "--listen", "unix:///tmp/agent-relay.sock"],
      shell: false,
      windowsHide: false,
    });
  });

  it("rejects unknown app-server modes", () => {
    expect(() => resolveCodexAppServerMode({ CODEX_RELAY_APP_SERVER_MODE: "shared" })).toThrow(
      'Expected "stdio", "socket", or "daemon"',
    );
  });

  it("starts the managed daemon for Codex Desktop integration", () => {
    expect(
      resolveCodexManagedAppServerStart({
        env: { CODEX_BIN: "/Users/me/.local/bin/codex" },
        platform: "darwin",
      }),
    ).toEqual({
      command: "/Users/me/.local/bin/codex",
      args: ["app-server", "daemon", "start"],
      shell: false,
      windowsHide: false,
    });
  });

  it("rejects managed daemon mode on native Windows", () => {
    expect(() => resolveCodexManagedAppServerStart({ env: {}, platform: "win32" })).toThrow(
      "only supported on macOS and Linux",
    );
  });

  it("keeps managed and relay-owned Unix sockets isolated", () => {
    const codexHome = "/tmp/codex-home";

    expect(
      resolveCodexSharedAppServerSpawn({
        env: { CODEX_HOME: codexHome, CODEX_RELAY_APP_SERVER_MODE: "daemon" },
        platform: "darwin",
      }).args,
    ).toContain(`unix://${codexHome}/app-server-control/app-server-control.sock`);
    expect(() =>
      resolveCodexSharedAppServerSpawn({
        env: {
          CODEX_HOME: codexHome,
          CODEX_RELAY_APP_SERVER_MODE: "socket",
          CODEX_RELAY_APP_SERVER_SOCKET_PATH: `${codexHome}/app-server-control/app-server-control.sock`,
        },
        platform: "darwin",
      }),
    ).toThrow("cannot use or remove the official managed daemon socket");
  });

  it("rejects custom sockets in managed daemon mode", () => {
    expect(() =>
      resolveCodexManagedAppServerStart({
        env: {
          CODEX_RELAY_APP_SERVER_MODE: "daemon",
          CODEX_RELAY_APP_SERVER_SOCKET_PATH: "/tmp/custom.sock",
        },
        platform: "darwin",
      }),
    ).toThrow("rejects custom sockets");
  });

  it("listens on a loopback WebSocket in shared mode on native Windows", () => {
    expect(
      resolveCodexSharedAppServerSpawn({
        env: { CODEX_RELAY_APP_SERVER_MODE: "socket" },
        platform: "win32",
      }),
    ).toEqual({
      command: "codex",
      args: ["app-server", "--listen", "ws://127.0.0.1:8788"],
      shell: true,
      windowsHide: true,
    });
  });

  it("rejects Unix sockets on native Windows", () => {
    expect(() =>
      resolveCodexSharedAppServerSpawn({
        env: { CODEX_RELAY_APP_SERVER_REMOTE: "unix://" },
        platform: "win32",
      }),
    ).toThrow("must be a loopback ws://IP:PORT on native Windows");
  });

  it("supports a loopback WebSocket for SSH forwarding on POSIX", () => {
    const env = { CODEX_RELAY_APP_SERVER_REMOTE: "ws://127.0.0.1:9788" };

    expect(resolveCodexSharedAppServerSpawn({ env, platform: "linux" })).toEqual({
      command: "codex",
      args: ["app-server", "--listen", "ws://127.0.0.1:9788"],
      shell: false,
      windowsHide: false,
    });
  });

  it("rejects a non-loopback plain WebSocket", () => {
    expect(() =>
      resolveCodexSharedAppServerSpawn({
        env: { CODEX_RELAY_APP_SERVER_REMOTE: "ws://0.0.0.0:8788" },
        platform: "linux",
      }),
    ).toThrow("only accepts a loopback WebSocket");
  });

  it("protects a loopback WebSocket with a capability token digest", () => {
    const token = "0123456789abcdef0123456789abcdef";
    const env = {
      CODEX_RELAY_APP_SERVER_AUTH_TOKEN: token,
      CODEX_RELAY_APP_SERVER_REMOTE: "ws://127.0.0.1:8788",
    };
    const spawnConfig = resolveCodexSharedAppServerSpawn({ env, platform: "linux" });

    expect(spawnConfig.args).toEqual([
      "app-server",
      "--listen",
      "ws://127.0.0.1:8788",
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      "3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9",
    ]);
    expect(spawnConfig.args).not.toContain(token);
    expect(resolveCodexSharedAppServerConnectAddress("linux", env)).toBe("ws://127.0.0.1:8788");
  });

  it("rejects a non-loopback WebSocket even when a capability token is set", () => {
    expect(() =>
      resolveCodexSharedAppServerSpawn({
        env: {
          CODEX_RELAY_APP_SERVER_AUTH_TOKEN: "0123456789abcdef0123456789abcdef",
          CODEX_RELAY_APP_SERVER_REMOTE: "ws://0.0.0.0:8788",
        },
        platform: "linux",
      }),
    ).toThrow("Tailscale Serve or connect through an SSH tunnel");
  });

  it("rejects short app-server auth tokens", () => {
    expect(() =>
      resolveCodexSharedAppServerSpawn({
        env: {
          CODEX_RELAY_APP_SERVER_AUTH_TOKEN: "too-short",
          CODEX_RELAY_APP_SERVER_REMOTE: "ws://127.0.0.1:8788",
        },
        platform: "linux",
      }),
    ).toThrow("at least 32 bytes");
  });
});
