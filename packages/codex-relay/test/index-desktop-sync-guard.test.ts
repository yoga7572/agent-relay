import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import {
  enableDesktopSync,
  type DesktopSyncCommandRunner,
  verifyDesktopSync,
} from "../src/desktop-sync.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryDirectories: string[] = [];
const runningChildren = new Set<ChildProcess>();
const runningServers = new Set<Server>();

afterEach(async () => {
  await Promise.all([...runningChildren].map((child) => stopChild(child)));

  await Promise.all(
    [...runningServers].map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  runningServers.clear();

  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("relay Desktop sync startup guard", () => {
  it("rejects an inherited daemon mode without a current verified canary", async () => {
    const relayHome = await temporaryDirectory();
    const state = await runRelay(relayHome, {
      CODEX_BIN: "/usr/bin/false",
      CODEX_DESKTOP_BIN: join(relayHome, "missing-desktop-codex"),
      CODEX_HOME: join(relayHome, "codex-home"),
      CODEX_RELAY_APP_SERVER_MODE: "daemon",
    });

    expect(state).toMatchObject({
      appServerConnected: false,
      appServerMode: "stdio",
      syncRuntimeMode: "degraded",
    });
    expect(state.appServerDegradedReason).toContain("canary is not verified");
  });

  it("keeps legacy socket sharing relay-private", async () => {
    const relayHome = await temporaryDirectory();
    const websocket = await startAppServerWebSocket();
    const legacyFingerprint = "legacy-socket-must-not-be-shared";
    await writeFile(
      join(relayHome, "desktop-sync.json"),
      `${JSON.stringify({ fingerprint: legacyFingerprint, status: "verified", version: 1 })}\n`,
      "utf8",
    );

    const state = await runRelay(relayHome, {
      CODEX_RELAY_APP_SERVER_MODE: "socket",
      CODEX_RELAY_APP_SERVER_REMOTE: websocket.url,
    });
    const legacySharedRuntimeId = createHash("sha256")
      .update(`desktop-shared:${legacyFingerprint}`)
      .digest("hex");

    expect(state).toMatchObject({
      appServerConnected: true,
      appServerMode: "socket",
      syncRuntimeMode: "relay_private",
    });
    expect(state.runtimeId).not.toBe(legacySharedRuntimeId);
  });

  it.runIf(process.platform === "darwin")(
    "uses the verified current canary fingerprint as the shared runtime id",
    async () => {
      const fixture = await createVerifiedCanaryFixture();
      const expectedRuntimeId = createHash("sha256")
        .update(`desktop-shared:${fixture.fingerprint}`)
        .digest("hex");

      const sharedState = await runRelay(fixture.relayHome, fixture.env);
      expect(sharedState).toMatchObject({
        appServerConnected: true,
        appServerMode: "daemon",
        runtimeId: expectedRuntimeId,
        syncRuntimeMode: "shared_live",
      });

      await writeCodexBinary(fixture.desktopBinary, "0.146.0");
      const staleState = await runRelay(fixture.relayHome, fixture.env);
      expect(staleState).toMatchObject({
        appServerConnected: false,
        appServerMode: "stdio",
        syncRuntimeMode: "degraded",
      });
      expect(staleState.runtimeId).not.toBe(expectedRuntimeId);
    },
    40_000,
  );
});

type ServerState = {
  appServerConnected: boolean;
  appServerDegradedReason?: string;
  appServerMode: "daemon" | "socket" | "stdio";
  runtimeId: string;
  syncRuntimeMode: "shared_live" | "desktop_private" | "relay_private" | "degraded";
};

async function runRelay(relayHome: string, overrides: NodeJS.ProcessEnv) {
  const statePath = join(relayHome, "server-state.json");
  await unlink(statePath).catch(() => undefined);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_RELAY_APPROVAL_SECRET: "test-approval-secret",
    CODEX_RELAY_HOME: relayHome,
    CODEX_RELAY_HOOK_SECRET: "test-hook-secret",
    HOST: "127.0.0.1",
    NO_COLOR: "1",
    PORT: "0",
    ...overrides,
  };
  delete env.CODEX_RELAY_APP_SERVER_AUTH_TOKEN;
  delete env.CODEX_RELAY_APP_SERVER_SOCKET_PATH;

  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: packageRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  runningChildren.add(child);
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });

  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      const state = JSON.parse(await readFile(statePath, "utf8")) as ServerState;
      await stopChild(child);
      return state;
    } catch {
      if (child.exitCode !== null) {
        throw new Error(`Agent Relay exited before writing server state.\n${output}`);
      }
      await setTimeout(50);
    }
  }
  throw new Error(`Timed out waiting for Agent Relay server state.\n${output}`);
}

async function createVerifiedCanaryFixture() {
  const relayHome = await temporaryDirectory();
  const codexHome = join(relayHome, "codex-home");
  const desktopBinary = join(relayHome, "fixtures", "desktop-bin");
  const cliBinary = join(relayHome, "fixtures", "cli-bin");
  const fakePath = join(relayHome, "fake-path");
  const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
  const statePath = join(relayHome, "desktop-sync.json");
  await Promise.all([
    mkdir(dirname(desktopBinary), { recursive: true }),
    mkdir(dirname(cliBinary), { recursive: true }),
    mkdir(dirname(socketPath), { recursive: true }),
    mkdir(fakePath, { recursive: true }),
  ]);
  await Promise.all([
    writeCodexBinary(desktopBinary, "0.145.0", socketPath),
    writeCodexBinary(cliBinary, "0.144.6", socketPath),
    writeFile(
      join(codexHome, "config.toml"),
      [
        'model_provider = "proxy"',
        "[model_providers.proxy]",
        'base_url = "https://proxy.test"',
        'env_key = "PROXY_KEY"',
        "",
      ].join("\n"),
      "utf8",
    ),
  ]);

  const launchctl = join(fakePath, "launchctl");
  const plutil = join(fakePath, "plutil");
  await writeFile(
    launchctl,
    [
      "#!/bin/sh",
      'if [ "$1" = "getenv" ] && [ "$2" = "CODEX_APP_SERVER_USE_LOCAL_DAEMON" ]; then echo 1; exit 0; fi',
      `if [ "$1" = "getenv" ] && [ "$2" = "CODEX_HOME" ]; then echo ${shellQuote(codexHome)}; exit 0; fi`,
      'if [ "$1" = "getenv" ] && [ "$2" = "CODEX_CLI_PATH" ]; then exit 0; fi',
      "exit 0",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    plutil,
    [
      "#!/bin/sh",
      'if [ "$2" = "CFBundleIdentifier" ]; then echo "com.openai.codex"; exit 0; fi',
      'if [ "$2" = "CFBundleShortVersionString" ]; then echo "1.0"; exit 0; fi',
      'if [ "$2" = "CFBundleVersion" ]; then echo "1"; exit 0; fi',
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await Promise.all([chmod(launchctl, 0o755), chmod(plutil, 0o755)]);

  const daemonState = {
    running: true,
    version: "0.145.0",
  };
  const launchctlState = new Map<string, string>([["CODEX_HOME", codexHome]]);
  const runCommand = vi.fn<DesktopSyncCommandRunner>(async (command, args) => {
    if (command === "launchctl") {
      const [operation, key, value] = args;
      if (operation === "getenv") {
        return { stderr: "", stdout: launchctlState.get(key ?? "") ?? "" };
      }
      if (operation === "setenv" && key) {
        launchctlState.set(key, value ?? "");
        return { stderr: "", stdout: "" };
      }
      if (operation === "unsetenv" && key) {
        launchctlState.delete(key);
        return { stderr: "", stdout: "" };
      }
    }
    if (args[0] === "--version") {
      return {
        stderr: "",
        stdout: `codex-cli ${command === desktopBinary ? daemonState.version : "0.144.6"}\n`,
      };
    }
    if (command === "plutil") {
      const values: Record<string, string> = {
        CFBundleIdentifier: "com.openai.codex",
        CFBundleShortVersionString: "1.0",
        CFBundleVersion: "1",
      };
      return { stderr: "", stdout: values[args[1] ?? ""] ?? "" };
    }
    if (args.join(" ") === "app-server daemon version" && daemonState.running) {
      return {
        stderr: "",
        stdout: JSON.stringify({
          appServerVersion: daemonState.version,
          cliVersion: daemonState.version,
          socketPath,
        }),
      };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  });
  const env: NodeJS.ProcessEnv = {
    CODEX_BIN: cliBinary,
    CODEX_DESKTOP_BIN: desktopBinary,
    CODEX_HOME: codexHome,
    CODEX_RELAY_APP_SERVER_MODE: "daemon",
    PROXY_KEY: "fixture-secret",
    PATH: `${fakePath}:${process.env.PATH ?? ""}`,
  };
  await enableDesktopSync({
    env,
    platform: "darwin",
    probeDaemon: async () => ["initialize", "model/list", "thread/list"],
    runCommand,
    statePath,
  });
  await startAppServerWebSocket(socketPath);
  const verified = await verifyDesktopSync({
    env,
    inspectClients: async () => ({ desktopConnected: true, relayConnected: true }),
    platform: "darwin",
    runCommand,
    statePath,
  });

  return {
    desktopBinary,
    env,
    fingerprint: verified.fingerprint,
    relayHome,
  };
}

async function startAppServerWebSocket(socketPath?: string) {
  const server = createServer();
  const websocketServer = new WebSocketServer({ server });
  websocketServer.on("connection", (socket) => {
    socket.on("message", (data) => {
      const request = JSON.parse(String(data)) as { id?: number; method?: string };
      if (request.method === "initialize" && typeof request.id === "number") {
        socket.send(JSON.stringify({ id: request.id, result: {} }));
      }
    });
  });
  runningServers.add(server);
  if (socketPath) {
    server.listen(socketPath);
  } else {
    server.listen(0, "127.0.0.1");
  }
  await once(server, "listening");
  const address = server.address();
  return {
    server,
    url:
      typeof address === "object" && address
        ? `ws://127.0.0.1:${address.port}`
        : `ws+unix://${socketPath ?? ""}`,
  };
}

async function writeCodexBinary(path: string, version: string, socketPath?: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [
      "#!/bin/sh",
      `if [ "$1" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi`,
      'if [ "$1" = "app-server" ] && [ "$2" = "daemon" ] && [ "$3" = "version" ]; then',
      `  printf '%s\\n' ${shellQuote(
        JSON.stringify({
          appServerVersion: version,
          cliVersion: version,
          socketPath,
        }),
      )}`,
      "  exit 0",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(path, 0o755);
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "agent-relay-index-canary-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    runningChildren.delete(child);
    return;
  }
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
  runningChildren.delete(child);
}
