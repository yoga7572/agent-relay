import { describe, expect, it, vi } from "vitest";

import { clearLegacyCodexDesktopOverride, type RunLaunchctl } from "../src/codex-desktop.js";

describe("Codex Desktop integration", () => {
  it("removes only the unsupported Desktop binary override", () => {
    const runLaunchctl = vi.fn<RunLaunchctl>();

    expect(clearLegacyCodexDesktopOverride({ platform: "darwin", runLaunchctl })).toBe(true);
    expect(runLaunchctl).toHaveBeenCalledOnce();
    expect(runLaunchctl).toHaveBeenCalledWith("launchctl", ["unsetenv", "CODEX_CLI_PATH"], {
      stdio: "ignore",
    });
  });

  it("does not mutate Desktop integration outside macOS", () => {
    const runLaunchctl = vi.fn<RunLaunchctl>();

    expect(clearLegacyCodexDesktopOverride({ platform: "linux", runLaunchctl })).toBe(false);
    expect(runLaunchctl).not.toHaveBeenCalled();
  });

  it("fails open when launchctl is unavailable", () => {
    const runLaunchctl = vi.fn<RunLaunchctl>(() => {
      throw new Error("launchctl unavailable");
    });

    expect(clearLegacyCodexDesktopOverride({ platform: "darwin", runLaunchctl })).toBe(false);
  });
});
