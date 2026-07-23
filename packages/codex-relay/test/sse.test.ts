import { afterEach, describe, expect, it, vi } from "vitest";

import { sseHeartbeatIntervalMs, startSseHeartbeat } from "../src/sse.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("SSE heartbeat", () => {
  it("writes a keep-alive comment every 15 seconds and can be stopped", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(activeController) {
        controller = activeController;
      },
    });
    const reader = stream.getReader();
    const stop = startSseHeartbeat(controller, new TextEncoder());

    const firstHeartbeat = reader.read();
    await vi.advanceTimersByTimeAsync(sseHeartbeatIntervalMs);
    await expect(firstHeartbeat).resolves.toMatchObject({
      done: false,
      value: new TextEncoder().encode(": keep-alive\n\n"),
    });

    stop();
    await vi.advanceTimersByTimeAsync(sseHeartbeatIntervalMs * 2);
    expect(vi.getTimerCount()).toBe(0);
    await reader.cancel();
  });
});
