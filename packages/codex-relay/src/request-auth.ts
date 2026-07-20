/**
 * Request-side auth and parsing: pairing bearer tokens, approval codes,
 * secure-session encryption envelopes, and zod-validated request bodies.
 */
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { z } from "zod";

import { EncryptedPayloadSchema } from "./api-schema.js";
import { apiError, errorMessage } from "./http-errors.js";
import type { PairingSessionStore } from "./pairing-store.js";
import {
  decryptFromMobile,
  encryptForMobile,
  type SecureSession,
  type ServerIdentity,
} from "./secure-transport.js";
import type { SecureSessionHandle } from "./sse.js";

export type PairingOptions = {
  approvalSecret?: string;
  approvalTtlMs?: number;
  dangerouslyAutoApprove?: boolean;
  serverIdentity?: ServerIdentity;
  createClientToken: () => string;
  hashClientToken: (token: string) => string;
  sessions: PairingSessionStore;
  tokenTtlMs: number;
  onPaired?: (client: { clientName?: string; tokenCount: number }) => void;
  onPairAttempt?: (client: { remoteAddress?: string }) => void;
  onPairApprovalRequested?: (client: { approvalCode: string; clientName?: string }) => void;
  onPairApproved?: (client: { approvalCode: string; clientName?: string }) => void;
  onPairingsCleared?: (result: { pendingPairingsCleared: number; sessionsCleared: number }) => void;
  onTokenRefreshed?: (client: { clientName?: string; tokenCount: number }) => void;
};

export function parseBearerToken(value: string | undefined) {
  const match = value?.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

export async function pairedClientSessionIdForAuthorization(
  authorization: string | undefined,
  pairing: PairingOptions | undefined,
) {
  if (!pairing) {
    return undefined;
  }
  const token = parseBearerToken(authorization);
  if (!token) {
    return undefined;
  }
  const session = await pairing.sessions.getValidSession(
    pairing.hashClientToken(token),
    Date.now(),
  );
  return session?.clientSessionId;
}

export function defaultPushNotificationPreferences() {
  return { actionRequired: false, turnTerminal: false };
}

export function normalizeApprovalCode(value: string) {
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replaceAll("O", "0")
    .replaceAll("I", "1");
  return normalized.length === 8 ? `${normalized.slice(0, 4)}-${normalized.slice(4)}` : normalized;
}

export function normalizeClientSessionId(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

export async function validateThreadWorkspacePath(
  rootPath: string,
  requestedPath: string | undefined,
) {
  const resolved = resolve(requestedPath ?? rootPath);

  try {
    const workspaceStat = await stat(resolved);
    if (!workspaceStat.isDirectory()) {
      return { success: false as const, error: "New chat workspace must be a directory." };
    }
  } catch (error) {
    return { success: false as const, error: errorMessage(error) };
  }

  return { success: true as const, path: resolved };
}

export async function createApprovalCode(sessions: PairingSessionStore) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = normalizeApprovalCode(crypto.randomUUID().replace(/-/g, "").slice(0, 8));
    if (!(await sessions.getPendingPairing(code, Date.now()))) {
      return code;
    }
  }

  throw new Error("Unable to allocate a pairing approval code.");
}

export async function getValidClientSession(pairing: PairingOptions, token: string) {
  return pairing.sessions.getValidSession(pairing.hashClientToken(token), Date.now());
}

export function externalRequestOrigin(
  requestUrl: string,
  header: (name: string) => string | undefined,
) {
  const request = new URL(requestUrl);
  const forwardedProto = header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = header("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || header("host");
  const protocol = forwardedProto || request.protocol.replace(":", "");

  if (host) {
    return `${protocol}://${host}`;
  }

  return request.origin;
}

export async function parseRequestJson<T extends z.ZodType>(
  c: { req: { header: (name: string) => string | undefined; raw: Request } },
  pairing: PairingOptions | undefined,
  secureSessionsByTokenHash: Map<string, SecureSession>,
  schema: T,
) {
  let payload: unknown;
  try {
    payload = await c.req.raw.json();
  } catch {
    payload = {};
  }

  const secureSession = getSecureSessionForRequest(c, pairing, secureSessionsByTokenHash);
  if (secureSession) {
    const envelope = EncryptedPayloadSchema.safeParse(payload);
    if (!envelope.success) {
      return schema.safeParse({ __invalidEncryptedPayload: true });
    }

    try {
      payload = JSON.parse(decryptFromMobile(secureSession.session, envelope.data));
      await secureSession.persist();
    } catch {
      payload = { __invalidEncryptedPayload: true };
    }
  }

  return schema.safeParse(payload);
}

export async function parsePlainJson<T extends z.ZodType>(request: Request, schema: T) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    payload = {};
  }

  return schema.safeParse(payload);
}

export async function secureJson(
  c: {
    json: (payload: unknown, status?: number) => Response;
    req: { header: (name: string) => string | undefined };
  },
  pairing: PairingOptions | undefined,
  secureSessionsByTokenHash: Map<string, SecureSession>,
  payload: unknown,
  status?: number,
) {
  const secureSession = getSecureSessionForRequest(c, pairing, secureSessionsByTokenHash);
  if (!secureSession) {
    return c.json(payload, status);
  }

  const encrypted = EncryptedPayloadSchema.parse(
    encryptForMobile(secureSession.session, JSON.stringify(payload)),
  );
  await secureSession.persist();
  return c.json(encrypted, status);
}

export function getSecureSessionForRequest(
  c: { req: { header: (name: string) => string | undefined } },
  pairing: PairingOptions | undefined,
  secureSessionsByTokenHash: Map<string, SecureSession>,
) {
  const token = parseBearerToken(c.req.header("authorization"));
  if (!token || !pairing) {
    return undefined;
  }

  const tokenHash = pairing.hashClientToken(token);
  const session = secureSessionsByTokenHash.get(tokenHash);
  return session ? createSecureSessionHandle(pairing, tokenHash, session) : undefined;
}

export function createSecureSessionHandle(
  pairing: PairingOptions,
  tokenHash: string,
  session: SecureSession,
): SecureSessionHandle {
  let pendingPersist = Promise.resolve();
  return {
    persist: () => {
      pendingPersist = pendingPersist
        .catch(() => undefined)
        .then(() => pairing.sessions.updateSecureSession(tokenHash, session));
      return pendingPersist;
    },
    session,
    tokenHash,
  };
}
