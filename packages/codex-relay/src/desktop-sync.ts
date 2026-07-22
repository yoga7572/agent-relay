import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { CodexAppServerClient } from "./app-server.js";
import { readActiveCodexProviderConfig } from "./codex-provider-env.js";
import { codexRelayDataPath } from "./paths.js";

const execFileAsync = promisify(execFile);
const bundledMacCodexPath = "/Applications/ChatGPT.app/Contents/Resources/codex";
const bundledMacInfoPlistPath = "/Applications/ChatGPT.app/Contents/Info.plist";
const stateVersion = 1;

export type DesktopSyncRuntimeMode =
  | "shared_live"
  | "desktop_private"
  | "relay_private"
  | "degraded";
export type DesktopSyncCanaryStatus = "disabled" | "prepared" | "verified" | "canary_required";

export type DesktopSyncCommandRunner = (
  command: string,
  args: string[],
) => Promise<{ stderr: string; stdout: string }>;

export type DesktopSyncState = {
  appBuild?: string;
  appBundleId?: string;
  appBundleVersion?: string;
  appVersion: string;
  capabilities: string[];
  capabilityFingerprint: string;
  cliVersion?: string;
  codexHome: string;
  daemonBinary: string;
  daemonVersion: string;
  fingerprint: string;
  invalidatedAt?: string;
  invalidationReason?: string;
  preparedAt: string;
  providerFingerprint: string;
  socketPath: string;
  status: "disabled" | "prepared" | "verified";
  verifiedAt?: string;
  version: typeof stateVersion;
};

export type DesktopSyncReport = {
  action?: string;
  appBuild?: string;
  appBundleVersion?: string;
  appRestartRequired?: boolean;
  appVersion?: string;
  canaryStatus: DesktopSyncCanaryStatus;
  cliVersion?: string;
  codexHome?: string;
  daemonRunning: boolean;
  daemonVersion?: string;
  degradedReason?: string;
  desktopCodexHome?: string;
  desktopCodexHomeMatches?: boolean;
  desktopConnected?: boolean;
  legacyOverridePresent: boolean;
  localDaemonEnabled: boolean;
  message: string;
  provider?: string;
  providerBaseUrl?: string;
  providerCredentialSource?: string;
  providerCredentialsAvailable?: boolean;
  relayConnected?: boolean;
  runtimeMode: DesktopSyncRuntimeMode;
  socketAvailable: boolean;
  status: "ready" | "action_required" | "unavailable";
};

type DesktopSyncOptions = {
  env?: NodeJS.ProcessEnv;
  inspectClients?: (socketPath: string) => Promise<{
    desktopConnected: boolean;
    relayConnected: boolean;
  }>;
  now?: () => Date;
  platform?: NodeJS.Platform;
  probeDaemon?: (env: NodeJS.ProcessEnv) => Promise<string[]>;
  runCommand?: DesktopSyncCommandRunner;
  statePath?: string;
};

type AppMetadata = {
  build?: string;
  bundleId?: string;
  bundleVersion?: string;
};

type DaemonStatus = {
  managedBinary?: string;
  running: boolean;
  socketPath?: string;
  version?: string;
};

export async function inspectDesktopSync(
  options: DesktopSyncOptions = {},
): Promise<DesktopSyncReport> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      canaryStatus: "disabled",
      daemonRunning: false,
      legacyOverridePresent: false,
      localDaemonEnabled: false,
      message: "Codex Desktop shared runtime is currently supported only on macOS.",
      runtimeMode: "relay_private",
      socketAvailable: false,
      status: "unavailable",
    };
  }

  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const codexHome = resolveCodexHome(env);
  const cliBinary = await resolveStandaloneCodexBinary(env);
  const desktopBinary = env.CODEX_DESKTOP_BIN?.trim() || bundledMacCodexPath;
  const desktopAvailable = await pathExists(desktopBinary);
  const state = await readDesktopSyncState(options.statePath);
  const daemonBinary = state?.daemonBinary || (desktopAvailable ? desktopBinary : cliBinary);
  const socketPath = officialDaemonSocketPath(codexHome);
  const [
    appVersion,
    cliVersion,
    appMetadata,
    daemon,
    localDaemonFlag,
    legacyOverride,
    desktopCodexHomeValue,
  ] = await Promise.all([
    desktopAvailable ? commandVersion(runCommand, desktopBinary) : undefined,
    commandVersion(runCommand, cliBinary),
    desktopAvailable
      ? readAppMetadata(runCommand, desktopBinary)
      : Promise.resolve<AppMetadata>({}),
    daemonStatus(runCommand, daemonBinary),
    launchctlValue(runCommand, "CODEX_APP_SERVER_USE_LOCAL_DAEMON"),
    launchctlValue(runCommand, "CODEX_CLI_PATH"),
    launchctlValue(runCommand, "CODEX_HOME"),
  ]);
  const desktopCodexHome = resolve(desktopCodexHomeValue || join(homedir(), ".codex"));
  const provider = readActiveCodexProviderConfig({ codexHome, env });
  const providerFingerprint = fingerprintProvider(provider, env);
  const fingerprint =
    state && appVersion && daemon.version
      ? desktopSyncFingerprint({
          appBuild: appMetadata.build,
          appBundleVersion: appMetadata.bundleVersion,
          appVersion,
          capabilities: state.capabilities,
          cliVersion,
          codexHome,
          daemonVersion: daemon.version,
          providerFingerprint,
        })
      : undefined;
  const canaryStatus = currentCanaryStatus(state, fingerprint);
  const localDaemonEnabled = localDaemonFlag.trim() === "1";
  const legacyOverridePresent = Boolean(legacyOverride.trim());
  const socketAvailable =
    daemon.running &&
    resolve(daemon.socketPath ?? socketPath) === resolve(socketPath) &&
    (await pathExists(socketPath));

  let clientStatus: { desktopConnected: boolean; relayConnected: boolean } | undefined;
  if (socketAvailable && state && state.status !== "disabled") {
    const inspectClients =
      options.inspectClients ??
      ((path: string) =>
        defaultInspectClients(path, {
          env,
          notBefore: state.preparedAt,
        }));
    clientStatus = await inspectClients(socketPath).catch(() => ({
      desktopConnected: false,
      relayConnected: false,
    }));
  }

  const sharedReady =
    canaryStatus === "verified" &&
    daemon.running &&
    socketAvailable &&
    desktopCodexHome === codexHome &&
    localDaemonEnabled &&
    !legacyOverridePresent &&
    clientStatus?.desktopConnected === true &&
    clientStatus.relayConnected === true;
  const providerCredentialsAvailable = provider?.envKey ? Boolean(env[provider.envKey]) : undefined;
  const common = {
    appBuild: appMetadata.build,
    appBundleVersion: appMetadata.bundleVersion,
    appVersion,
    canaryStatus,
    cliVersion,
    codexHome,
    daemonRunning: daemon.running,
    daemonVersion: daemon.version,
    desktopCodexHome,
    desktopCodexHomeMatches: desktopCodexHome === codexHome,
    desktopConnected: clientStatus?.desktopConnected,
    legacyOverridePresent,
    localDaemonEnabled,
    provider: provider?.modelProvider,
    providerBaseUrl: provider?.baseUrl,
    providerCredentialSource: provider?.envKey,
    providerCredentialsAvailable,
    relayConnected: clientStatus?.relayConnected,
    socketAvailable,
  };

  if (sharedReady) {
    return {
      ...common,
      message: "Codex Desktop and Agent Relay are connected to the verified shared runtime.",
      runtimeMode: "shared_live",
      status: "ready",
    };
  }

  const action = desktopSyncAction({
    canaryStatus,
    daemonRunning: daemon.running,
    desktopCodexHomeMatches: desktopCodexHome === codexHome,
    desktopConnected: clientStatus?.desktopConnected,
    legacyOverridePresent,
    localDaemonEnabled,
    relayConnected: clientStatus?.relayConnected,
  });
  const disabled = canaryStatus === "disabled" && !localDaemonEnabled && !legacyOverridePresent;
  const degradedReason = disabled
    ? undefined
    : desktopSyncDegradedReason({
        canaryStatus,
        daemonRunning: daemon.running,
        desktopCodexHomeMatches: desktopCodexHome === codexHome,
        desktopConnected: clientStatus?.desktopConnected,
        legacyOverridePresent,
        localDaemonEnabled,
        relayConnected: clientStatus?.relayConnected,
        socketAvailable,
      });
  return {
    ...common,
    action,
    appRestartRequired: canaryStatus === "prepared" && clientStatus?.desktopConnected !== true,
    degradedReason,
    message: disabled
      ? "Codex Desktop remains on its private app-server; Desktop tasks are not live-synced."
      : "Desktop live sync is not active; Agent Relay remains fail-safe and Desktop tasks stay read-only.",
    runtimeMode: disabled ? (desktopAvailable ? "desktop_private" : "relay_private") : "degraded",
    status: action ? "action_required" : "unavailable",
  };
}

export async function enableDesktopSync(options: DesktopSyncOptions = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error("Codex Desktop shared runtime can be enabled only on macOS.");
  }
  const env = options.env ?? process.env;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const now = options.now ?? (() => new Date());
  const codexHome = resolveCodexHome(env);
  const cliBinary = await resolveStandaloneCodexBinary(env);
  const desktopBinary = env.CODEX_DESKTOP_BIN?.trim() || bundledMacCodexPath;
  if (!(await pathExists(desktopBinary))) {
    throw new Error(`Codex Desktop bundled binary is unavailable at ${desktopBinary}.`);
  }
  const [appVersion, cliVersion, appMetadata] = await Promise.all([
    commandVersion(runCommand, desktopBinary),
    commandVersion(runCommand, cliBinary),
    readAppMetadata(runCommand, desktopBinary),
  ]);
  if (!appVersion) {
    throw new Error(`Unable to read the Codex Desktop binary version at ${desktopBinary}.`);
  }
  const desktopCodexHome = resolve(
    (await launchctlValue(runCommand, "CODEX_HOME")) || join(homedir(), ".codex"),
  );
  if (desktopCodexHome !== codexHome) {
    throw new Error(
      `Codex Desktop uses CODEX_HOME ${desktopCodexHome}, but Agent Relay uses ${codexHome}. Align them before enabling Desktop sync.`,
    );
  }

  const candidates = [...new Set([desktopBinary, cliBinary])];
  let daemonBinary = desktopBinary;
  let daemon = await daemonStatus(runCommand, daemonBinary);
  daemonBinary = daemon.managedBinary ?? daemonBinary;
  let lastStartError: unknown;
  if (!daemon.running) {
    for (const candidate of candidates) {
      try {
        await runCommand(candidate, ["app-server", "daemon", "start"]);
        const candidateStatus = await daemonStatus(runCommand, candidate);
        if (candidateStatus.running && candidateStatus.version) {
          // The official daemon manager can select its standalone install even
          // when Desktop's bundled CLI starts it. Record the binary that is
          // actually serving the socket and let the protocol canary decide
          // whether this App/daemon combination is compatible.
          daemonBinary = candidateStatus.managedBinary ?? candidate;
          daemon = candidateStatus;
          break;
        }
      } catch (error) {
        lastStartError = error;
      }
    }
  }
  if (!daemon.running || !daemon.version) {
    if (lastStartError instanceof Error) {
      throw lastStartError;
    }
    throw new Error("The managed Codex app-server did not become ready.");
  }

  const socketPath = officialDaemonSocketPath(codexHome);
  if (daemon.socketPath && resolve(daemon.socketPath) !== resolve(socketPath)) {
    throw new Error(
      `The managed daemon is using ${daemon.socketPath}; expected the official socket ${socketPath}.`,
    );
  }

  const probeEnv: NodeJS.ProcessEnv = {
    ...env,
    CODEX_BIN: daemonBinary,
    CODEX_RELAY_APP_SERVER_MODE: "daemon",
  };
  const capabilities = await (options.probeDaemon ?? defaultProbeDaemon)(probeEnv);
  const provider = readActiveCodexProviderConfig({ codexHome, env });
  const providerFingerprint = fingerprintProvider(provider, env);
  const capabilityFingerprint = createHash("sha256")
    .update(JSON.stringify([...capabilities].sort()))
    .digest("hex");
  const state: DesktopSyncState = {
    appBuild: appMetadata.build,
    appBundleId: appMetadata.bundleId,
    appBundleVersion: appMetadata.bundleVersion,
    appVersion,
    capabilities,
    capabilityFingerprint,
    cliVersion,
    codexHome,
    daemonBinary,
    daemonVersion: daemon.version,
    fingerprint: desktopSyncFingerprint({
      appBuild: appMetadata.build,
      appBundleVersion: appMetadata.bundleVersion,
      appVersion,
      capabilities,
      cliVersion,
      codexHome,
      daemonVersion: daemon.version,
      providerFingerprint,
    }),
    preparedAt: now().toISOString(),
    providerFingerprint,
    socketPath,
    status: "prepared",
    version: stateVersion,
  };

  await writeDesktopSyncState(state, options.statePath);
  try {
    await runCommand("launchctl", ["unsetenv", "CODEX_CLI_PATH"]);
    await runCommand("launchctl", ["setenv", "CODEX_APP_SERVER_USE_LOCAL_DAEMON", "1"]);
  } catch (error) {
    await runCommand("launchctl", ["unsetenv", "CODEX_APP_SERVER_USE_LOCAL_DAEMON"]).catch(
      () => undefined,
    );
    throw error;
  }
  return state;
}

export async function verifyDesktopSync(options: DesktopSyncOptions = {}) {
  const report = await inspectDesktopSync(options);
  const state = await readDesktopSyncState(options.statePath);
  if (!state || state.status === "disabled" || report.canaryStatus === "canary_required") {
    throw new Error(
      "Run `codex-relay desktop-sync enable` for the current App/daemon versions first.",
    );
  }
  if (!report.daemonRunning || !report.socketAvailable || !report.localDaemonEnabled) {
    throw new Error("The managed daemon and official Desktop local-daemon flag must be active.");
  }

  let relayConnected = report.relayConnected;
  if (!options.inspectClients) {
    const probeEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      CODEX_BIN: state.daemonBinary,
      CODEX_RELAY_APP_SERVER_MODE: "daemon",
    };
    await (options.probeDaemon ?? defaultProbeDaemon)(probeEnv);
    relayConnected = true;
  }
  if (!report.desktopConnected || !relayConnected) {
    throw new Error(
      "Both Codex Desktop and Agent Relay must be connected to the managed daemon before verification.",
    );
  }

  const now = (options.now ?? (() => new Date()))().toISOString();
  const verified: DesktopSyncState = { ...state, status: "verified", verifiedAt: now };
  await writeDesktopSyncState(verified, options.statePath);
  return verified;
}

export async function disableDesktopSync(options: DesktopSyncOptions = {}) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  await Promise.allSettled([
    runCommand("launchctl", ["unsetenv", "CODEX_CLI_PATH"]),
    runCommand("launchctl", ["unsetenv", "CODEX_APP_SERVER_USE_LOCAL_DAEMON"]),
  ]);
  const state = await readDesktopSyncState(options.statePath);
  if (!state) {
    return undefined;
  }
  const now = (options.now ?? (() => new Date()))().toISOString();
  const disabled: DesktopSyncState = {
    ...state,
    invalidatedAt: now,
    invalidationReason: "disabled_by_user",
    status: "disabled",
  };
  await writeDesktopSyncState(disabled, options.statePath);
  return disabled;
}

export async function shouldAttachDesktopSync(options: DesktopSyncOptions = {}) {
  const report = await inspectDesktopSync(options);
  return (
    report.canaryStatus === "verified" &&
    report.daemonRunning &&
    report.socketAvailable &&
    report.localDaemonEnabled &&
    !report.legacyOverridePresent
  );
}

export async function readDesktopSyncState(statePath = codexRelayDataPath("desktop-sync.json")) {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as DesktopSyncState;
    return parsed.version === stateVersion ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function writeDesktopSyncState(
  state: DesktopSyncState,
  statePath = codexRelayDataPath("desktop-sync.json"),
) {
  await mkdir(dirname(statePath), { mode: 0o700, recursive: true });
  const temporaryPath = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporaryPath, statePath);
}

async function defaultRunCommand(command: string, args: string[]) {
  const result = await execFileAsync(command, args, {
    encoding: "utf8",
    maxBuffer: 512 * 1024,
    timeout: 8_000,
  });
  return { stderr: result.stderr, stdout: result.stdout };
}

async function commandVersion(runCommand: DesktopSyncCommandRunner, binary: string) {
  try {
    const result = await runCommand(binary, ["--version"]);
    return versionNumber(`${result.stdout}\n${result.stderr}`);
  } catch {
    return undefined;
  }
}

async function daemonStatus(
  runCommand: DesktopSyncCommandRunner,
  binary: string,
): Promise<DaemonStatus> {
  try {
    const result = await runCommand(binary, ["app-server", "daemon", "version"]);
    const parsed = JSON.parse(result.stdout || result.stderr) as {
      appServerVersion?: unknown;
      managedCodexPath?: unknown;
      socketPath?: unknown;
      status?: unknown;
    };
    const version =
      typeof parsed.appServerVersion === "string" ? parsed.appServerVersion : undefined;
    return {
      managedBinary:
        typeof parsed.managedCodexPath === "string" ? parsed.managedCodexPath : undefined,
      running: Boolean(version) && parsed.status !== "stopped",
      socketPath: typeof parsed.socketPath === "string" ? parsed.socketPath : undefined,
      version,
    };
  } catch {
    return { running: false };
  }
}

async function launchctlValue(runCommand: DesktopSyncCommandRunner, key: string) {
  try {
    const result = await runCommand("launchctl", ["getenv", key]);
    return result.stdout.trim();
  } catch {
    return "";
  }
}

async function defaultProbeDaemon(env: NodeJS.ProcessEnv) {
  const client = new CodexAppServerClient({ env });
  try {
    await client.initialize();
    await client.listModels();
    await client.listThreads(1);
    return ["initialize", "model/list", "thread/list"];
  } finally {
    client.close();
  }
}

async function defaultInspectClients(
  socketPath: string,
  input: { env: NodeJS.ProcessEnv; notBefore: string },
) {
  const [desktopConnected, relayConnected] = await Promise.all([
    inspectDesktopConnection(input.env, input.notBefore),
    inspectRelayConnection(socketPath),
  ]);
  return { desktopConnected, relayConnected };
}

async function inspectDesktopConnection(env: NodeJS.ProcessEnv, notBefore: string) {
  const logRoot =
    env.CODEX_DESKTOP_LOG_DIR?.trim() || join(homedir(), "Library", "Logs", "com.openai.codex");
  try {
    const entries = await readdir(logRoot, { recursive: true });
    const candidates = await Promise.all(
      entries
        .filter((entry) => /^codex-desktop-.*\.log$/u.test(basename(entry)))
        .map(async (entry) => {
          const path = join(logRoot, entry);
          return { modifiedAt: (await stat(path)).mtimeMs, path };
        }),
    );
    candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
    const minimumTimestamp = Date.parse(notBefore);
    let latest: { connected: boolean; timestamp: number } | undefined;
    for (const candidate of candidates.slice(0, 12)) {
      const content = await readFile(candidate.path, "utf8");
      for (const line of content.split(/\r?\n/u)) {
        if (!line.includes("app_server_connection.state_changed")) {
          continue;
        }
        const timestamp = Date.parse(line.slice(0, line.indexOf(" ")));
        if (!Number.isFinite(timestamp) || timestamp < minimumTimestamp) {
          continue;
        }
        const connected =
          line.includes("transport=websocket") &&
          line.includes("initialized=true") &&
          line.includes("hasConnection=true") &&
          line.includes("next=connected");
        if (!latest || timestamp > latest.timestamp) {
          latest = { connected, timestamp };
        }
      }
    }
    return latest?.connected === true;
  } catch {
    return false;
  }
}

async function inspectRelayConnection(socketPath: string) {
  try {
    const parsed = JSON.parse(await readFile(codexRelayDataPath("server-state.json"), "utf8")) as {
      appServerConnected?: unknown;
      appServerMode?: unknown;
      appServerSocketPath?: unknown;
      pid?: unknown;
    };
    if (
      parsed.appServerConnected !== true ||
      parsed.appServerMode !== "daemon" ||
      typeof parsed.appServerSocketPath !== "string" ||
      resolve(parsed.appServerSocketPath) !== resolve(socketPath) ||
      typeof parsed.pid !== "number"
    ) {
      return false;
    }
    process.kill(parsed.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readAppMetadata(
  runCommand: DesktopSyncCommandRunner,
  desktopBinary: string,
): Promise<AppMetadata> {
  const marker = `${join("Contents", "Resources")}/codex`;
  const normalized = desktopBinary.replaceAll("\\", "/");
  const index = normalized.lastIndexOf(marker);
  const plistPath =
    index >= 0
      ? join(normalized.slice(0, index), "Contents", "Info.plist")
      : bundledMacInfoPlistPath;
  if (!(await pathExists(plistPath))) {
    return {};
  }
  const [bundleId, bundleVersion, build] = await Promise.all([
    plistValue(runCommand, plistPath, "CFBundleIdentifier"),
    plistValue(runCommand, plistPath, "CFBundleShortVersionString"),
    plistValue(runCommand, plistPath, "CFBundleVersion"),
  ]);
  return { build, bundleId, bundleVersion };
}

async function plistValue(runCommand: DesktopSyncCommandRunner, plistPath: string, key: string) {
  try {
    const result = await runCommand("plutil", ["-extract", key, "raw", plistPath]);
    return result.stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function currentCanaryStatus(
  state: DesktopSyncState | undefined,
  currentFingerprint: string | undefined,
): DesktopSyncCanaryStatus {
  if (!state || state.status === "disabled") return "disabled";
  if (!currentFingerprint || state.fingerprint !== currentFingerprint) return "canary_required";
  return state.status;
}

function desktopSyncAction(input: {
  canaryStatus: DesktopSyncCanaryStatus;
  daemonRunning: boolean;
  desktopCodexHomeMatches?: boolean;
  desktopConnected?: boolean;
  legacyOverridePresent: boolean;
  localDaemonEnabled: boolean;
  relayConnected?: boolean;
}) {
  if (input.legacyOverridePresent) {
    return "Run `codex-relay desktop-sync disable` to clear the legacy Desktop override.";
  }
  if (input.desktopCodexHomeMatches === false) {
    return "Align Codex Desktop and Agent Relay CODEX_HOME before enabling shared sync.";
  }
  if (input.canaryStatus === "canary_required") {
    return "Run `codex-relay desktop-sync enable` for the current App, CLI, provider, and daemon versions.";
  }
  if (input.canaryStatus === "prepared") {
    return "Restart Codex Desktop manually, start Agent Relay, then run `codex-relay desktop-sync verify`.";
  }
  if (!input.daemonRunning && input.localDaemonEnabled) {
    return "Disable Desktop sync or prepare the managed daemon again.";
  }
  if (input.canaryStatus === "verified" && input.desktopConnected !== true) {
    return "Restart Codex Desktop manually so it reconnects to the verified local daemon.";
  }
  if (input.canaryStatus === "verified" && input.relayConnected !== true) {
    return "Start Agent Relay so it can attach to the verified local daemon.";
  }
  return "Run `codex-relay desktop-sync enable` to prepare an opt-in shared runtime.";
}

function desktopSyncDegradedReason(input: {
  canaryStatus: DesktopSyncCanaryStatus;
  daemonRunning: boolean;
  desktopCodexHomeMatches?: boolean;
  desktopConnected?: boolean;
  legacyOverridePresent: boolean;
  localDaemonEnabled: boolean;
  relayConnected?: boolean;
  socketAvailable: boolean;
}) {
  if (input.legacyOverridePresent) return "legacy_override_present";
  if (input.desktopCodexHomeMatches === false) return "codex_home_mismatch";
  if (input.canaryStatus === "canary_required") return "canary_required";
  if (!input.localDaemonEnabled) return "local_daemon_disabled";
  if (!input.daemonRunning || !input.socketAvailable) return "daemon_unavailable";
  if (input.desktopConnected !== true) return "desktop_not_connected";
  if (input.relayConnected !== true) return "relay_not_connected";
  return "shared_runtime_unavailable";
}

function fingerprintProvider(
  provider: ReturnType<typeof readActiveCodexProviderConfig>,
  env: NodeJS.ProcessEnv,
) {
  const credentialDigest = provider?.envKey
    ? createHash("sha256")
        .update(env[provider.envKey] ?? "")
        .digest("hex")
    : undefined;
  return createHash("sha256").update(JSON.stringify({ credentialDigest, provider })).digest("hex");
}

function desktopSyncFingerprint(input: {
  appBuild?: string;
  appBundleVersion?: string;
  appVersion: string;
  capabilities: string[];
  cliVersion?: string;
  codexHome: string;
  daemonVersion: string;
  providerFingerprint: string;
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...input,
        capabilities: [...input.capabilities].sort(),
        codexHome: resolve(input.codexHome),
      }),
    )
    .digest("hex");
}

function resolveCodexHome(env: NodeJS.ProcessEnv) {
  return resolve(env.CODEX_HOME?.trim() || join(homedir(), ".codex"));
}

async function resolveStandaloneCodexBinary(env: NodeJS.ProcessEnv) {
  if (env.CODEX_BIN?.trim()) {
    return env.CODEX_BIN.trim();
  }
  const userBinary = join(homedir(), ".local", "bin", "codex");
  return (await pathExists(userBinary)) ? userBinary : "codex";
}

function officialDaemonSocketPath(codexHome: string) {
  return join(codexHome, "app-server-control", "app-server-control.sock");
}

async function pathExists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function versionNumber(output: string) {
  return output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/u)?.[0];
}
