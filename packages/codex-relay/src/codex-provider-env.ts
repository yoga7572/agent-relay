import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type CodexProviderEnvironmentResult = {
  configuredKeys: string[];
  loadedKeys: string[];
  missingKeys: string[];
};

export type ActiveCodexProviderConfig = {
  baseUrl?: string;
  envKey?: string;
  modelProvider: string;
  wireApi?: string;
};

export function readActiveCodexProviderConfig(
  options: { codexHome?: string; env?: NodeJS.ProcessEnv } = {},
): ActiveCodexProviderConfig | undefined {
  const env = options.env ?? process.env;
  const codexHome = options.codexHome ?? env.CODEX_HOME?.trim() ?? join(homedir(), ".codex");
  const config = readOptionalFile(join(codexHome, "config.toml"));
  const modelProvider = activeModelProvider(config);
  if (!modelProvider) {
    return undefined;
  }
  const fields = providerFields(config, modelProvider);
  return {
    modelProvider,
    baseUrl: fields.get("base_url"),
    envKey: fields.get("env_key"),
    wireApi: fields.get("wire_api"),
  };
}

export function loadCodexProviderEnvironment(
  options: {
    codexHome?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): CodexProviderEnvironmentResult {
  const env = options.env ?? process.env;
  const codexHome = options.codexHome ?? env.CODEX_HOME?.trim() ?? join(homedir(), ".codex");
  const configuredKeys = configuredProviderEnvironmentKeys(
    readOptionalFile(join(codexHome, "config.toml")),
  );
  const values = parseDotEnv(readOptionalFile(join(codexHome, ".env")));
  const loadedKeys: string[] = [];
  const missingKeys: string[] = [];

  for (const key of configuredKeys) {
    if (env[key]) {
      continue;
    }
    const value = values.get(key);
    if (value === undefined || value === "") {
      missingKeys.push(key);
      continue;
    }
    env[key] = value;
    loadedKeys.push(key);
  }

  return { configuredKeys, loadedKeys, missingKeys };
}

function configuredProviderEnvironmentKeys(config: string) {
  const keys = new Set<string>();
  const activeProvider = activeModelProvider(config);
  if (!activeProvider) {
    return [];
  }
  let inModelProvider = false;
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const section = line.startsWith("[") && line.endsWith("]") ? line.slice(1, -1) : undefined;
    if (section) {
      const provider = section.match(/^model_providers\.(.+)$/u)?.[1]?.replace(/^["']|["']$/gu, "");
      inModelProvider = provider === activeProvider;
      continue;
    }
    if (!inModelProvider) {
      continue;
    }
    const key = line.match(/^env_key\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/u)?.[1];
    if (key) {
      keys.add(key);
    }
  }
  return [...keys].sort();
}

function activeModelProvider(config: string) {
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      return undefined;
    }
    const provider = line.match(/^model_provider\s*=\s*["']([^"']+)["']/u)?.[1];
    if (provider) {
      return provider;
    }
  }
  return undefined;
}

function providerFields(config: string, modelProvider: string) {
  const fields = new Map<string, string>();
  let inProvider = false;
  for (const rawLine of config.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const section = line.startsWith("[") && line.endsWith("]") ? line.slice(1, -1) : undefined;
    if (section) {
      const provider = section.match(/^model_providers\.(.+)$/u)?.[1]?.replace(/^["']|["']$/gu, "");
      inProvider = provider === modelProvider;
      continue;
    }
    if (!inProvider) {
      continue;
    }
    const match = line.match(/^([a-z_]+)\s*=\s*["']([^"']*)["']/u);
    if (match?.[1] && match[2] !== undefined) {
      fields.set(match[1], match[2]);
    }
  }
  return fields;
}

function parseDotEnv(source: string) {
  const values = new Map<string, string>();
  for (const rawLine of source.split(/\r?\n/u)) {
    const match = rawLine.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    if (!key || rawValue === undefined) {
      continue;
    }
    values.set(key, dotenvValue(rawValue.trim()));
  }
  return values;
}

function dotenvValue(rawValue: string) {
  if (rawValue.startsWith('"') && rawValue.endsWith('"')) {
    try {
      return JSON.parse(rawValue) as string;
    } catch {
      return rawValue.slice(1, -1);
    }
  }
  if (rawValue.startsWith("'") && rawValue.endsWith("'")) {
    return rawValue.slice(1, -1);
  }
  return rawValue.replace(/\s+#.*$/u, "").trim();
}

function readOptionalFile(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}
