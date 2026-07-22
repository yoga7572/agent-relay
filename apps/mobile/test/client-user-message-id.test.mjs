import { createClientUserMessageId } from "../src/lib/client-user-message-id.ts";

describe("mobile client user message id", () => {
  it("creates an RFC 4122 version 4 id from the supplied random bytes", () => {
    const id = createClientUserMessageId((bytes) => {
      bytes.forEach((_, index) => {
        bytes[index] = index;
      });
    });

    expect(id).toBe("00010203-0405-4607-8809-0a0b0c0d0e0f");
  });

  it("returns the same id when one submission reuses the generated value", () => {
    const clientUserMessageId = createClientUserMessageId((bytes) => bytes.fill(7));
    const requests = [
      { clientUserMessageId, prompt: "hello" },
      { clientUserMessageId, prompt: "hello" },
    ];

    expect(new Set(requests.map((request) => request.clientUserMessageId))).toEqual(
      new Set([clientUserMessageId]),
    );
  });
});
