import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  loadCodexProviderEnvironment,
  readActiveCodexProviderConfig,
} from "../src/codex-provider-env.js";

describe("Codex provider environment", () => {
  it("loads only model-provider keys from the Codex environment file", () => {
    const codexHome = fixtureCodexHome(
      `
model_provider = "proxy"

[model_providers.proxy]
base_url = "https://proxy.test"
env_key = "PROXY_KEY"

[model_providers.backup]
env_key = 'BACKUP_KEY'

[unrelated]
env_key = "IGNORED_KEY"
`,
      `
PROXY_KEY="proxy-secret"
export BACKUP_KEY='backup-secret'
IGNORED_KEY=ignored-secret
`,
    );
    const env: NodeJS.ProcessEnv = {};

    const result = loadCodexProviderEnvironment({ codexHome, env });

    expect(result).toEqual({
      configuredKeys: ["PROXY_KEY"],
      loadedKeys: ["PROXY_KEY"],
      missingKeys: [],
    });
    expect(env).toEqual({
      PROXY_KEY: "proxy-secret",
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(readActiveCodexProviderConfig({ codexHome })).toEqual({
      baseUrl: "https://proxy.test",
      envKey: "PROXY_KEY",
      modelProvider: "proxy",
      wireApi: undefined,
    });
  });

  it("preserves inherited values and reports a missing configured key", () => {
    const codexHome = fixtureCodexHome(
      `
model_provider = "missing"

[model_providers.proxy]
env_key = "PROXY_KEY"
[model_providers.missing]
env_key = "MISSING_KEY"
`,
      "PROXY_KEY=file-value\n",
    );
    const env = { PROXY_KEY: "inherited-value" };

    const result = loadCodexProviderEnvironment({ codexHome, env });

    expect(env.PROXY_KEY).toBe("inherited-value");
    expect(result).toEqual({
      configuredKeys: ["MISSING_KEY"],
      loadedKeys: [],
      missingKeys: ["MISSING_KEY"],
    });
  });
});

function fixtureCodexHome(config: string, env: string) {
  const path = mkdtempSync(join(tmpdir(), "agent-relay-codex-env-"));
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "config.toml"), config, "utf8");
  writeFileSync(join(path, ".env"), env, { encoding: "utf8", mode: 0o600 });
  return path;
}
