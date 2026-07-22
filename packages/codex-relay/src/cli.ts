#!/usr/bin/env node

import { Command } from "@commander-js/extra-typings";
import qrcode from "qrcode-terminal";
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { access, mkdir, readFile, rm, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { apiPaths, type ProviderDoctorResponse } from "./api-schema.js";
import { readRunningRelayPid } from "./background-process.js";
import { clearLegacyCodexDesktopOverride } from "./codex-desktop.js";
import { loadCodexProviderEnvironment } from "./codex-provider-env.js";
import {
  disableDesktopSync,
  enableDesktopSync,
  inspectDesktopSync,
  shouldAttachDesktopSync,
  type DesktopSyncReport,
  verifyDesktopSync,
} from "./desktop-sync.js";
import { createTursoPairingSessionStore } from "./pairing-store.js";
import { getConnectUrlGuidance } from "./pairing-url-candidates.js";
import { runProviderDoctor } from "./provider-doctor.js";

import { codexRelayDataPath, codexRelayHome, legacyCodexRelayDataPath } from "./paths.js";

// Fork note: never print "npx codex-relay@latest" here. That resolves to the
// upstream npm package, which lacks this fork's multi-provider features.
const npxCommand = "pnpm --filter codex-relay dev --";
loadCodexProviderEnvironment();

type ServerState = {
  connectUrl?: string;
  connectUrlCandidates?: Array<{ label: string; url: string }>;
  host?: string;
  listenUrl?: string;
  pairingPayload?: string;
  port?: number;
};

type ClearPairingResult = {
  pendingPairingsCleared: number;
  sessionsCleared: number;
};

const program = new Command()
  .name("codex-relay")
  .description("Run and approve the codex-relay local CLI bridge.")
  .option("--bg", "run the Agent Relay server in the background")
  .option("--debug", "write verbose relay diagnostics to debug.log")
  .option(
    "--shared-app-server",
    "use a shared Codex app-server socket so terminal and mobile can share live sessions",
  )
  .option(
    "--codex-desktop",
    "clear legacy Desktop overrides and start Agent Relay in safe private mode",
  )
  .option(
    "--dangerously-auto-approve",
    "automatically approve mobile pairing requests without a local approval command",
  )
  .addHelpText(
    "after",
    `

Examples:
  ${npxCommand}              Start the relay and print a pairing QR
  ${npxCommand} --shared-app-server Share live sessions with a connected terminal
  ${npxCommand} --codex-desktop Clear legacy Desktop overrides and start safely
  ${npxCommand} --bg         Start the relay in the background
  ${npxCommand} qr           Print the current pairing QR
  ${npxCommand} doctor       Check provider CLI readiness
  ${npxCommand} desktop-sync status Inspect Desktop shared-runtime safety
  ${npxCommand} clear        Sign out every paired mobile app
  ${npxCommand} approve CODE Approve a pending mobile pairing request`,
  )
  .action(async (options) => {
    clearLegacyCodexDesktopOverride();
    if (process.env.CODEX_RELAY_APP_SERVER_MODE?.trim().toLowerCase() === "daemon") {
      delete process.env.CODEX_RELAY_APP_SERVER_MODE;
    }
    if (options.debug) {
      process.env.CODEX_RELAY_DEBUG = "1";
    }
    if (options.dangerouslyAutoApprove) {
      process.env.CODEX_RELAY_DANGEROUSLY_AUTO_APPROVE = "1";
    }
    if (options.codexDesktop) {
      process.env.CODEX_RELAY_APP_SERVER_MODE = "stdio";
    } else if (options.sharedAppServer) {
      process.env.CODEX_RELAY_APP_SERVER_MODE = "socket";
    } else if (await shouldAttachDesktopSync()) {
      process.env.CODEX_RELAY_APP_SERVER_MODE = "daemon";
    }

    if (options.bg) {
      await startBackgroundServer();
      return;
    }

    await import("./index.js").catch(handleServerStartError);
  });

program
  .command("qr")
  .description("Print the current pairing QR for an already running server.")
  .action(async () => {
    await printPairingQr();
  });

program
  .command("approve")
  .description("Approve a pending mobile pairing request.")
  .argument("<approval-code>", "approval code shown in the mobile app")
  .action(async (approvalCode) => {
    await approvePairing(approvalCode);
  });

program
  .command("clear")
  .description("Sign out every paired mobile app.")
  .option("--debug", "also delete debug.log")
  .action(async (options, command) => {
    await clearPairings({
      clearDebugLog: Boolean(options.debug || command.optsWithGlobals().debug),
    });
  });

program
  .command("doctor")
  .description("Check Codex, Claude, and Cursor CLI readiness.")
  .option("--json", "print machine-readable JSON")
  .action(async (options) => {
    const report = await runProviderDoctor();
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printProviderDoctor(report);
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
  });

const desktopSync = program
  .command("desktop-sync")
  .description("Manage the opt-in Codex Desktop shared runtime canary.");

desktopSync
  .command("status")
  .description("Inspect Desktop, daemon, provider, and Relay shared-runtime state.")
  .option("--json", "print machine-readable JSON")
  .action(async (options) => {
    printDesktopSyncReport(await inspectDesktopSync(), options.json);
  });

desktopSync
  .command("enable")
  .description("Prepare a compatible daemon and enable Desktop local-daemon mode.")
  .option("--json", "print machine-readable JSON")
  .action(async (options) => {
    await enableDesktopSync();
    const report = await inspectDesktopSync();
    printDesktopSyncReport(report, options.json);
    if (!options.json) {
      console.log(
        "Codex Desktop was not restarted. Restart it manually, then run desktop-sync verify.",
      );
    }
  });

desktopSync
  .command("verify")
  .description("Verify that Desktop and a Relay canary client share the managed daemon.")
  .option("--json", "print machine-readable JSON")
  .action(async (options) => {
    await verifyDesktopSync();
    printDesktopSyncReport(await inspectDesktopSync(), options.json);
  });

desktopSync
  .command("disable")
  .description("Clear shared-runtime flags without stopping the daemon or Codex Desktop.")
  .option("--json", "print machine-readable JSON")
  .action(async (options) => {
    await disableDesktopSync();
    printDesktopSyncReport(await inspectDesktopSync(), options.json);
  });

await program.parseAsync();

function printProviderDoctor(report: ProviderDoctorResponse) {
  console.log("Agent Relay provider doctor");
  for (const provider of report.providers) {
    const marker =
      provider.status === "ready"
        ? "ok"
        : provider.status === "action_required"
          ? "action"
          : "missing";
    const version = provider.version ? ` (${provider.version})` : "";
    console.log(`[${marker}] ${provider.provider}${version}: ${provider.message}`);
    if (provider.action) {
      console.log(`  Fix: ${provider.action}`);
    }
  }
  if (report.codexRemote) {
    const marker =
      report.codexRemote.status === "ready"
        ? "ok"
        : report.codexRemote.status === "action_required"
          ? "action"
          : "missing";
    console.log(`[${marker}] codex-remote: ${report.codexRemote.message}`);
    if (report.codexRemote.action) {
      console.log(`  Fix: ${report.codexRemote.action}`);
    }
  }
  if (report.providerRealtime) {
    printDoctorRow("provider-realtime", report.providerRealtime);
  }
  if (report.desktopSync) {
    printDoctorRow("desktop-sync", report.desktopSync);
  }
}

function printDoctorRow(
  label: string,
  check: { action?: string; message: string; status: "ready" | "action_required" | "unavailable" },
) {
  const marker =
    check.status === "ready" ? "ok" : check.status === "action_required" ? "action" : "missing";
  console.log(`[${marker}] ${label}: ${check.message}`);
  if (check.action) {
    console.log(`  Fix: ${check.action}`);
  }
}

function printDesktopSyncReport(report: DesktopSyncReport, json = false) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Desktop sync: ${report.runtimeMode} (${report.canaryStatus})`);
  console.log(report.message);
  console.log(
    `App=${report.appVersion ?? "missing"} daemon=${report.daemonVersion ?? "stopped"} CLI=${report.cliVersion ?? "missing"}`,
  );
  console.log(
    `Desktop=${report.desktopConnected === true ? "connected" : "not connected"} Relay=${report.relayConnected === true ? "connected" : "not connected"}`,
  );
  if (report.action) {
    console.log(`Next: ${report.action}`);
  }
}

async function startBackgroundServer() {
  const logPath = codexRelayDataPath("server.log");
  const debugLogPath = codexRelayDataPath("debug.log");
  const pidPath = codexRelayDataPath("server.pid");
  await mkdir(dirname(logPath), { recursive: true });

  const existingPid = await readRunningRelayPid(pidPath);
  if (existingPid) {
    console.log(`codex-relay is already running in the background (pid ${existingPid}).`);
    console.log(`Logs: ${logPath}`);
    if (process.env.CODEX_RELAY_DEBUG === "1") {
      console.log(`Debug logs: ${debugLogPath}`);
    }
    console.log(`Print the current pairing QR with: ${npxCommand} qr`);
    return;
  }
  await unlink(pidPath).catch(() => undefined);

  const output = openSync(logPath, "a", 0o600);
  const cliPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [...process.execArgv, cliPath, ...backgroundArgs()], {
    cwd: process.cwd(),
    detached: true,
    env: {
      ...process.env,
      CODEX_RELAY_BACKGROUND: "1",
      CODEX_RELAY_HOME: codexRelayHome(),
      CODEX_RELAY_PID_PATH: pidPath,
    },
    stdio: ["ignore", output, output],
  });
  child.unref();
  closeSync(output);

  const startedPid = await waitForBackgroundPid(child, pidPath);
  if (!startedPid) {
    console.error("codex-relay failed to start in the background.");
    console.error(`Logs: ${logPath}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Started codex-relay in the background (pid ${startedPid}).`);
  console.log(`Logs: ${logPath}`);
  if (process.env.CODEX_RELAY_DEBUG === "1") {
    console.log(`Debug logs: ${debugLogPath}`);
  }
  console.log(`Print the pairing QR later with: ${npxCommand} qr`);
}

function backgroundArgs() {
  return process.argv.slice(2).filter((arg) => arg !== "--bg");
}

async function waitForBackgroundPid(child: ReturnType<typeof spawn>, pidPath: string) {
  let childExited = false;
  child.once("exit", () => {
    childExited = true;
  });

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const pid = await readRunningRelayPid(pidPath);
    if (pid) {
      return pid;
    }
    if (childExited) {
      return undefined;
    }
    await setTimeout(100);
  }

  return undefined;
}

async function approvePairing(rawCode: string | undefined) {
  const approvalCode = normalizeApprovalCode(rawCode ?? "");
  if (!approvalCode) {
    console.error(`Usage: ${npxCommand} approve XXXX-XXXX`);
    process.exitCode = 1;
    return;
  }

  const endpoint = await getApprovalEndpoint();
  const secret = await readApprovalSecret();
  const response = await fetch(`${endpoint}${apiPaths.pairApprove}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-codex-relay-approve-secret": secret,
    },
    body: JSON.stringify({ approvalCode }),
  });
  const payload = await response.json().catch(() => undefined);

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === "object" &&
      "error" in payload &&
      payload.error &&
      typeof payload.error === "object" &&
      "message" in payload.error
        ? String(payload.error.message)
        : `Agent Relay server returned ${response.status}`;
    console.error(message);
    process.exitCode = 1;
    return;
  }

  console.log("Approved Agent Relay pairing request.");
}

async function clearPairings(options: { clearDebugLog: boolean }) {
  const result = await clearPairingsViaServer().catch(async (error) => {
    if (await hasRunningBackgroundServer()) {
      throw error;
    }
    return clearPairingsFromLocalStore();
  });
  const removedDebugLogs = options.clearDebugLog ? await clearDebugLogs() : [];

  console.log(
    `Signed out ${result.sessionsCleared} paired mobile app${
      result.sessionsCleared === 1 ? "" : "s"
    }.`,
  );
  if (result.pendingPairingsCleared > 0) {
    console.log(
      `Removed ${result.pendingPairingsCleared} pending pairing request${
        result.pendingPairingsCleared === 1 ? "" : "s"
      }.`,
    );
  }
  if (options.clearDebugLog) {
    console.log(
      removedDebugLogs.length > 0
        ? `Deleted debug logs: ${removedDebugLogs.join(", ")}`
        : "No debug logs found.",
    );
  }
}

async function clearPairingsViaServer(): Promise<ClearPairingResult> {
  const endpoint = await getApprovalEndpoint();
  const secret = await readApprovalSecret();
  const response = await fetch(`${endpoint}${apiPaths.sessionsClear}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "x-codex-relay-approve-secret": secret,
    },
  });
  const payload = await response.json().catch(() => undefined);

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === "object" &&
      "error" in payload &&
      payload.error &&
      typeof payload.error === "object" &&
      "message" in payload.error
        ? String(payload.error.message)
        : `Agent Relay server returned ${response.status}`;
    throw new Error(message);
  }

  return parseClearPairingResult(payload);
}

async function clearPairingsFromLocalStore(): Promise<ClearPairingResult> {
  const dbPath = await resolveAuthDbPath();
  if (!dbPath) {
    return { pendingPairingsCleared: 0, sessionsCleared: 0 };
  }

  const sessions = await createTursoPairingSessionStore(dbPath);
  return sessions.clearAll();
}

async function resolveAuthDbPath() {
  if (process.env.CODEX_RELAY_AUTH_DB_PATH) {
    return process.env.CODEX_RELAY_AUTH_DB_PATH;
  }

  const primary = codexRelayDataPath("auth.db");
  if (await pathExists(primary)) {
    return primary;
  }

  const legacy = legacyCodexRelayDataPath("auth.db");
  if (await pathExists(legacy)) {
    return legacy;
  }

  return undefined;
}

async function clearDebugLogs() {
  const paths = [
    ...new Set([codexRelayDataPath("debug.log"), legacyCodexRelayDataPath("debug.log")]),
  ];
  const removed: string[] = [];
  for (const path of paths) {
    if (!(await pathExists(path))) {
      continue;
    }
    await rm(path, { force: true });
    removed.push(path);
  }
  return removed;
}

async function hasRunningBackgroundServer() {
  return Boolean(await readRunningRelayPid(codexRelayDataPath("server.pid")));
}

async function pathExists(path: string) {
  return access(path).then(
    () => true,
    () => false,
  );
}

function parseClearPairingResult(payload: unknown): ClearPairingResult {
  if (!payload || typeof payload !== "object") {
    return { pendingPairingsCleared: 0, sessionsCleared: 0 };
  }

  return {
    pendingPairingsCleared:
      "pendingPairingsCleared" in payload ? Number(payload.pendingPairingsCleared) || 0 : 0,
    sessionsCleared: "sessionsCleared" in payload ? Number(payload.sessionsCleared) || 0 : 0,
  };
}

async function printPairingQr() {
  const storedState = await readServerState();
  const state = storedState?.pairingPayload ? storedState : await readServerLogState();
  if (!state?.pairingPayload) {
    console.error("No running Agent Relay server state was found.");
    console.error(`Start the server first with: ${npxCommand}`);
    console.error(`Or run it in the background with: ${npxCommand} --bg`);
    process.exitCode = 1;
    return;
  }

  console.log("");
  qrcode.generate(state.pairingPayload, { small: true });
  console.log("");
  if (state.connectUrl) {
    console.log(`Mobile: ${state.connectUrl}`);
    const guidance = getConnectUrlGuidance(state.connectUrl);
    if (guidance) {
      console.log(`Network: ${guidance}`);
    }
  }
  if (state.connectUrlCandidates && state.connectUrlCandidates.length > 1) {
    console.log(`Candidate addresses: ${state.connectUrlCandidates.length}`);
    for (const candidate of state.connectUrlCandidates.slice(1)) {
      console.log(`  ${candidate.label}: ${candidate.url}`);
    }
  }
  if (state.listenUrl) {
    console.log(`Server: ${state.listenUrl}`);
  }
  console.log("");
  console.log(`Pairing: ${state.pairingPayload}`);
  console.log("");
}

async function handleServerStartError(error: unknown) {
  if (!isDatabaseLockError(error)) {
    throw error;
  }

  const pidPath = codexRelayDataPath("server.pid");
  const logPath = codexRelayDataPath("server.log");
  const existingPid = await readRunningRelayPid(pidPath);
  const storedState = await readServerState();
  const state = storedState?.pairingPayload ? storedState : await readServerLogState();

  console.error("Agent Relay is already using its local pairing database.");
  console.error("");
  if (existingPid) {
    console.error(`A background server appears to be running (pid ${existingPid}).`);
    console.error("Use the existing server instead of starting a second one:");
    console.error(`  ${npxCommand} qr`);
    console.error("");
    console.error("To stop the background server:");
    console.error(`  kill -TERM ${existingPid}`);
    console.error("");
    console.error(`Logs: ${logPath}`);
  } else {
    console.error("Another Agent Relay process is already running or exited without cleanup.");
    if (state?.pairingPayload) {
      console.error("Use the existing server instead of starting a second one:");
      console.error(`  ${npxCommand} qr`);
      console.error("");
    }
    console.error("Find it with:");
    console.error(
      `  lsof -nP ${codexRelayDataPath("auth.db")} ${codexRelayDataPath("auth.db-wal")}`,
    );
    console.error("  lsof -nP -iTCP:8787 -sTCP:LISTEN");
    console.error("");
    console.error("Then stop that process with:");
    console.error("  kill -TERM <pid>");
  }
  console.error("");
  console.error("If you wanted a persistent server, start it once with:");
  console.error(`  ${npxCommand} --bg`);
  process.exitCode = 1;
}

async function readApprovalSecret() {
  if (process.env.CODEX_RELAY_APPROVAL_SECRET) {
    return process.env.CODEX_RELAY_APPROVAL_SECRET;
  }

  return (await readRelayDataFile("approval-secret")).trim();
}

async function getApprovalEndpoint() {
  const state = await readServerState();
  const port = process.env.PORT ? Number(process.env.PORT) : (state?.port ?? 8787);
  const host = process.env.HOST ?? state?.host ?? "127.0.0.1";
  const connectHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${connectHost}:${port}`;
}

async function readServerState(): Promise<ServerState | undefined> {
  const state = await readRelayDataFile("server-state.json")
    .then(
      (value) =>
        JSON.parse(value) as {
          connectUrl?: unknown;
          connectUrlCandidates?: unknown;
          host?: unknown;
          listenUrl?: unknown;
          pairingPayload?: unknown;
          port?: unknown;
        },
    )
    .catch(() => undefined);
  if (!state) {
    return undefined;
  }

  return {
    connectUrl: typeof state.connectUrl === "string" ? state.connectUrl : undefined,
    connectUrlCandidates: parseConnectUrlCandidates(state.connectUrlCandidates),
    host: typeof state.host === "string" ? state.host : undefined,
    listenUrl: typeof state.listenUrl === "string" ? state.listenUrl : undefined,
    pairingPayload: typeof state.pairingPayload === "string" ? state.pairingPayload : undefined,
    port: typeof state.port === "number" ? state.port : undefined,
  };
}

async function readServerLogState(): Promise<ServerState | undefined> {
  const log = await readRelayDataFile("server.log").catch(() => undefined);
  if (!log) {
    return undefined;
  }

  const connectUrl = lastLogValue(log, "Mobile");
  const listenUrl = lastLogValue(log, "Server");
  const pairingPayload = lastLogValue(log, "Pairing");
  return pairingPayload ? { connectUrl, listenUrl, pairingPayload } : undefined;
}

async function readRelayDataFile(fileName: string) {
  const primary = await readFile(codexRelayDataPath(fileName), "utf8").catch(() => undefined);
  if (primary !== undefined) {
    return primary;
  }
  return readFile(legacyCodexRelayDataPath(fileName), "utf8");
}

function lastLogValue(log: string, label: string) {
  const pattern = new RegExp(`${label}:\\s*(\\S+)`, "g");
  let value: string | undefined;
  for (const match of log.matchAll(pattern)) {
    value = match[1];
  }
  return value;
}

function parseConnectUrlCandidates(value: unknown) {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value
    .map((candidate) => {
      if (!candidate || typeof candidate !== "object") {
        return undefined;
      }
      const label = "label" in candidate ? candidate.label : undefined;
      const url = "url" in candidate ? candidate.url : undefined;
      return typeof label === "string" && typeof url === "string" ? { label, url } : undefined;
    })
    .filter((candidate): candidate is { label: string; url: string } => Boolean(candidate));
}

function isDatabaseLockError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("failed to open database") && message.includes("Locking error");
}

function normalizeApprovalCode(value: string) {
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replaceAll("O", "0")
    .replaceAll("I", "1");
  return normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
}
