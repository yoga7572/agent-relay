import { describe, expect, it } from "vitest";

import { pairingRecoveryToastMessage } from "../../../apps/mobile/src/lib/connection-error-toast.js";

describe("mobile connection recovery toast", () => {
  it.each([
    "Pair this device with the Agent Relay server.",
    "Agent Relay server returned 401",
    "Server returned an invalid encrypted payload.",
  ])("asks the user to pair again for session and encryption failures", (error) => {
    expect(pairingRecoveryToastMessage(error)).toContain("pair this device again");
  });

  it("does not turn an ordinary network error into a pairing warning", () => {
    expect(pairingRecoveryToastMessage("Request timed out.")).toBeUndefined();
  });
});
