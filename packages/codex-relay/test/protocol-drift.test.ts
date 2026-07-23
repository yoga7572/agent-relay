import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const packageDir = join(import.meta.dirname, "..");
const protocolDir = join(packageDir, "protocol");
const srcDir = join(packageDir, "src");

/**
 * The Codex app-server protocol used to drift silently under this relay's
 * hand-written types (upstream renamed turn terminal notifications, etc.).
 * These tests turn drift into a loud failure:
 *
 * 1. Every request method the relay sends must exist in the vendored schema.
 * 2. Every notification the relay's core flows depend on must exist too.
 * 3. (live, when `codex` is installed) the installed CLI's schema must still
 *    contain the same methods, so a codex upgrade that breaks the relay
 *    fails here instead of at runtime.
 */

/** Requests the relay sends via CodexAppServerClient. */
const SENT_REQUEST_METHODS = [
  "account/rateLimits/read",
  "model/list",
  "review/start",
  "thread/archive",
  "thread/delete",
  "thread/fork",
  "thread/goal/clear",
  "thread/goal/get",
  "thread/goal/set",
  "thread/list",
  "thread/name/set",
  "thread/read",
  "thread/resume",
  "thread/start",
  "thread/unsubscribe",
  "thread/unarchive",
  "turn/interrupt",
  "turn/start",
  "turn/steer",
] as const;

/** Notifications and server requests the relay's stream pipeline consumes. */
const CONSUMED_SERVER_METHODS = [
  "account/rateLimits/updated",
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/commandExecution/requestApproval",
  "item/completed",
  "item/fileChange/patchUpdated",
  "item/fileChange/requestApproval",
  "item/mcpToolCall/progress",
  "item/permissions/requestApproval",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/started",
  "item/tool/requestUserInput",
  "thread/goal/cleared",
  "thread/goal/updated",
  "thread/settings/updated",
  "thread/status/changed",
  "turn/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "turn/started",
] as const;

type SchemaSets = {
  clientRequests: Set<string>;
  serverMethods: Set<string>;
};

function methodsFromUnionSchema(schema: unknown): Set<string> {
  const out = new Set<string>();
  const variants =
    schema && typeof schema === "object" ? ((schema as Record<string, unknown>).oneOf ?? []) : [];
  for (const variant of Array.isArray(variants) ? variants : []) {
    const method = (variant as { properties?: { method?: { const?: string; enum?: string[] } } })
      .properties?.method;
    if (!method) {
      continue;
    }
    if (typeof method.const === "string") {
      out.add(method.const);
    }
    for (const value of method.enum ?? []) {
      out.add(value);
    }
  }
  return out;
}

async function loadSchemaSets(directory: string): Promise<SchemaSets> {
  const parse = async (name: string) =>
    methodsFromUnionSchema(JSON.parse(await readFile(join(directory, name), "utf8")));
  const [clientRequests, serverNotifications, serverRequests] = await Promise.all([
    parse("ClientRequest.json"),
    parse("ServerNotification.json"),
    parse("ServerRequest.json"),
  ]);
  return {
    clientRequests,
    serverMethods: new Set([...serverNotifications, ...serverRequests]),
  };
}

describe("codex app-server protocol drift", () => {
  it("vendored schema still contains every method the relay sends", async () => {
    const sets = await loadSchemaSets(protocolDir);
    const missing = SENT_REQUEST_METHODS.filter((method) => !sets.clientRequests.has(method));
    expect(missing).toEqual([]);
  });

  it("vendored schema still contains every server method the relay consumes", async () => {
    const sets = await loadSchemaSets(protocolDir);
    const missing = CONSUMED_SERVER_METHODS.filter((method) => !sets.serverMethods.has(method));
    expect(missing).toEqual([]);
  });

  it("the explicit method lists cover what the source actually references", async () => {
    // Guard the guard: if someone adds a new protocol literal to src without
    // extending the lists above, fail here so the drift net keeps its mesh.
    const known = new Set<string>([...SENT_REQUEST_METHODS, ...CONSUMED_SERVER_METHODS]);
    // Compatibility-only literals: older codex builds emitted these terminal
    // notifications; current builds signal the same states via turn/completed
    // + Turn.status. The relay keeps listeners for older CLIs on purpose.
    const compatibilityOnly = new Set([
      "turn/aborted",
      "turn/cancelled",
      "turn/failed",
      "turn/returned",
    ]);
    const pattern = /"((?:thread|turn|model|item|account)\/[a-zA-Z/_]+)"/g;
    const found = new Set<string>();
    const files = await readdir(srcDir, { recursive: true });
    for (const file of files) {
      if (!file.endsWith(".ts")) {
        continue;
      }
      const text = await readFile(join(srcDir, file), "utf8");
      for (const match of text.matchAll(pattern)) {
        found.add(match[1]);
      }
    }
    const unknown = [...found].filter(
      (method) => !known.has(method) && !compatibilityOnly.has(method),
    );
    expect(unknown).toEqual([]);
  });

  it("the installed codex CLI still speaks the vendored protocol (live)", async () => {
    let schemaDir: string | undefined;
    try {
      schemaDir = await mkdtemp(join(tmpdir(), "codex-protocol-live-"));
      await execFileAsync("codex", ["app-server", "generate-json-schema", "-o", schemaDir], {
        timeout: 30_000,
      });
    } catch {
      // No codex binary (CI) or generator unavailable: vendored checks above
      // still hold the line.
      return;
    }
    try {
      const live = await loadSchemaSets(schemaDir);
      const missingRequests = SENT_REQUEST_METHODS.filter(
        (method) => !live.clientRequests.has(method),
      );
      const missingServer = CONSUMED_SERVER_METHODS.filter(
        (method) => !live.serverMethods.has(method),
      );
      expect(missingRequests).toEqual([]);
      expect(missingServer).toEqual([]);
    } finally {
      await rm(schemaDir, { force: true, recursive: true });
    }
  }, 45_000);
});
