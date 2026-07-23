import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/debug-log.js", () => ({
  relayDebugLog: vi.fn<(event: string, fields?: Record<string, unknown>) => void>(),
}));

import { CodexAppServerClient } from "../src/app-server.js";
import { relayDebugLog } from "../src/debug-log.js";

type JsonRpcRequest = {
  id?: number;
  method: string;
};

type SharedSocketServer = {
  close: () => Promise<void>;
  connections: WebSocket[];
  requests: JsonRpcRequest[];
};

const socketTempRoot = process.platform === "darwin" ? "/tmp" : tmpdir();

describe("CodexAppServerClient shared socket mode", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("reconnects after its shared socket resets without starting another app-server", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "codex-relay-app-server-"));
    const socketPath = join(codexHome, "agent-relay", "app-server.sock");
    const server = await startSharedSocketServer(socketPath);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "socket");
    const startSharedServer = vi.fn<() => Promise<never>>(async () => {
      throw new Error("Expected the client to attach to the existing shared app-server.");
    });
    const client = new CodexAppServerClient({ startSharedServer });

    try {
      await client.initialize();
      expect(server.connections).toHaveLength(1);
      await vi.waitFor(() =>
        expect(server.requests.slice(0, 2).map((request) => request.method)).toEqual([
          "initialize",
          "initialized",
        ]),
      );
      expect(startSharedServer).not.toHaveBeenCalled();
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.connected", {
        ownership: "attached",
        socketPath,
      });
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.attached", {
        ownership: "attached",
        socketPath,
      });

      server.connections[0]?.terminate();

      await vi.waitFor(
        () => {
          expect(server.connections).toHaveLength(2);
        },
        { timeout: 5_000 },
      );
      await expect(client.listModels()).resolves.toEqual([]);
      expect(server.requests.filter((request) => request.method === "initialize")).toHaveLength(2);
      await vi.waitFor(() =>
        expect(server.requests.filter((request) => request.method === "initialized")).toHaveLength(
          2,
        ),
      );
      expect(startSharedServer).not.toHaveBeenCalled();
      expect(relayDebugLog).toHaveBeenCalledWith(
        "app_server.shared_socket.disconnected",
        expect.objectContaining({ ownership: "attached" }),
      );
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.reconnected", {
        ownership: "attached",
        socketPath,
      });
    } finally {
      client.close();
      await server.close();
      await rm(codexHome, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "waits for a slow relay-owned app-server to create its Unix socket",
    async () => {
      const codexHome = await mkdtemp(join(socketTempRoot, "agent-relay-slow-app-server-"));
      const fakeCodexBinary = join(codexHome, "fake-codex");
      await writeFile(
        fakeCodexBinary,
        `#!/usr/bin/env node
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { WebSocketServer } from ${JSON.stringify(import.meta.resolve("ws"))};

await setTimeout(4_000);
const socketPath = join(process.env.CODEX_HOME, "agent-relay", "app-server.sock");
await mkdir(join(process.env.CODEX_HOME, "agent-relay"), { recursive: true });
const server = createServer();
const webSocketServer = new WebSocketServer({ server });
webSocketServer.on("connection", (socket) => {
  socket.on("message", (data) => {
    const request = JSON.parse(String(data));
    socket.send(JSON.stringify({
      id: request.id,
      result: request.method === "model/list" ? { data: [] } : {},
    }));
  });
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(socketPath, () => {
    server.off("error", reject);
    resolve();
  });
});
process.stdin.resume();
`,
      );
      await chmod(fakeCodexBinary, 0o755);
      vi.stubEnv("CODEX_BIN", fakeCodexBinary);
      vi.stubEnv("CODEX_HOME", codexHome);
      vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "socket");
      const client = new CodexAppServerClient();

      try {
        await client.initialize();
        await expect(client.listModels()).resolves.toEqual([]);
      } finally {
        client.close();
        await rm(codexHome, { force: true, recursive: true });
      }
    },
    12_000,
  );

  it("removes a stale socket file before spawning its own shared app-server", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "codex-relay-app-server-"));
    const socketPath = join(codexHome, "agent-relay", "app-server.sock");
    const socketDirectory = dirname(socketPath);
    const officialSocketPath = join(codexHome, "app-server-control", "app-server-control.sock");
    await mkdir(socketDirectory, { recursive: true });
    await mkdir(dirname(officialSocketPath), { recursive: true });
    // Leave a socket file behind with nobody listening, like a crashed server.
    await writeFile(socketPath, "");
    await writeFile(officialSocketPath, "official socket sentinel");
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "socket");

    let server: SharedSocketServer | undefined;
    const startSharedServer = vi.fn<() => Promise<ChildProcessWithoutNullStreams>>(async () => {
      await expect(access(socketDirectory)).resolves.toBeUndefined();
      // The stale file must be gone before the real spawn would bind it.
      await expect(access(socketPath)).rejects.toThrow("ENOENT");
      server = await startSharedSocketServer(socketPath);
      return spawn("sleep", ["30"]) as ChildProcessWithoutNullStreams;
    });
    const client = new CodexAppServerClient({ startSharedServer });

    try {
      await client.initialize();
      expect(startSharedServer).toHaveBeenCalledTimes(1);
      await expect(access(officialSocketPath)).resolves.toBeUndefined();
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.stale_removed", {
        socketPath,
      });
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.connected", {
        ownership: "relay-owned",
        socketPath,
      });
    } finally {
      client.close();
      await server?.close();
      await rm(codexHome, { force: true, recursive: true });
    }
  });

  it("creates a private Unix socket directory with owner-only permissions", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "codex-relay-app-server-"));
    const socketPath = join(codexHome, "agent-relay", "app-server.sock");
    const socketDirectory = dirname(socketPath);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "socket");

    let server: SharedSocketServer | undefined;
    const startSharedServer = vi.fn<() => Promise<ChildProcessWithoutNullStreams>>(async () => {
      const directoryStat = await stat(socketDirectory);
      expect(directoryStat.mode & 0o777).toBe(0o700);
      server = await startSharedSocketServer(socketPath);
      return spawn("sleep", ["30"]) as ChildProcessWithoutNullStreams;
    });
    const client = new CodexAppServerClient({ startSharedServer });

    try {
      await client.initialize();
      expect(startSharedServer).toHaveBeenCalledOnce();
    } finally {
      client.close();
      await server?.close();
      await rm(codexHome, { force: true, recursive: true });
    }
  });

  it("does not start a missing managed Codex Desktop daemon", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "codex-relay-app-server-"));
    const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
    await mkdir(dirname(socketPath), { recursive: true });
    await writeFile(socketPath, "stale official socket marker");
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "daemon");

    const startSharedServer = vi.fn<() => Promise<never>>(async () => {
      throw new Error("Managed mode must not spawn a relay-owned app-server.");
    });
    const client = new CodexAppServerClient({ startSharedServer });

    try {
      await expect(client.initialize()).rejects.toThrow(
        "will not start or restart a Desktop-owned daemon automatically",
      );
      expect(startSharedServer).not.toHaveBeenCalled();
      await expect(access(socketPath)).resolves.toBeUndefined();
    } finally {
      client.close();
      await rm(codexHome, { force: true, recursive: true });
    }
  });

  it("attaches to an existing managed daemon without starting it", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "codex-relay-app-server-"));
    const socketPath = join(codexHome, "app-server-control", "app-server-control.sock");
    const server = await startSharedSocketServer(socketPath);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "daemon");
    const client = new CodexAppServerClient();

    try {
      await client.initialize();
      expect(relayDebugLog).toHaveBeenCalledWith("app_server.shared_socket.attached", {
        ownership: "managed",
        socketPath,
      });
      client.close();

      const secondClient = new CodexAppServerClient();
      try {
        await secondClient.initialize();
        await expect(secondClient.listModels()).resolves.toEqual([]);
      } finally {
        secondClient.close();
      }
    } finally {
      client.close();
      await server.close();
      await rm(codexHome, { force: true, recursive: true });
    }
  });

  it("sends the configured bearer token to a TCP app-server", async () => {
    const token = "0123456789abcdef0123456789abcdef";
    const connections: WebSocket[] = [];
    let authorization: string | undefined;
    const server = createServer();
    const webSocketServer = new WebSocketServer({ server });
    webSocketServer.on("connection", (socket, request) => {
      connections.push(socket);
      authorization = request.headers.authorization;
      socket.on("message", (data) => {
        const rpcRequest = JSON.parse(String(data)) as JsonRpcRequest;
        socket.send(JSON.stringify({ id: rpcRequest.id, result: {} }));
      });
    });
    await listenTcp(server);
    const port = (server.address() as AddressInfo).port;
    vi.stubEnv("CODEX_RELAY_APP_SERVER_MODE", "socket");
    vi.stubEnv("CODEX_RELAY_APP_SERVER_REMOTE", `ws://127.0.0.1:${port}`);
    vi.stubEnv("CODEX_RELAY_APP_SERVER_AUTH_TOKEN", token);
    const startSharedServer = vi.fn<() => Promise<never>>(async () => {
      throw new Error("Expected the client to attach to the existing TCP app-server.");
    });
    const client = new CodexAppServerClient({ startSharedServer });

    try {
      await client.initialize();
      expect(authorization).toBe(`Bearer ${token}`);
      expect(startSharedServer).not.toHaveBeenCalled();
    } finally {
      client.close();
      for (const socket of connections) {
        socket.terminate();
      }
      await closeWebSocketServer(webSocketServer, server);
    }
  });
});

async function startSharedSocketServer(socketPath: string): Promise<SharedSocketServer> {
  await mkdir(dirname(socketPath), { recursive: true });
  const connections: WebSocket[] = [];
  const requests: JsonRpcRequest[] = [];
  const server = createServer();
  const webSocketServer = new WebSocketServer({ server });
  webSocketServer.on("connection", (socket) => {
    connections.push(socket);
    socket.on("message", (data) => {
      const request = JSON.parse(String(data)) as JsonRpcRequest;
      requests.push(request);
      if (request.id === undefined) {
        return;
      }
      socket.send(
        JSON.stringify({
          id: request.id,
          result: request.method === "model/list" ? { data: [] } : {},
        }),
      );
    });
  });
  await listen(server, socketPath);

  return {
    connections,
    requests,
    async close() {
      for (const socket of connections) {
        socket.terminate();
      }
      await new Promise<void>((resolve, reject) => {
        webSocketServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          server.close((serverError) => {
            if (serverError) {
              reject(serverError);
              return;
            }
            resolve();
          });
        });
      });
    },
  };
}

function listen(server: Server, socketPath: string) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function listenTcp(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeWebSocketServer(webSocketServer: WebSocketServer, server: Server) {
  return new Promise<void>((resolve, reject) => {
    webSocketServer.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      server.close((serverError) => {
        if (serverError) {
          reject(serverError);
          return;
        }
        resolve();
      });
    });
  });
}
