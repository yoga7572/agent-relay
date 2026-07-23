/** SSE encoding and controller lifecycle helpers for thread run streams. */
import {
  EncryptedPayloadSchema,
  StreamThreadRunEventSchema,
  WorkspaceTerminalOutputResponseSchema,
  type StreamThreadRunEvent,
  type WorkspaceTerminalOutputResponse,
} from "./api-schema.js";
import { relayDebugLog } from "./debug-log.js";
import { encryptForMobile, type SecureSession } from "./secure-transport.js";

export const sseHeartbeatIntervalMs = 15_000;

export function startSseHeartbeat(
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  onClosed?: () => void,
) {
  const heartbeat = setInterval(() => {
    if (!enqueueSseChunk(controller, encoder.encode(": keep-alive\n\n"))) {
      onClosed?.();
    }
  }, sseHeartbeatIntervalMs);
  return () => clearInterval(heartbeat);
}

export function sendSse(
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  secureSession: SecureSessionHandle | undefined,
  event: StreamThreadRunEvent,
) {
  const parsed = StreamThreadRunEventSchema.parse(event);
  const threadId = threadIdFromStreamEvent(parsed);
  relayDebugLog("thread.stream.sse", {
    direction: "server_to_mobile",
    eventType: parsed.type,
    threadId,
    payload: parsed,
  });
  const data = secureSession
    ? EncryptedPayloadSchema.parse(encryptForMobile(secureSession.session, JSON.stringify(parsed)))
    : parsed;
  if (secureSession) {
    void secureSession.persist().catch(() => undefined);
  }
  if (parsed.seq !== undefined) {
    if (!enqueueSseChunk(controller, encoder.encode(`id: ${parsed.seq}\n`))) {
      relayDebugLog("thread.stream.sse.enqueue_failed", {
        eventType: parsed.type,
        stage: "id",
        threadId,
      });
      return;
    }
  }
  if (!enqueueSseChunk(controller, encoder.encode(`event: ${parsed.type}\n`))) {
    relayDebugLog("thread.stream.sse.enqueue_failed", {
      eventType: parsed.type,
      stage: "event",
      threadId,
    });
    return;
  }
  if (!enqueueSseChunk(controller, encoder.encode(`data: ${JSON.stringify(data)}\n\n`))) {
    relayDebugLog("thread.stream.sse.enqueue_failed", {
      eventType: parsed.type,
      stage: "data",
      threadId,
    });
  }
}

export function sendTerminalOutputSse(
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  secureSession: SecureSessionHandle | undefined,
  response: WorkspaceTerminalOutputResponse,
) {
  const parsed = WorkspaceTerminalOutputResponseSchema.parse(response);
  const data = secureSession
    ? EncryptedPayloadSchema.parse(encryptForMobile(secureSession.session, JSON.stringify(parsed)))
    : parsed;
  if (secureSession) {
    void secureSession.persist().catch(() => undefined);
  }
  if (!enqueueSseChunk(controller, encoder.encode("event: output\n"))) {
    return false;
  }
  return enqueueSseChunk(controller, encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
}

export function threadIdFromStreamEvent(event: StreamThreadRunEvent) {
  if ("threadId" in event && typeof event.threadId === "string") {
    return event.threadId;
  }
  if ("thread" in event && event.thread) {
    return event.thread.id;
  }
  return undefined;
}

export function enqueueSseChunk(
  controller: ReadableStreamDefaultController<Uint8Array>,
  chunk: Uint8Array,
) {
  try {
    controller.enqueue(chunk);
    return true;
  } catch (error) {
    if (isClosedStreamControllerError(error)) {
      return false;
    }
    throw error;
  }
}

export function closeSseController(controller: ReadableStreamDefaultController<Uint8Array>) {
  try {
    controller.close();
    return true;
  } catch (error) {
    if (isClosedStreamControllerError(error)) {
      return false;
    }
    throw error;
  }
}

export function closeActiveStreamControllers(
  controllers: Set<ReadableStreamDefaultController<Uint8Array>>,
) {
  for (const controller of controllers) {
    closeSseController(controller);
  }
  controllers.clear();
}

export function isClosedStreamControllerError(error: unknown) {
  return (
    error instanceof TypeError &&
    (error as { code?: string }).code === "ERR_INVALID_STATE" &&
    error.message.includes("Controller is already closed")
  );
}

export type SecureSessionHandle = {
  persist: () => Promise<void>;
  session: SecureSession;
  tokenHash: string;
};
