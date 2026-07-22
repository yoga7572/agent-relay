import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { homedir, platform as currentPlatform } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";

const stdioAppServerArgs = ["app-server", "--listen", "stdio://"] as const;
const managedAppServerArgs = ["app-server", "daemon", "start"] as const;
const sharedWindowsServerUrl = "ws://127.0.0.1:8788";
const sharedAppServerRemoteEnv = "CODEX_RELAY_APP_SERVER_REMOTE";
const sharedAppServerSocketPathEnv = "CODEX_RELAY_APP_SERVER_SOCKET_PATH";
const sharedAppServerTokenEnv = "CODEX_RELAY_APP_SERVER_AUTH_TOKEN";
const windowsShellExtensions = new Set([".bat", ".cmd"]);

type CodexSpawnPlatform = NodeJS.Platform;

export type CodexAppServerSpawn = {
  readonly args: string[];
  readonly command: string;
  readonly shell: boolean;
  readonly windowsHide: boolean;
};

export type CodexAppServerSpawnInput = {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: CodexSpawnPlatform;
};

export type CodexAppServerMode = "daemon" | "stdio" | "socket";

export function resolveCodexAppServerMode(
  env: NodeJS.ProcessEnv = process.env,
): CodexAppServerMode {
  const configuredMode = env.CODEX_RELAY_APP_SERVER_MODE?.trim().toLowerCase();
  if (!configuredMode || configuredMode === "stdio") {
    return "stdio";
  }
  if (configuredMode === "socket") {
    return "socket";
  }
  if (configuredMode === "daemon") {
    return "daemon";
  }
  throw new Error(
    `Unsupported CODEX_RELAY_APP_SERVER_MODE ${JSON.stringify(configuredMode)}. Expected "stdio", "socket", or "daemon".`,
  );
}

export function resolveCodexAppServerSpawn(
  input: CodexAppServerSpawnInput = {},
): CodexAppServerSpawn {
  const platform = input.platform ?? currentPlatform();
  const env = input.env ?? process.env;
  const command = resolveCodexBinary(env);
  const isWindows = platform === "win32";

  return {
    command,
    args: [...stdioAppServerArgs],
    shell: isWindows && shouldUseWindowsShell(command),
    windowsHide: isWindows,
  };
}

export function resolveCodexSharedAppServerSpawn(
  input: CodexAppServerSpawnInput = {},
): CodexAppServerSpawn {
  const platform = input.platform ?? currentPlatform();
  const command = resolveCodexBinary(input.env ?? process.env);
  const env = input.env ?? process.env;
  const isWindows = platform === "win32";
  const remoteAddress = resolveCodexSharedAppServerRemoteAddress(platform, env);
  const socketPath = resolveCodexSharedAppServerSocketPath(env, platform);
  const listenAddress =
    remoteAddress === "unix://" && socketPath ? `unix://${socketPath}` : remoteAddress;

  return {
    command,
    args: ["app-server", "--listen", listenAddress, ...sharedAppServerAuthArgs(remoteAddress, env)],
    shell: isWindows && shouldUseWindowsShell(command),
    windowsHide: isWindows,
  };
}

export function resolveCodexManagedAppServerStart(
  input: CodexAppServerSpawnInput = {},
): CodexAppServerSpawn {
  const platform = input.platform ?? currentPlatform();
  const env = input.env ?? process.env;
  if (platform === "win32") {
    throw new Error("Codex managed app-server daemon mode is only supported on macOS and Linux.");
  }
  if (env[sharedAppServerRemoteEnv]?.trim() || env[sharedAppServerTokenEnv]) {
    throw new Error(
      "Custom app-server remote settings require socket mode; managed daemon mode uses unix://.",
    );
  }
  if (env[sharedAppServerSocketPathEnv]?.trim()) {
    throw new Error(
      "Managed daemon mode uses the official socket path and rejects custom sockets.",
    );
  }
  return {
    command: resolveCodexBinary(env),
    args: [...managedAppServerArgs],
    shell: false,
    windowsHide: false,
  };
}

export function resolveCodexSharedAppServerRemoteAddress(
  platform: CodexSpawnPlatform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
) {
  const configuredAddress = env[sharedAppServerRemoteEnv]?.trim();
  if (
    env.CODEX_RELAY_APP_SERVER_MODE?.trim().toLowerCase() === "daemon" &&
    (configuredAddress || env[sharedAppServerTokenEnv])
  ) {
    throw new Error(
      "Custom app-server remote settings require socket mode; managed daemon mode uses unix://.",
    );
  }
  if (!configuredAddress) {
    return platform === "win32" ? sharedWindowsServerUrl : "unix://";
  }
  return validateSharedAppServerRemoteAddress(configuredAddress);
}

export function resolveCodexSharedAppServerConnectAddress(
  platform: CodexSpawnPlatform = currentPlatform(),
  env: NodeJS.ProcessEnv = process.env,
) {
  const remoteAddress = resolveCodexSharedAppServerRemoteAddress(platform, env);
  if (remoteAddress === "unix://") {
    return remoteAddress;
  }
  return new URL(remoteAddress).toString().replace(/\/$/, "");
}

export function resolveCodexSharedAppServerAuthToken(env: NodeJS.ProcessEnv = process.env) {
  const token = env[sharedAppServerTokenEnv];
  if (!token) {
    return undefined;
  }
  if (Buffer.byteLength(token, "utf8") < 32) {
    throw new Error(`${sharedAppServerTokenEnv} must contain at least 32 bytes.`);
  }
  return token;
}

export function resolveCodexSharedAppServerSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: CodexSpawnPlatform = currentPlatform(),
) {
  const socketPath = env[sharedAppServerSocketPathEnv]?.trim();
  const mode = resolveCodexAppServerMode(env);
  const codexHome = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const officialSocketPath = join(codexHome, "app-server-control", "app-server-control.sock");
  if (socketPath) {
    if (!isAbsolute(socketPath)) {
      throw new Error(`${sharedAppServerSocketPathEnv} must be an absolute path.`);
    }
    if (mode === "daemon") {
      throw new Error(
        "Managed daemon mode uses the official socket path and rejects custom sockets.",
      );
    }
    if (resolve(socketPath) === resolve(officialSocketPath)) {
      throw new Error("Socket mode cannot use or remove the official managed daemon socket.");
    }
    return socketPath;
  }
  if (
    platform === "win32" ||
    resolveCodexSharedAppServerRemoteAddress(platform, env) !== "unix://"
  ) {
    return undefined;
  }

  return mode === "daemon" ? officialSocketPath : join(codexHome, "agent-relay", "app-server.sock");
}

function resolveCodexBinary(env: NodeJS.ProcessEnv) {
  return env.CODEX_BIN?.trim() || "codex";
}

function shouldUseWindowsShell(command: string) {
  const extension = extname(command).toLowerCase();
  return extension === "" || windowsShellExtensions.has(extension);
}

function validateSharedAppServerRemoteAddress(address: string) {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error(`${sharedAppServerRemoteEnv} must be unix:// or ws://IP:PORT.`);
  }
  if (address === "unix://") {
    return address;
  }
  if (
    url.protocol !== "ws:" ||
    !url.hostname ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 ||
    !url.port ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${sharedAppServerRemoteEnv} must be unix:// or ws://IP:PORT.`);
  }
  const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (!isLoopback) {
    throw new Error(
      `${sharedAppServerRemoteEnv} only accepts a loopback WebSocket. Use an SSH tunnel or put the loopback listener behind TLS and connect clients with wss://.`,
    );
  }
  return address;
}

function sharedAppServerAuthArgs(remoteAddress: string, env: NodeJS.ProcessEnv) {
  if (!remoteAddress.startsWith("ws://")) {
    return [];
  }
  const token = resolveCodexSharedAppServerAuthToken(env);
  if (!token) {
    return [];
  }
  return [
    "--ws-auth",
    "capability-token",
    "--ws-token-sha256",
    createHash("sha256").update(token).digest("hex"),
  ];
}
