import { serve } from "@hono/node-server";
import { fromByteArray, toByteArray } from "base64-js";
import { createHash, randomBytes } from "node:crypto";
import { access, chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import qrcode from "qrcode-terminal";

import { createApp } from "./app.js";
import { CodexAppServerClient } from "./app-server.js";
import {
  resolveCodexAppServerMode,
  resolveCodexSharedAppServerRemoteAddress,
  resolveCodexSharedAppServerSocketPath,
} from "./codex-binary.js";
import { isRelayDebugEnabled, relayDebugLog } from "./debug-log.js";
import { readDesktopSyncState, shouldAttachDesktopSync } from "./desktop-sync.js";
import {
  createPairingQrPayload,
  getConnectUrlCandidates,
  getConnectUrlGuidance,
  type ConnectUrlCandidate,
} from "./pairing-url-candidates.js";
import { createTursoPairingSessionStore } from "./pairing-store.js";
import { codexRelayDataPath, legacyCodexRelayDataPath } from "./paths.js";
import { createFileRuntimePreferencesStore } from "./preferences-store.js";
import { createRelayStateStore } from "./relay-state-store.js";
import {
  createServerIdentity,
  createServerIdentityFromPrivateKey,
  type ServerIdentity,
} from "./secure-transport.js";

const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? "0.0.0.0";
const clientTokenTtlMs = 7 * 24 * 60 * 60 * 1000;
const dangerouslyAutoApprove = process.env.CODEX_RELAY_DANGEROUSLY_AUTO_APPROVE === "1";
const serverIdentity = await getServerIdentity();
const approvalSecret = await getApprovalSecret();
const hookSecret = await getHookSecret();
await installHookForwarder();
const debugLogPath = isRelayDebugEnabled()
  ? (process.env.CODEX_RELAY_DEBUG_LOG_PATH ?? (await prepareCodexRelayDataPath("debug.log")))
  : undefined;
if (debugLogPath) {
  process.env.CODEX_RELAY_DEBUG_LOG_PATH = debugLogPath;
  relayDebugLog("relay.debug.enabled", { debugLogPath, pid: process.pid });
}
const colors = pc.createColors(!process.env.NO_COLOR && process.env.TERM !== "dumb");
const color = {
  brand: colors.cyan,
  code: colors.yellow,
  command: colors.green,
  event: colors.magenta,
  muted: colors.gray,
  prompt: colors.cyan,
  url: colors.blue,
};
// Fork note: never print "npx codex-relay@latest" here. That resolves to the
// upstream npm package, which lacks this fork's multi-provider features.
const npxCommand = "pnpm --filter codex-relay dev --";

const sessionStore = await createTursoPairingSessionStore(
  process.env.CODEX_RELAY_AUTH_DB_PATH ??
    (await prepareCodexRelayDataPath("auth.db", ["auth.db-shm", "auth.db-wal"])),
);
const preferencesStore = createFileRuntimePreferencesStore(
  process.env.CODEX_RELAY_PREFERENCES_PATH ?? (await prepareCodexRelayDataPath("preferences.json")),
);
const relayStateStore = await createRelayStateStore(
  process.env.CODEX_RELAY_STATE_DB_PATH ??
    (await prepareCodexRelayDataPath("relay-state.db", [
      "relay-state.db-shm",
      "relay-state.db-wal",
    ])),
);
await relayStateStore.pruneEvents();
const requestedAppServerMode = resolveCodexAppServerMode();
let appServerMode = requestedAppServerMode;
let appServerDegradedReason: string | undefined;
let verifiedDesktopSyncFingerprint: string | undefined;
if (requestedAppServerMode === "daemon") {
  try {
    const canAttachDesktopSync = await shouldAttachDesktopSync();
    const desktopSyncState = canAttachDesktopSync ? await readDesktopSyncState() : undefined;
    if (desktopSyncState?.status === "verified") {
      verifiedDesktopSyncFingerprint = desktopSyncState.fingerprint;
    }
  } catch (error) {
    relayDebugLog("app_server.desktop_sync_canary.check_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!verifiedDesktopSyncFingerprint) {
    appServerDegradedReason =
      "Desktop sync canary is not verified for the current App, daemon, provider, and protocol fingerprint.";
    relayDebugLog("app_server.desktop_sync_canary.rejected", {
      requestedMode: requestedAppServerMode,
    });
    process.env.CODEX_RELAY_APP_SERVER_MODE = "stdio";
    appServerMode = "stdio";
  }
}
let appServer = new CodexAppServerClient();
if (appServerMode !== "stdio") {
  try {
    await appServer.initialize();
  } catch (error) {
    appServer.close();
    appServerDegradedReason = error instanceof Error ? error.message : String(error);
    relayDebugLog("app_server.shared_runtime.degraded", {
      message: appServerDegradedReason,
      requestedMode: appServerMode,
    });
    process.env.CODEX_RELAY_APP_SERVER_MODE = "stdio";
    appServerMode = "stdio";
    appServer = new CodexAppServerClient();
  }
}
const syncRuntimeMode = appServerDegradedReason
  ? "degraded"
  : appServerMode === "daemon" && verifiedDesktopSyncFingerprint
    ? "shared_live"
    : "relay_private";
const runtimeId = createHash("sha256")
  .update(
    appServerMode === "daemon" && verifiedDesktopSyncFingerprint
      ? `desktop-shared:${verifiedDesktopSyncFingerprint}`
      : `relay-private:${process.pid}:${Date.now()}:${randomBytes(16).toString("hex")}`,
  )
  .digest("hex");
process.once("SIGINT", () => stopAppServer(130));
process.once("SIGTERM", () => stopAppServer(143));
process.once("exit", () => appServer.close());

let currentServerState: Parameters<typeof writeServerState>[0] | undefined;
appServer.onConnectionStateChange((connected) => {
  if (!currentServerState) return;
  currentServerState = {
    ...currentServerState,
    appServerConnected: connected,
    appServerStateUpdatedAt: new Date().toISOString(),
  };
  void writeServerState(currentServerState);
});

serve(
  {
    fetch: createApp({
      appServer,
      hookSecret,
      pairing: {
        approvalSecret,
        dangerouslyAutoApprove,
        serverIdentity,
        createClientToken: () => randomBytes(32).toString("base64url"),
        hashClientToken,
        sessions: sessionStore,
        tokenTtlMs: clientTokenTtlMs,
        onPaired: ({ clientName, tokenCount }) => {
          const name = clientName ? ` from ${clientName}` : "";
          logRuntimeEvent(
            "Paired",
            `Mobile client connected${name}; ${formatClientCount(tokenCount)} active.`,
          );
        },
        onPairAttempt: ({ remoteAddress }) => {
          logRuntimeEvent(
            "Pairing",
            `Handshake received${remoteAddress ? ` from ${remoteAddress}` : ""}.`,
          );
        },
        onPairApprovalRequested: ({ clientName }) => {
          const name = clientName ? ` from ${clientName}` : "";
          logRuntimeEvent(
            "Approval",
            `Pairing approval requested${name}. Use the code shown in the mobile app to approve locally.`,
          );
        },
        onPairApproved: ({ clientName }) => {
          const name = clientName ? ` for ${clientName}` : "";
          logRuntimeEvent(
            "Approved",
            `Pairing request approved${name}. Waiting for secure session pickup.`,
          );
        },
        onPairingsCleared: ({ pendingPairingsCleared, sessionsCleared }) => {
          logRuntimeEvent(
            "Cleared",
            `Signed out ${sessionsCleared} mobile session${sessionsCleared === 1 ? "" : "s"} and removed ${pendingPairingsCleared} pending pairing request${pendingPairingsCleared === 1 ? "" : "s"}.`,
          );
        },
        onTokenRefreshed: ({ clientName, tokenCount }) => {
          const name = clientName ? ` for ${clientName}` : "";
          logRuntimeEvent(
            "Refreshed",
            `Mobile session rotated${name}; ${formatClientCount(tokenCount)} active.`,
          );
        },
      },
      preferences: preferencesStore,
      relayStateStore,
      runtimeId,
      syncRuntimeMode,
    }).fetch,
    hostname,
    port,
  },
  (info) => {
    const listenUrl = `http://${info.address}:${info.port}`;
    const connectUrlCandidates = getConnectUrlCandidates({ listenUrl, port: info.port });
    const connectUrl = connectUrlCandidates[0]?.url ?? listenUrl;
    const connectUrls = connectUrlCandidates.map((candidate) => candidate.url);
    const pairingPayload = createPairingQrPayload({
      serverPublicKey: serverIdentity.publicKey,
      serverUrls: connectUrls.length > 0 ? connectUrls : [connectUrl],
    });

    currentServerState = {
      appServerConnected: appServer.isConnected(),
      appServerDegradedReason,
      appServerMode,
      appServerSocketPath:
        appServerMode === "daemon" ? resolveCodexSharedAppServerSocketPath() : undefined,
      appServerStateUpdatedAt: new Date().toISOString(),
      runtimeId,
      syncRuntimeMode,
      connectUrl,
      connectUrlCandidates,
      host: hostname,
      listenUrl,
      pairingPayload,
      pid: process.pid,
      port: info.port,
    };
    void writeServerState(currentServerState);
    void writeBackgroundPid();
    if (debugLogPath) {
      logRuntimeEvent("Debug", `Writing diagnostics to ${debugLogPath}`);
      relayDebugLog("relay.started", {
        connectUrl,
        connectUrlCandidates,
        listenUrl,
        port: info.port,
        workspacePath: process.env.CODEX_RELAY_WORKSPACE_PATH ?? process.cwd(),
      });
    }
    console.log("");
    qrcode.generate(pairingPayload, { small: true });
    console.log(
      formatStartupInstructions({
        connectUrl,
        connectUrlCandidates,
        dangerouslyAutoApprove,
        listenUrl,
        pairingPayload,
        port: info.port,
        sharedAppServerRemoteAddress:
          appServerMode === "stdio"
            ? undefined
            : resolveCodexSharedAppServerSocketPath()
              ? `unix://${resolveCodexSharedAppServerSocketPath()}`
              : resolveCodexSharedAppServerRemoteAddress(),
      }),
    );
  },
);

function stopAppServer(exitCode: number) {
  appServer.close();
  process.exit(exitCode);
}

function formatStartupInstructions(details: {
  connectUrl: string;
  connectUrlCandidates: ConnectUrlCandidate[];
  dangerouslyAutoApprove: boolean;
  listenUrl: string;
  pairingPayload: string;
  port: number;
  sharedAppServerRemoteAddress?: string;
}) {
  const lines = [
    `${color.prompt("›")} Scan the QR code above to pair ${color.brand("Agent Relay mobile")}.`,
    "",
    `${color.prompt("›")} Mobile: ${color.url(details.connectUrl)}`,
    ...formatConnectUrlGuidance(details.connectUrl),
    ...formatConnectUrlCandidates(details.connectUrlCandidates),
    `${color.prompt("›")} Server: ${color.muted(details.listenUrl)}`,
    "",
    `${color.prompt("›")} Pairing: ${color.url(details.pairingPayload)}`,
    ...(details.sharedAppServerRemoteAddress
      ? [
          "",
          `${color.prompt("›")} Terminal: ${color.command(`codex resume --remote ${details.sharedAppServerRemoteAddress}`)}`,
          `  ${color.muted("Connect through the shared Codex app-server to follow and steer the same live sessions.")}`,
        ]
      : []),
    "",
    `${color.prompt("›")} Commands`,
    `  ${color.command(npxCommand)}              Start and print a pairing QR`,
    `  ${color.command(`${npxCommand} --bg`)}         Start in the background`,
    `  ${color.command(`${npxCommand} qr`)}           Print this QR again`,
    `  ${color.command(`${npxCommand} approve <code>`)} Approve a device`,
    "",
    details.dangerouslyAutoApprove
      ? `${color.prompt("›")} Pairing requests will be auto-approved.`
      : `${color.prompt("›")} Waiting for pairing requests`,
    details.dangerouslyAutoApprove
      ? `${color.prompt("›")} Disable this for normal use.`
      : `${color.prompt("›")} Approve a device with ${color.command(
          formatApprovalCommand("<code>", details.port),
        )}`,
  ];
  return ["", ...lines, ""].join("\n");
}

function formatConnectUrlGuidance(connectUrl: string) {
  const guidance = getConnectUrlGuidance(connectUrl);
  return guidance ? [`${color.prompt("›")} Network: ${guidance}`] : [];
}

function formatConnectUrlCandidates(candidates: ConnectUrlCandidate[]) {
  if (candidates.length <= 1) {
    return [];
  }

  return [
    `${color.prompt("›")} QR includes ${candidates.length} candidate addresses; the app will use the first reachable one.`,
    ...candidates
      .slice(1)
      .map((candidate) => `  ${color.muted(candidate.label)} ${color.url(candidate.url)}`),
  ];
}

function logRuntimeEvent(label: string, message: string) {
  console.log(`${color.prompt("›")} ${color.event(label.padEnd(8))} ${message}`);
}

function formatClientCount(tokenCount: number) {
  return `${tokenCount} client${tokenCount === 1 ? "" : "s"}`;
}

function hashClientToken(token: string) {
  return createHash("sha256").update(token).digest("base64url");
}

async function getApprovalSecret() {
  if (process.env.CODEX_RELAY_APPROVAL_SECRET) {
    return process.env.CODEX_RELAY_APPROVAL_SECRET;
  }

  const path = await prepareCodexRelayDataPath("approval-secret");
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    const secret = randomBytes(32).toString("base64url");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${secret}\n`, { mode: 0o600 });
    return secret;
  }
}

/**
 * Copy the editor hook forwarder to the relay data directory so hooks.json
 * entries reference a stable path that survives repo moves and reinstalls.
 */
async function installHookForwarder() {
  const source = join(
    fileURLToPath(new URL(".", import.meta.url)),
    "..",
    "scripts",
    "hook-forward.sh",
  );
  const target = codexRelayDataPath("hook-forward.sh");
  try {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
    await chmod(target, 0o755);
  } catch (error) {
    relayDebugLog("relay.hook_forwarder.install_failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Shared secret for local editor hook forwarders (see scripts/hook-forward.sh). */
async function getHookSecret() {
  if (process.env.CODEX_RELAY_HOOK_SECRET) {
    return process.env.CODEX_RELAY_HOOK_SECRET;
  }

  const path = await prepareCodexRelayDataPath("hook-secret");
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    const secret = randomBytes(32).toString("base64url");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${secret}\n`, { mode: 0o600 });
    return secret;
  }
}

async function getServerIdentity(): Promise<ServerIdentity> {
  const path = await prepareCodexRelayDataPath("server-identity-key");
  try {
    return createServerIdentityFromPrivateKey(toByteArray((await readFile(path, "utf8")).trim()));
  } catch {
    const identity = createServerIdentity();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${fromByteArray(identity.privateKey)}\n`, { mode: 0o600 });
    return identity;
  }
}

async function writeServerState(details: {
  appServerConnected: boolean;
  appServerDegradedReason?: string;
  appServerMode: "daemon" | "socket" | "stdio";
  appServerSocketPath?: string;
  appServerStateUpdatedAt: string;
  runtimeId: string;
  syncRuntimeMode: "shared_live" | "desktop_private" | "relay_private" | "degraded";
  connectUrl: string;
  connectUrlCandidates: ConnectUrlCandidate[];
  host: string;
  listenUrl: string;
  pairingPayload: string;
  pid: number;
  port: number;
}) {
  const path = codexRelayDataPath("server-state.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(details)}\n`, { mode: 0o600 });
}

async function prepareCodexRelayDataPath(fileName: string, companionFileNames: string[] = []) {
  const targetPath = codexRelayDataPath(fileName);
  const legacyPath = legacyCodexRelayDataPath(fileName);
  if (targetPath !== legacyPath) {
    await copyLegacyFileIfTargetMissing(legacyPath, targetPath);
    for (const companionFileName of companionFileNames) {
      await copyLegacyFileIfTargetMissing(
        legacyCodexRelayDataPath(companionFileName),
        codexRelayDataPath(companionFileName),
      );
    }
  }
  return targetPath;
}

async function copyLegacyFileIfTargetMissing(legacyPath: string, targetPath: string) {
  await access(targetPath).catch(async () => {
    await mkdir(dirname(targetPath), { recursive: true });
    await copyFile(legacyPath, targetPath).catch(() => undefined);
  });
}

async function writeBackgroundPid() {
  const path = process.env.CODEX_RELAY_PID_PATH;
  if (!path) {
    return;
  }

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${process.pid}\n`, { mode: 0o600 });
}

function formatApprovalCommand(approvalCode: string, activePort: number) {
  return activePort === 8787
    ? `${npxCommand} approve ${approvalCode}`
    : `PORT=${activePort} ${npxCommand} approve ${approvalCode}`;
}
