import { execFileSync } from "node:child_process";

export type RunLaunchctl = (
  command: string,
  args: string[],
  options: { stdio: "ignore" },
) => unknown;

export type ClearLegacyCodexDesktopOverrideOptions = {
  platform?: NodeJS.Platform;
  runLaunchctl?: RunLaunchctl;
};

/**
 * Remove the unsupported Desktop binary override left by older Agent Relay
 * builds. This never changes the official local-daemon preference.
 */
export function clearLegacyCodexDesktopOverride(
  options: ClearLegacyCodexDesktopOverrideOptions = {},
) {
  if ((options.platform ?? process.platform) !== "darwin") {
    return false;
  }

  try {
    (options.runLaunchctl ?? execFileSync)("launchctl", ["unsetenv", "CODEX_CLI_PATH"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    // A non-GUI shell may not have a launchctl environment to update.
    return false;
  }
}
