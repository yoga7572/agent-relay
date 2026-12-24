import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  ProviderDoctorResponseSchema,
  type AgentProviderName,
  type CodexRemoteDoctorCheck,
  type CodexRealtimeDoctorCheck,
  type ProviderDoctorCheck,
  type ProviderDoctorResponse,
} from "./api-schema.js";
import { resolveCodexAppServerMode } from "./codex-binary.js";
import {
  loadCodexProviderEnvironment,
  readActiveCodexProviderConfig,
} from "./codex-provider-env.js";
import { inspectDesktopSync, type DesktopSyncReport } from "./desktop-sync.js";

const execFileAsync = promisify(execFile);
const macosDesktopCodex = "/Applications/ChatGPT.app/Contents/Resources/codex";

export type ProviderDoctorCommandResult = {
  stderr: string;
  stdout: string;
};

export type ProviderDoctorCommandRunner = (
  command: string,
  args: string[],
) => Promise<ProviderDoctorCommandResult>;

export type ProviderDoctorOptions = {
  desktopSync?: () => Promise<DesktopSyncReport>;
  env?: NodeJS.ProcessEnv;
  runCommand?: ProviderDoctorCommandRunner;
};

type CommandProbe =
  | { ok: true; output: string; result: ProviderDoctorCommandResult }
  | { ok: false; missing: boolean };

export async function runProviderDoctor(
  options: ProviderDoctorOptions = {},
): Promise<ProviderDoctorResponse> {
  const env = options.env ?? process.env;
  const runCommand =
    options.runCommand ?? ((command, args) => defaultRunCommand(command, args, env));
  const [codex, claude, cursor, desktopSync] = await Promise.all([
    doctorCodex(env, runCommand),
    doctorClaude(env, runCommand),
    doctorCursor(env, runCommand),
    options.desktopSync?.() ?? inspectDesktopSync({ env, runCommand }),
  ]);
  const providers = [codex.provider, claude, cursor];
  const providerRealtime = await doctorCodexRealtime(env, runCommand, codex.provider);

  return ProviderDoctorResponseSchema.parse({
    ok: providers.every((provider) => provider.status === "ready"),
    checkedAt: new Date().toISOString(),
    providers,
    codexRemote: codex.remote,
    providerRealtime,
    desktopSync,
    codexRealtime: providerRealtime,
  });
}

async function doctorCodexRealtime(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
  provider: ProviderDoctorCheck,
): Promise<CodexRealtimeDoctorCheck> {
  const config = readActiveCodexProviderConfig({ env });
  if (provider.status !== "ready") {
    return {
      status: "unavailable",
      provider: config?.modelProvider,
      baseUrl: config?.baseUrl,
      featureEnabled: false,
      message: "Codex realtime requires a ready Codex provider.",
    };
  }

  const binary = resolveDoctorCodexBinary(env);
  const features = await probeCommand(runCommand, binary, ["features", "list"]);
  const featureEnabled =
    features.ok && /^realtime_conversation\s+.+\s+true\s*$/mu.test(features.output);
  if (!featureEnabled) {
    return {
      status: "action_required",
      provider: config?.modelProvider,
      baseUrl: config?.baseUrl,
      featureEnabled: false,
      message: "Codex realtime conversation is an upstream experimental feature and is disabled.",
      action: "Enable realtime_conversation only with a provider that exposes realtime WebSocket.",
    };
  }
  if (config?.baseUrl) {
    // Custom gateways often implement Responses streaming but not the realtime
    // WebSocket endpoint, and the doctor does not probe for it.
    return {
      status: "action_required",
      provider: config.modelProvider,
      baseUrl: config.baseUrl,
      featureEnabled: true,
      message: `The custom provider "${config.modelProvider}" has not been verified to expose the Codex realtime WebSocket endpoint.`,
      action:
        "Confirm that the gateway supports realtime WebSocket, or keep realtime disabled and use normal streamed turns.",
    };
  }
  return {
    status: "ready",
    provider: config?.modelProvider,
    baseUrl: config?.baseUrl,
    featureEnabled: true,
    message: "Codex realtime conversation is enabled for the active provider.",
  };
}

async function doctorCodex(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
): Promise<{ provider: ProviderDoctorCheck; remote: CodexRemoteDoctorCheck }> {
  const binary = resolveDoctorCodexBinary(env);
  const version = await probeCommand(runCommand, binary, ["--version"]);
  if (!version.ok) {
    const provider = unavailable(
      "codex",
      "Codex CLI is not available.",
      "Install Codex or set CODEX_BIN.",
    );
    return {
      provider,
      remote: remoteUnavailable("Codex CLI is unavailable.", provider.action),
    };
  }

  const providerEnvironment = loadCodexProviderEnvironment({ env });
  if (providerEnvironment.missingKeys.length > 0) {
    const keys = providerEnvironment.missingKeys.join(", ");
    const provider = actionRequired(
      "codex",
      firstLine(version.output),
      `Codex model provider credentials are missing: ${keys}.`,
      `Add ${keys} to \`~/.codex/.env\` with file mode 0600.`,
    );
    return {
      provider,
      remote: remoteUnavailable(
        "Codex model provider credentials are incomplete.",
        provider.action,
      ),
    };
  }

  const auth = await probeCommand(runCommand, binary, ["login", "status"]);
  if (!auth.ok || /not logged in|login required|authentication required/i.test(auth.output)) {
    const provider = actionRequired(
      "codex",
      firstLine(version.output),
      "Codex CLI is not authenticated.",
      "Run `codex login` on this computer.",
    );
    return {
      provider,
      remote: remoteActionRequired(
        "Official Codex Remote Control also requires ChatGPT authentication.",
        provider.action,
      ),
    };
  }

  let mode: ReturnType<typeof resolveCodexAppServerMode>;
  try {
    mode = resolveCodexAppServerMode(env);
  } catch {
    const provider = actionRequired(
      "codex",
      firstLine(version.output),
      "Codex app-server mode is invalid.",
      'Set CODEX_RELAY_APP_SERVER_MODE to "stdio", "socket", or "daemon".',
    );
    return {
      provider,
      remote: remoteUnavailable("Codex app-server mode is invalid.", provider.action),
    };
  }

  const daemon = await probeCommand(runCommand, binary, ["app-server", "daemon", "version"]);
  const desktopVersion = await probeDesktopCodexVersion(env, runCommand);
  if (daemon.ok && managedDaemonRunning(daemon.output)) {
    const provider = ready(
      "codex",
      firstLine(version.output),
      `Authenticated; managed app-server ${managedDaemonVersion(daemon.output) ?? "running"}.`,
    );
    return {
      provider,
      remote: doctorCodexRemote({
        authOutput: auth.output,
        cliVersion: versionNumber(version.output),
        daemonOutput: daemon.output,
        desktopVersion,
        env,
      }),
    };
  }
  if (mode === "daemon") {
    const provider = actionRequired(
      "codex",
      firstLine(version.output),
      "Codex managed app-server is not running.",
      "Run `codex app-server daemon start`.",
    );
    return {
      provider,
      remote: remoteUnavailable("Codex managed app-server is not running.", provider.action),
    };
  }

  return {
    provider: ready(
      "codex",
      firstLine(version.output),
      `Authenticated; app-server mode is ${mode}.`,
    ),
    remote: remoteActionRequired(
      "Official Codex Remote Control requires managed daemon mode.",
      "Start the managed daemon explicitly after desktop-sync compatibility checks pass.",
    ),
  };
}

async function doctorClaude(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
): Promise<ProviderDoctorCheck> {
  const binary = env.CLAUDE_BIN?.trim() || "claude";
  const version = await probeCommand(runCommand, binary, ["--version"]);
  if (!version.ok) {
    return unavailable(
      "claude",
      "Claude Code CLI is not available.",
      "Install Claude Code or set CLAUDE_BIN.",
    );
  }

  const auth = await probeCommand(runCommand, binary, ["auth", "status", "--json"]);
  if (!auth.ok || !claudeLoggedIn(auth.output)) {
    return actionRequired(
      "claude",
      firstLine(version.output),
      "Claude Code is not authenticated.",
      "Run `claude login` on this computer.",
    );
  }

  return ready("claude", firstLine(version.output), "Authenticated and ready for turns.");
}

async function doctorCursor(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
): Promise<ProviderDoctorCheck> {
  const binary = env.CURSOR_AGENT_BIN?.trim() || "cursor-agent";
  const version = await probeCommand(runCommand, binary, ["--version"]);
  if (!version.ok) {
    return unavailable(
      "cursor",
      "Cursor Agent CLI is not available.",
      "Install cursor-agent or set CURSOR_AGENT_BIN.",
    );
  }

  const auth = await probeCommand(runCommand, binary, ["status"]);
  if (!auth.ok || /not logged in|authentication required/i.test(auth.output)) {
    return actionRequired(
      "cursor",
      firstLine(version.output),
      "Cursor Agent is not authenticated.",
      "Run `cursor-agent login` on this computer.",
    );
  }

  return ready("cursor", firstLine(version.output), "Authenticated and ready for ACP turns.");
}

async function defaultRunCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<ProviderDoctorCommandResult> {
  const result = await execFileAsync(command, args, {
    env,
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  return { stderr: result.stderr, stdout: result.stdout };
}

async function probeCommand(
  runCommand: ProviderDoctorCommandRunner,
  command: string,
  args: string[],
): Promise<CommandProbe> {
  try {
    const result = await runCommand(command, args);
    return { ok: true, result, output: `${result.stdout}\n${result.stderr}`.trim() };
  } catch (error) {
    return {
      ok: false,
      missing: Boolean(
        error && typeof error === "object" && "code" in error && error.code === "ENOENT",
      ),
    };
  }
}

function claudeLoggedIn(output: string) {
  try {
    const parsed = JSON.parse(output) as { loggedIn?: unknown };
    return parsed.loggedIn === true;
  } catch {
    return /logged in|authenticated/i.test(output) && !/not logged in/i.test(output);
  }
}

function managedDaemonRunning(output: string) {
  try {
    const parsed = JSON.parse(output) as { appServerVersion?: unknown; status?: unknown };
    return typeof parsed.appServerVersion === "string" && parsed.status !== "stopped";
  } catch {
    return false;
  }
}

function managedDaemonVersion(output: string) {
  try {
    const parsed = JSON.parse(output) as { appServerVersion?: unknown };
    return typeof parsed.appServerVersion === "string" ? parsed.appServerVersion : undefined;
  } catch {
    return undefined;
  }
}

async function probeDesktopCodexVersion(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
) {
  const configuredBinary = env.CODEX_DESKTOP_BIN?.trim();
  const binary = configuredBinary || macosDesktopCodex;
  if (!configuredBinary && !existsSync(binary)) {
    return undefined;
  }
  const probe = await probeCommand(runCommand, binary, ["--version"]);
  return probe.ok ? versionNumber(probe.output) : undefined;
}

function doctorCodexRemote(input: {
  authOutput: string;
  cliVersion: string | undefined;
  daemonOutput: string;
  desktopVersion: string | undefined;
  env: NodeJS.ProcessEnv;
}): CodexRemoteDoctorCheck {
  const appServerVersion = managedDaemonVersion(input.daemonOutput);
  const versions = {
    cliVersion: input.cliVersion,
    desktopVersion: input.desktopVersion,
    appServerVersion,
  };

  if (/using an API key/i.test(input.authOutput)) {
    return {
      ...versions,
      ...remoteActionRequired(
        "Agent Relay is ready, but official Codex Remote Control requires ChatGPT authentication; API key auth is not supported.",
        "Run `codex logout`, then `codex login` and choose ChatGPT login. Agent Relay over Tailscale or SSH remains available without this change.",
      ),
    };
  }

  if (input.desktopVersion && appServerVersion && input.desktopVersion !== appServerVersion) {
    return {
      ...versions,
      status: "unavailable",
      message: `Codex Desktop ${input.desktopVersion} and managed app-server ${appServerVersion} are out of sync. Agent Relay remains usable through its missed-event polling fallback; official Remote Control must wait for Codex to publish a matching standalone daemon.`,
    };
  }

  if (!remoteControlEnabled(input.env)) {
    return {
      ...versions,
      ...remoteActionRequired(
        "Official Codex Remote Control is disabled for the managed app-server.",
        "Run `codex app-server daemon enable-remote-control`.",
      ),
    };
  }

  return {
    ...versions,
    status: "ready",
    message: "Managed app-server and official Codex Remote Control are ready.",
  };
}

function remoteControlEnabled(env: NodeJS.ProcessEnv) {
  const codexHome = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const settingsPath = join(codexHome, "app-server-daemon", "settings.json");
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
      remoteControlEnabled?: unknown;
    };
    return parsed.remoteControlEnabled === true;
  } catch {
    return false;
  }
}

function versionNumber(output: string) {
  return output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/u)?.[0];
}

function firstLine(value: string) {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
}

function resolveDoctorCodexBinary(env: NodeJS.ProcessEnv) {
  if (env.CODEX_BIN?.trim()) {
    return env.CODEX_BIN.trim();
  }
  const home = env.HOME?.trim();
  const userBinary = home ? join(home, ".local", "bin", "codex") : undefined;
  return userBinary && existsSync(userBinary) ? userBinary : "codex";
}

function ready(
  provider: AgentProviderName,
  version: string | undefined,
  message: string,
): ProviderDoctorCheck {
  return { provider, status: "ready", version, message };
}

function actionRequired(
  provider: AgentProviderName,
  version: string | undefined,
  message: string,
  action: string,
): ProviderDoctorCheck {
  return { provider, status: "action_required", version, message, action };
}

function unavailable(
  provider: AgentProviderName,
  message: string,
  action: string,
): ProviderDoctorCheck {
  return { provider, status: "unavailable", message, action };
}

function remoteActionRequired(message: string, action: string | undefined): CodexRemoteDoctorCheck {
  return { status: "action_required", message, action };
}

function remoteUnavailable(message: string, action: string | undefined): CodexRemoteDoctorCheck {
  return { status: "unavailable", message, action };
}
