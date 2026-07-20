import type { AgentProviderName } from "codex-relay/api-schema";

const PROVIDER_LABELS: Record<AgentProviderName, string> = {
  codex: "Codex",
  claude: "Claude",
  cursor: "Cursor",
};

const PROVIDER_TINTS: Record<AgentProviderName, string> = {
  codex: "rgba(243, 244, 246, 0.72)",
  claude: "rgba(217, 119, 87, 0.95)",
  cursor: "rgba(139, 92, 246, 0.95)",
};

export function providerFromThreadId(threadId: string): AgentProviderName | undefined {
  const separator = threadId.indexOf(":");
  if (separator <= 0) {
    return undefined;
  }
  const prefix = threadId.slice(0, separator);
  return prefix === "claude" || prefix === "cursor" ? prefix : undefined;
}

export function providerLabel(provider: AgentProviderName): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export function providerTint(provider: AgentProviderName): string {
  return PROVIDER_TINTS[provider] ?? PROVIDER_TINTS.codex;
}
