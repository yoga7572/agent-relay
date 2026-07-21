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
