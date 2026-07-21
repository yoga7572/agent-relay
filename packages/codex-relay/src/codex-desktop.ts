import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { codexRelayDataPath } from "./paths.js";

const bundledMacCodexPath = "/Applications/ChatGPT.app/Contents/Resources/codex";
const require = createRequire(import.meta.url);

export function installCodexDesktopIntegration() {
  if (process.platform !== "darwin") {
    return undefined;
  }

  const realCodexPath = resolveDesktopCodexPath();
  const socketDirectory = join(homedir(), ".codex", "agent-relay");
  const socketPath = join(socketDirectory, "app-server.sock");
  const proxyPath = codexRelayDataPath("codex-desktop-proxy");
  mkdirSync(socketDirectory, { mode: 0o700, recursive: true });
  chmodSync(socketDirectory, 0o700);
  mkdirSync(dirname(proxyPath), { recursive: true });
  writeFileSync(proxyPath, renderCodexDesktopProxyScript(realCodexPath, socketPath), {
    mode: 0o755,
  });
  chmodSync(proxyPath, 0o755);

  execFileSync("launchctl", ["setenv", "CODEX_CLI_PATH", proxyPath], { stdio: "ignore" });
  execFileSync("launchctl", ["unsetenv", "CODEX_APP_SERVER_USE_LOCAL_DAEMON"], {
    stdio: "ignore",
  });
  return { codexPath: realCodexPath, socketPath };
}

export function renderCodexDesktopProxyScript(
  realCodexPath: string,
  socketPath: string,
  webSocketModulePath = require.resolve("ws"),
  nodePath = process.execPath,
) {
  return `#!${nodePath}
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const WebSocket = require(${JSON.stringify(webSocketModulePath)});

const args = process.argv.slice(2);
if (!args.includes("app-server")) {
  const child = spawn(${JSON.stringify(realCodexPath)}, args, { stdio: "inherit" });
  child.once("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
} else {
  const socket = new WebSocket(${JSON.stringify(`ws+unix://${socketPath}:/`)}, {
    perMessageDeflate: false,
  });
  const pending = [];
  const input = readline.createInterface({ input: process.stdin, terminal: false });
  input.on("line", (line) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(line);
    else pending.push(line);
  });
  socket.once("open", () => {
    for (const line of pending.splice(0)) socket.send(line);
  });
  socket.on("message", (data) => process.stdout.write(String(data) + "\\n"));
  socket.once("error", (error) => console.error(error.message));
  socket.once("close", (code) => process.exit(code === 1000 ? 0 : 1));
}
`;
}

function resolveDesktopCodexPath() {
  const configuredPath = process.env.CODEX_DESKTOP_BIN?.trim();
  if (configuredPath) {
    return configuredPath;
  }
  if (existsSync(bundledMacCodexPath)) {
    return bundledMacCodexPath;
  }
  return process.env.CODEX_BIN?.trim() || "codex";
}
