import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  disableDesktopSync,
  enableDesktopSync,
  inspectDesktopSync,
  shouldAttachDesktopSync,
  type DesktopSyncCommandRunner,
  verifyDesktopSync,
} from "../src/desktop-sync.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("desktop sync", () => {
  it("does not enable the Desktop launchctl flag when daemon startup fails", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture, {
      daemonRunning: false,
      startError: new Error("daemon startup failed"),
    });
    const probeDaemon = vi.fn<() => Promise<string[]>>(async () => ["initialize"]);

    await expect(
      enableDesktopSync({
        ...fixture.options,
        probeDaemon,
        runCommand: commands.run,
      }),
    ).rejects.toThrow("daemon startup failed");

    expect(probeDaemon).not.toHaveBeenCalled();
    expect(
      commands.run.mock.calls.some(
        ([command, args]) => command === "launchctl" && args[0] === "setenv",
      ),
    ).toBe(false);
  });

  it("requires a new canary when the Desktop Codex version changes", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture);

    await enableDesktopSync({
      ...fixture.options,
      probeDaemon: async () => ["initialize", "model/list"],
      runCommand: commands.run,
    });
    commands.appVersion = "0.146.0";

    const report = await inspectDesktopSync({
      ...fixture.options,
      inspectClients: async () => ({ desktopConnected: true, relayConnected: true }),
      runCommand: commands.run,
    });

    expect(report).toMatchObject({
      canaryStatus: "canary_required",
      runtimeMode: "degraded",
      status: "action_required",
    });
    await expect(
      shouldAttachDesktopSync({ ...fixture.options, runCommand: commands.run }),
    ).resolves.toBe(false);
  });

  it("accepts a different standalone daemon version only after the protocol probe passes", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture);
    commands.daemonBinary = fixture.cliBinary;
    commands.daemonVersion = "0.144.6";
    const probeDaemon = vi.fn<(env: NodeJS.ProcessEnv) => Promise<string[]>>(async (env) => {
      expect(env.CODEX_BIN).toBe(fixture.cliBinary);
      expect(env.CODEX_RELAY_APP_SERVER_MODE).toBe("daemon");
      return ["initialize", "model/list", "thread/list"];
    });

    const state = await enableDesktopSync({
      ...fixture.options,
      probeDaemon,
      runCommand: commands.run,
    });

    expect(probeDaemon).toHaveBeenCalledOnce();
    expect(state).toMatchObject({
      appVersion: "0.145.0-alpha.27",
      daemonBinary: fixture.cliBinary,
      daemonVersion: "0.144.6",
      status: "prepared",
    });
    expect(commands.launchctl.get("CODEX_APP_SERVER_USE_LOCAL_DAEMON")).toBe("1");
  });

  it("keeps Desktop private when the standalone daemon protocol probe fails", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture);
    commands.daemonBinary = fixture.cliBinary;
    commands.daemonVersion = "0.144.6";

    await expect(
      enableDesktopSync({
        ...fixture.options,
        probeDaemon: async () => {
          throw new Error("initialize is incompatible");
        },
        runCommand: commands.run,
      }),
    ).rejects.toThrow("initialize is incompatible");

    expect(commands.launchctl.get("CODEX_APP_SERVER_USE_LOCAL_DAEMON")).toBeUndefined();
  });

  it("verifies only after both Desktop and Relay client evidence is present", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture);
    await enableDesktopSync({
      ...fixture.options,
      probeDaemon: async () => ["initialize", "model/list"],
      runCommand: commands.run,
    });

    const desktopOnly = vi.fn<
      () => Promise<{ desktopConnected: boolean; relayConnected: boolean }>
    >(async () => ({
      desktopConnected: true,
      relayConnected: false,
    }));
    await expect(
      verifyDesktopSync({
        ...fixture.options,
        inspectClients: desktopOnly,
        runCommand: commands.run,
      }),
    ).rejects.toThrow("Both Codex Desktop and Agent Relay must be connected");

    const bothClients = vi.fn<
      () => Promise<{ desktopConnected: boolean; relayConnected: boolean }>
    >(async () => ({
      desktopConnected: true,
      relayConnected: true,
    }));
    const verified = await verifyDesktopSync({
      ...fixture.options,
      inspectClients: bothClients,
      runCommand: commands.run,
    });

    expect(desktopOnly).toHaveBeenCalledWith(fixture.socketPath);
    expect(bothClients).toHaveBeenCalledWith(fixture.socketPath);
    expect(verified).toMatchObject({
      status: "verified",
      verifiedAt: "2026-07-22T08:00:00.000Z",
    });
  });

  it("clears both Desktop flags even when the daemon is unreachable", async () => {
    const fixture = await createFixture();
    const commands = createCommandRunner(fixture);
    await enableDesktopSync({
      ...fixture.options,
      probeDaemon: async () => ["initialize"],
      runCommand: commands.run,
    });
    commands.daemonRunning = false;
    commands.launchctl.set("CODEX_CLI_PATH", "/legacy/proxy");

    const disabled = await disableDesktopSync({
      ...fixture.options,
      runCommand: commands.run,
    });

    expect(commands.run).toHaveBeenCalledWith("launchctl", ["unsetenv", "CODEX_CLI_PATH"]);
    expect(commands.run).toHaveBeenCalledWith("launchctl", [
      "unsetenv",
      "CODEX_APP_SERVER_USE_LOCAL_DAEMON",
    ]);
    expect(commands.launchctl.get("CODEX_CLI_PATH")).toBeUndefined();
    expect(commands.launchctl.get("CODEX_APP_SERVER_USE_LOCAL_DAEMON")).toBeUndefined();
    expect(disabled).toMatchObject({
      invalidationReason: "disabled_by_user",
      status: "disabled",
    });
  });

  it("reports non-macOS as unavailable without probing host state", async () => {
    const runCommand = vi.fn<DesktopSyncCommandRunner>(async () => {
      throw new Error("must not run");
    });
    const inspectClients = vi.fn<
      () => Promise<{ desktopConnected: boolean; relayConnected: boolean }>
    >(async () => {
      throw new Error("must not inspect clients");
    });

    await expect(
      inspectDesktopSync({
        env: {},
        inspectClients,
        platform: "linux",
        runCommand,
        statePath: "/unused/desktop-sync.json",
      }),
    ).resolves.toMatchObject({
      canaryStatus: "disabled",
      runtimeMode: "relay_private",
      status: "unavailable",
    });
    await expect(shouldAttachDesktopSync({ env: {}, platform: "linux", runCommand })).resolves.toBe(
      false,
    );
    await expect(enableDesktopSync({ env: {}, platform: "linux", runCommand })).rejects.toThrow(
      "only on macOS",
    );
    expect(runCommand).not.toHaveBeenCalled();
    expect(inspectClients).not.toHaveBeenCalled();
  });
});

async function createFixture() {
  const directory = await mkdtemp(join(tmpdir(), "agent-relay-desktop-sync-"));
  temporaryDirectories.push(directory);
  const codexHome = join(directory, "codex-home");
  const desktopBinary = join(directory, "ChatGPT.app", "Contents", "Resources", "codex");
  const cliBinary = join(directory, "bin", "codex");
  const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
  const statePath = join(directory, "relay", "desktop-sync.json");
  await Promise.all([
    mkdir(join(codexHome, "app-server-control"), { recursive: true }),
    mkdir(join(desktopBinary, ".."), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(desktopBinary, "fixture", "utf8"),
    writeFile(socketPath, "fixture", "utf8"),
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
  return {
    cliBinary,
    codexHome,
    desktopBinary,
    options: {
      env: {
        CODEX_BIN: cliBinary,
        CODEX_DESKTOP_BIN: desktopBinary,
        CODEX_HOME: codexHome,
        PROXY_KEY: "fixture-secret",
      },
      now: () => new Date("2026-07-22T08:00:00.000Z"),
      platform: "darwin" as const,
      statePath,
    },
    socketPath,
    statePath,
  };
}

function createCommandRunner(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  initial: {
    daemonRunning?: boolean;
    startError?: Error;
  } = {},
) {
  const state = {
    appVersion: "0.145.0-alpha.27",
    daemonBinary: fixture.desktopBinary,
    daemonRunning: initial.daemonRunning ?? true,
    daemonVersion: "0.145.0-alpha.27",
    launchctl: new Map<string, string>([["CODEX_HOME", fixture.codexHome]]),
  };
  const run = vi.fn<DesktopSyncCommandRunner>(async (command, args) => {
    if (command === "launchctl") {
      const [operation, key, value] = args;
      if (operation === "getenv") {
        return { stdout: state.launchctl.get(key ?? "") ?? "", stderr: "" };
      }
      if (operation === "setenv" && key) {
        state.launchctl.set(key, value ?? "");
        return { stdout: "", stderr: "" };
      }
      if (operation === "unsetenv" && key) {
        state.launchctl.delete(key);
        return { stdout: "", stderr: "" };
      }
    }
    if (args[0] === "--version") {
      const version = command === fixture.desktopBinary ? state.appVersion : "0.144.6";
      return { stdout: `codex-cli ${version}\n`, stderr: "" };
    }
    if (args.join(" ") === "app-server daemon version") {
      if (!state.daemonRunning) {
        throw new Error("managed daemon is unreachable");
      }
      return {
        stdout: JSON.stringify({
          appServerVersion: state.daemonVersion,
          cliVersion: state.daemonVersion,
          managedCodexPath: state.daemonBinary,
          socketPath: fixture.socketPath,
        }),
        stderr: "",
      };
    }
    if (args.join(" ") === "app-server daemon start") {
      if (initial.startError) {
        throw initial.startError;
      }
      state.daemonRunning = true;
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  });

  return Object.assign(state, { run });
}
