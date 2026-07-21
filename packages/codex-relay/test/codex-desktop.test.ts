import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { renderCodexDesktopProxyScript } from "../src/codex-desktop.js";

describe("Codex Desktop integration", () => {
  it("proxies desktop app-server stdio to the shared app-server", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-relay-codex-desktop-"));
    const socketPath = join(directory, "app.sock");
    const proxyPath = join(directory, "proxy");
    const server = createServer();
    const webSocketServer = new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    webSocketServer.on("connection", (socket) => {
      socket.once("message", (data) => {
        const request = JSON.parse(String(data));
        socket.send(JSON.stringify({ id: request.id, result: { connected: true } }));
        socket.close(1000);
      });
    });
    await writeFile(proxyPath, renderCodexDesktopProxyScript("/usr/bin/false", socketPath));
    await chmod(proxyPath, 0o755);

    const output = await runProxy(proxyPath, ["app-server"], '{"id":1,"method":"initialize"}\n');

    expect(output).toBe('{"id":1,"result":{"connected":true}}\n');
    webSocketServer.close();
    server.close();
  });

  it("passes non-app-server commands through unchanged", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agent-relay-codex-desktop-"));
    const argumentsPath = join(directory, "arguments.txt");
    const fakeCodexPath = join(directory, "codex");
    const proxyPath = join(directory, "proxy");
    await writeFile(fakeCodexPath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argumentsPath}'\n`);
    await chmod(fakeCodexPath, 0o755);
    await writeFile(proxyPath, renderCodexDesktopProxyScript(fakeCodexPath, "/tmp/app.sock"));
    await chmod(proxyPath, 0o755);

    await runProxy(proxyPath, ["--version"]);

    await expect(readFile(argumentsPath, "utf8")).resolves.toBe("--version\n");
  });
});

function runProxy(path: string, args: string[], input?: string) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(path, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `Proxy exited with ${code}.`));
    });
    child.stdin.end(input);
  });
}
