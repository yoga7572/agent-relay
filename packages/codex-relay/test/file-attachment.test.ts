import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const originalRelayHome = process.env.CODEX_RELAY_HOME;

let fileAttachmentDirectory: string;
let saveUploadedFileAttachment: (file: File) => Promise<{
  mimeType?: string;
  name: string;
  path: string;
  type: "document";
}>;

beforeAll(async () => {
  process.env.CODEX_RELAY_HOME = await mkdtemp(join(tmpdir(), "codex-relay-file-test-"));
  ({ fileAttachmentDirectory, saveUploadedFileAttachment } =
    await import("../src/message-content.js"));
});

afterAll(() => {
  if (originalRelayHome === undefined) {
    delete process.env.CODEX_RELAY_HOME;
  } else {
    process.env.CODEX_RELAY_HOME = originalRelayHome;
  }
});

describe("uploaded file attachments", () => {
  it("materializes bytes under the relay-owned directory with a safe generated path", async () => {
    const attachment = await saveUploadedFileAttachment(
      new File(["# Notes\n"], "../notes.md", { type: "text/markdown" }),
    );

    expect(attachment).toMatchObject({
      mimeType: "text/markdown",
      name: "notes.md",
      type: "document",
    });
    expect(dirname(attachment.path)).toBe(fileAttachmentDirectory);
    expect(basename(attachment.path)).toMatch(/^\d+-[a-f0-9-]+\.md$/i);
    await expect(readFile(attachment.path, "utf8")).resolves.toBe("# Notes\n");
  });

  it("keeps images on the existing image endpoint and rejects empty files", async () => {
    await expect(
      saveUploadedFileAttachment(new File(["png"], "photo.png", { type: "image/png" })),
    ).rejects.toThrow("image attachment endpoint");
    await expect(
      saveUploadedFileAttachment(new File([], "empty.txt", { type: "text/plain" })),
    ).rejects.toThrow("is empty");
  });
});
