import { describe, expect, it } from "vitest";

import {
  webPreviewScreenshotAttachment,
  webPreviewScreenshotCapacity,
  webPreviewScreenshotName,
} from "../../../apps/mobile/src/lib/web-preview-screenshot.js";

describe("mobile web preview screenshots", () => {
  it("enforces total and image composer limits before upload", () => {
    expect(
      webPreviewScreenshotCapacity([{ type: "document" }, { type: "image" }, { type: "image" }], {
        maxImages: 2,
        maxTotal: 6,
      }),
    ).toEqual({ ok: false, message: "Attach up to 2 images at a time." });
    expect(
      webPreviewScreenshotCapacity([{ type: "document" }, { type: "document" }], {
        maxImages: 3,
        maxTotal: 2,
      }),
    ).toEqual({ ok: false, message: "Attach up to 2 items at a time." });
  });

  it("allows a screenshot when both composer limits have room", () => {
    expect(
      webPreviewScreenshotCapacity([{ type: "document" }, { type: "image" }], {
        maxImages: 3,
        maxTotal: 6,
      }),
    ).toEqual({ ok: true });
  });

  it("builds a stable PNG name from the preview host", () => {
    expect(
      webPreviewScreenshotName(
        "https://Preview.Example.com:4173/path",
        new Date("2026-07-22T10:11:12.345Z"),
      ),
    ).toBe("web-preview-preview.example.com-20260722T101112Z.png");
  });

  it("creates a composer image only from a completed upload", () => {
    const capture = { sourceUrl: "http://localhost:3000", uri: "file:///tmp/preview.png" };
    expect(() => webPreviewScreenshotAttachment({ capture, id: "capture-1", upload: {} })).toThrow(
      "Screenshot upload did not return an attachment path.",
    );
    expect(
      webPreviewScreenshotAttachment({
        capture,
        capturedAt: new Date("2026-07-22T10:11:12.000Z"),
        id: "capture-2",
        upload: { path: "/attachments/preview.png", url: "/v1/attachments/preview.png" },
      }),
    ).toEqual({
      id: "capture-2",
      mimeType: "image/png",
      name: "web-preview-localhost-20260722T101112Z.png",
      path: "/attachments/preview.png",
      type: "image",
      uri: "file:///tmp/preview.png",
      url: "/v1/attachments/preview.png",
    });
  });
});
