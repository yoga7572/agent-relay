import { describe, expect, it } from "vitest";

import {
  appServerFileMentionsFromPrompt,
  appServerTurnInput,
  promptWithAttachmentReferences,
} from "../src/run-options.js";

describe("app-server file mentions", () => {
  it("sends mobile @file selections as structured app-server mentions", () => {
    const prompt =
      "Review [@app.ts](file://src%2Fapp.ts?kind=file) and [@components](file://src%2Fcomponents?kind=directory).";

    expect(appServerTurnInput(prompt, [], [])).toEqual([
      { type: "text", text: prompt, text_elements: [] },
      { type: "mention", name: "@app.ts", path: "src/app.ts" },
      { type: "mention", name: "@components", path: "src/components" },
    ]);
  });

  it("deduplicates repeated paths and ignores malformed empty mentions", () => {
    expect(
      appServerFileMentionsFromPrompt(
        "[@one](file://src%2Fa.ts?kind=file) [@again](file://src%2Fa.ts?kind=file) [empty](file://?kind=file)",
      ),
    ).toEqual([{ type: "mention", name: "@one", path: "src/a.ts" }]);
  });

  it("maps materialized documents to protocol-supported mentions", () => {
    const path = "/tmp/codex-relay/attachments/files/requirements.pdf";

    const input = appServerTurnInput(
      "Review this document",
      [
        {
          mimeType: "application/pdf",
          name: "requirements.pdf",
          path,
          type: "document",
        },
      ],
      [],
    );

    expect(input).toEqual([
      { type: "text", text: "Review this document", text_elements: [] },
      { type: "mention", name: "requirements.pdf", path },
    ]);
    expect(input.some((item) => ["document", "file", "localFile"].includes(item.type))).toBe(false);
    expect(
      promptWithAttachmentReferences("Review this document", [
        {
          mimeType: "application/pdf",
          name: "requirements.pdf",
          path,
          type: "document",
        },
      ]),
    ).toContain("Attached document 1 (requirements.pdf)");
  });
});
