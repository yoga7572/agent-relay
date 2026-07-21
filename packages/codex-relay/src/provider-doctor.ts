import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  ProviderDoctorResponseSchema,
  type AgentProviderName,
  type ProviderDoctorCheck,
  type ProviderDoctorResponse,
} from "./api-schema.js";
import { resolveCodexAppServerMode } from "./codex-binary.js";

const execFileAsync = promisify(execFile);

export type ProviderDoctorCommandResult = {
  stderr: string;
  stdout: string;
};

export type ProviderDoctorCommandRunner = (
  command: string,
  args: string[],
) => Promise<ProviderDoctorCommandResult>;

export type ProviderDoctorOptions = {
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
  const providers = await Promise.all([
    doctorCodex(env, runCommand),
    doctorClaude(env, runCommand),
    doctorCursor(env, runCommand),
  ]);

  return ProviderDoctorResponseSchema.parse({
    ok: providers.every((provider) => provider.status === "ready"),
    checkedAt: new Date().toISOString(),
    providers,
  });
}

async function doctorCodex(
  env: NodeJS.ProcessEnv,
  runCommand: ProviderDoctorCommandRunner,
): Promise<ProviderDoctorCheck> {
  const binary = env.CODEX_BIN?.trim() || "codex";
  const version = await probeCommand(runCommand, binary, ["--version"]);
  if (!version.ok) {
    return unavailable("codex", "Codex CLI is not available.", "Install Codex or set CODEX_BIN.");
  }

  const auth = await probeCommand(runCommand, binary, ["login", "status"]);
  if (!auth.ok || /not logged in|login required|authentication required/i.test(auth.output)) {
    return actionRequired(
      "codex",
      firstLine(version.output),
      "Codex CLI is not authenticated.",
      "Run `codex login` on this computer.",
    );
  }

  let mode: ReturnType<typeof resolveCodexAppServerMode>;
  try {
    mode = resolveCodexAppServerMode(env);
  } catch {
    return actionRequired(
      "codex",
      firstLine(version.output),
      "Codex app-server mode is invalid.",
      'Set CODEX_RELAY_APP_SERVER_MODE to "stdio", "socket", or "daemon".',
    );
  }

  const daemon = await probeCommand(runCommand, binary, ["app-server", "daemon", "version"]);
  if (daemon.ok && managedDaemonRunning(daemon.output)) {
    return ready(
      "codex",
      firstLine(version.output),
      `Authenticated; managed app-server ${managedDaemonVersion(daemon.output) ?? "running"}.`,
    );
  }
  if (mode === "daemon") {
    return actionRequired(
      "codex",
      firstLine(version.output),
      "Codex managed app-server is not running.",
      "Run `codex app-server daemon start`.",
    );
  }

  return ready("codex", firstLine(version.output), `Authenticated; app-server mode is ${mode}.`);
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
    const parsed = JSON.parse(output) as { status?: unknown };
    return parsed.status === "running";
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

function firstLine(value: string) {
  return value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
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
