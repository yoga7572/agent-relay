import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { apiPaths, ProviderDoctorResponseSchema } from "../src/api-schema.js";
import { createApp } from "../src/app.js";
import { runProviderDoctor, type ProviderDoctorCommandRunner } from "../src/provider-doctor.js";

describe("provider doctor", () => {
  it("reports all providers ready without exposing auth output", async () => {
    const runCommand = commandRunner({
      "codex --version": "codex-cli 0.144.6",
      "codex login status": "Logged in using an API key - sk-secret",
      "codex app-server daemon version": JSON.stringify({
        status: "running",
        appServerVersion: "0.144.6",
      }),
      "claude --version": "2.1.214 (Claude Code)",
      "claude auth status --json": JSON.stringify({
        loggedIn: true,
        email: "private@example.com",
      }),
      "cursor-agent --version": "2026.07.09-a3815c0",
      "cursor-agent status": "Logged in",
    });

    const result = await runProviderDoctor({
      env: { CODEX_RELAY_APP_SERVER_MODE: "daemon" },
      runCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.providers).toEqual([
      expect.objectContaining({ provider: "codex", status: "ready" }),
      expect.objectContaining({ provider: "claude", status: "ready" }),
      expect.objectContaining({ provider: "cursor", status: "ready" }),
    ]);
    expect(result.codexRemote).toMatchObject({
      status: "action_required",
      action: expect.stringContaining("ChatGPT login"),
    });
    expect(JSON.stringify(result)).not.toContain("sk-secret");
    expect(JSON.stringify(result)).not.toContain("private@example.com");
  });

  it("returns actionable authentication guidance", async () => {
    const runCommand = commandRunner({
      "codex --version": "codex-cli 0.144.6",
      "codex login status": "Logged in",
      "claude --version": "2.1.214 (Claude Code)",
      "claude auth status --json": JSON.stringify({ loggedIn: false }),
      "cursor-agent --version": "2026.07.09-a3815c0",
      "cursor-agent status": "Not logged in",
    });

    const result = await runProviderDoctor({ env: {}, runCommand });

    expect(result.ok).toBe(false);
    expect(result.providers[1]).toMatchObject({
      provider: "claude",
      status: "action_required",
      action: "Run `claude login` on this computer.",
    });
    expect(result.providers[2]).toMatchObject({
      provider: "cursor",
      status: "action_required",
      action: "Run `cursor-agent login` on this computer.",
    });
  });

  it("isolates a missing binary from healthy providers", async () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const runCommand = vi.fn<ProviderDoctorCommandRunner>(async (command, args) => {
      const key = `${command} ${args.join(" ")}`;
      if (key.startsWith("claude ")) {
        throw missing;
      }
      const output: Record<string, string> = {
        "codex --version": "codex-cli 0.144.6",
        "codex login status": "Logged in",
        "cursor-agent --version": "2026.07.09-a3815c0",
        "cursor-agent status": "Logged in",
      };
      return { stdout: output[key] ?? "", stderr: "" };
    });

    const result = await runProviderDoctor({ env: {}, runCommand });

    expect(result.providers).toEqual([
      expect.objectContaining({ provider: "codex", status: "ready" }),
      expect.objectContaining({ provider: "claude", status: "unavailable" }),
      expect.objectContaining({ provider: "cursor", status: "ready" }),
    ]);
  });

  it("flags a stopped managed Codex daemon", async () => {
    const runCommand = commandRunner({
      "codex --version": "codex-cli 0.144.6",
      "codex login status": "Logged in",
      "codex app-server daemon version": JSON.stringify({ status: "stopped" }),
      "claude --version": "2.1.214 (Claude Code)",
      "claude auth status --json": JSON.stringify({ loggedIn: true }),
      "cursor-agent --version": "2026.07.09-a3815c0",
      "cursor-agent status": "Logged in",
    });

    const result = await runProviderDoctor({
      env: { CODEX_RELAY_APP_SERVER_MODE: "daemon" },
      runCommand,
    });

    expect(result.providers[0]).toMatchObject({
      provider: "codex",
      status: "action_required",
      action: "Run `codex app-server daemon start`.",
    });
  });

  it("reports a missing custom model-provider API key without exposing env values", async () => {
    const codexHome = codexHomeWithProviderKey("PROXY_KEY");
    const runCommand = healthyCommandRunner();

    const result = await runProviderDoctor({
      env: { CODEX_HOME: codexHome },
      runCommand,
    });

    expect(result.providers[0]).toMatchObject({
      provider: "codex",
      status: "action_required",
      message: "Codex model provider credentials are missing: PROXY_KEY.",
      action: "Add PROXY_KEY to `~/.codex/.env` with file mode 0600.",
    });
    expect(JSON.stringify(result)).not.toContain("proxy-secret");
  });

  it("flags Desktop and managed app-server version drift", async () => {
    const runCommand = healthyCommandRunner({
      "/desktop/codex --version": "codex-cli 0.145.0-alpha.18",
      "codex app-server daemon version": JSON.stringify({
        status: "running",
        appServerVersion: "0.144.6",
      }),
    });

    const result = await runProviderDoctor({
      env: {
        CODEX_DESKTOP_BIN: "/desktop/codex",
        CODEX_HOME: codexHome(true),
        CODEX_RELAY_APP_SERVER_MODE: "daemon",
      },
      runCommand,
    });

    expect(result.providers[0]).toMatchObject({ provider: "codex", status: "ready" });
    expect(result.codexRemote).toMatchObject({
      status: "unavailable",
      desktopVersion: "0.145.0-alpha.18",
      appServerVersion: "0.144.6",
      message: expect.stringContaining("out of sync"),
    });
    expect(result.codexRemote?.message).toContain("Agent Relay remains usable");
    expect(result.codexRemote).not.toHaveProperty("action");
  });

  it("flags unverified realtime support on a custom gateway without blocking Responses turns", async () => {
    const home = codexHomeWithProviderKey("PROXY_KEY");
    writeFileSync(join(home, ".env"), "PROXY_KEY=fixture-secret\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    const result = await runProviderDoctor({
      desktopSync: async () => ({
        canaryStatus: "verified",
        daemonRunning: true,
        desktopConnected: true,
        legacyOverridePresent: false,
        localDaemonEnabled: true,
        message: "Desktop and Relay share the verified runtime.",
        relayConnected: true,
        runtimeMode: "shared_live",
        socketAvailable: true,
        status: "ready",
      }),
      env: { CODEX_HOME: home, CODEX_RELAY_APP_SERVER_MODE: "daemon" },
      runCommand: healthyCommandRunner({
        "codex features list": "realtime_conversation under development true",
      }),
    });

    expect(result.providers[0]).toMatchObject({ provider: "codex", status: "ready" });
    expect(result.codexRealtime).toMatchObject({
      status: "action_required",
      provider: "proxy",
      baseUrl: "https://proxy.test",
      featureEnabled: true,
      message: expect.stringContaining("has not been verified"),
    });
    expect(result.providerRealtime).toEqual(result.codexRealtime);
    expect(result.desktopSync).toMatchObject({
      status: "ready",
      runtimeMode: "shared_live",
      desktopConnected: true,
      relayConnected: true,
    });
    expect(JSON.stringify(result)).not.toContain("fixture-secret");
  });

  it("reports disabled and enabled official Codex Remote Control", async () => {
    const runCommand = healthyCommandRunner();
    const baseEnv = {
      CODEX_DESKTOP_BIN: "/desktop/codex",
      CODEX_RELAY_APP_SERVER_MODE: "daemon",
    };

    const disabled = await runProviderDoctor({
      env: { ...baseEnv, CODEX_HOME: codexHome(false) },
      runCommand,
    });
    const enabled = await runProviderDoctor({
      env: { ...baseEnv, CODEX_HOME: codexHome(true) },
      runCommand,
    });

    expect(disabled.codexRemote).toMatchObject({
      status: "action_required",
      action: "Run `codex app-server daemon enable-remote-control`.",
    });
    expect(enabled.codexRemote).toMatchObject({
      status: "ready",
      cliVersion: "0.144.6",
      desktopVersion: "0.144.6",
      appServerVersion: "0.144.6",
    });
  });

  it("exposes the unified report through the relay API", async () => {
    const report = ProviderDoctorResponseSchema.parse({
      ok: false,
      checkedAt: new Date().toISOString(),
      providers: [
        { provider: "codex", status: "ready", message: "Ready." },
        { provider: "claude", status: "ready", message: "Ready." },
        {
          provider: "cursor",
          status: "action_required",
          message: "Login required.",
          action: "Run `cursor-agent login` on this computer.",
        },
      ],
    });
    const app = createApp({ appServer: null, providerDoctor: async () => report });

    const response = await app.request(apiPaths.doctor);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(report);
  });
});

function commandRunner(outputs: Record<string, string>) {
  return vi.fn<ProviderDoctorCommandRunner>(async (command, args) => ({
    stdout: outputs[`${command} ${args.join(" ")}`] ?? "",
    stderr: "",
  }));
}

function healthyCommandRunner(overrides: Record<string, string> = {}) {
  return commandRunner({
    "codex --version": "codex-cli 0.144.6",
    "codex login status": "Logged in using ChatGPT",
    "codex app-server daemon version": JSON.stringify({
      status: "running",
      appServerVersion: "0.144.6",
    }),
    "/desktop/codex --version": "codex-cli 0.144.6",
    "claude --version": "2.1.214 (Claude Code)",
    "claude auth status --json": JSON.stringify({ loggedIn: true }),
    "cursor-agent --version": "2026.07.09-a3815c0",
    "cursor-agent status": "Logged in",
    ...overrides,
  });
}

function codexHome(remoteControlEnabled: boolean) {
  const path = mkdtempSync(join(tmpdir(), "agent-relay-doctor-"));
  const daemonPath = join(path, "app-server-daemon");
  mkdirSync(daemonPath);
  writeFileSync(
    join(daemonPath, "settings.json"),
    JSON.stringify({ remoteControlEnabled }),
    "utf8",
  );
  return path;
}

function codexHomeWithProviderKey(key: string) {
  const path = mkdtempSync(join(tmpdir(), "agent-relay-doctor-provider-"));
  writeFileSync(
    join(path, "config.toml"),
    `model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "https://proxy.test"\nenv_key = "${key}"\n`,
    "utf8",
  );
  return path;
}
