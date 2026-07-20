const pairingRecoveryError =
  /(?:\b401\b|\b403\b|\b410\b|unauthorized|not authenticated|pair this device|invalid encrypted payload|decrypt)/i;

export function pairingRecoveryToastMessage(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!pairingRecoveryError.test(message)) {
    return undefined;
  }
  return "The paired connection is no longer valid. Open Settings and pair this device again.";
}
