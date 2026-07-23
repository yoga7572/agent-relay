import { describe, expect, it } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  CodexModelSchema,
  FileAttachmentUploadResponseSchema,
  KnownReasoningEffortSchema,
  PromptAttachmentSchema,
  ReasoningEffortSchema,
  WORKSPACE_PREVIEW_OPEN_PROTOCOL,
  apiPaths,
  createOpenApiDocument,
  promptMarkdownWithSkills,
  WorkspacePreviewNavigationRequestSchema,
} from "../src/api-schema.js";
import * as apiSchema from "../src/api-schema.js";

const githubSkill = {
  name: "github",
  path: join(homedir(), ".codex/plugins/cache/openai-curated/github/skills/github/SKILL.md"),
};

const documentsSkill = {
  name: "documents",
  path: join(
    homedir(),
    ".codex/plugins/cache/openai-primary-runtime/documents/skills/documents/SKILL.md",
  ),
};

describe("Codex model reasoning schemas", () => {
  it.each(["max", "ultra"] as const)("accepts the %s reasoning effort", (effort) => {
    expect(ReasoningEffortSchema.parse(effort)).toBe(effort);
  });

  it("preserves future reasoning efforts without treating them as legacy SDK values", () => {
    expect(ReasoningEffortSchema.parse("beyond-ultra")).toBe("beyond-ultra");
    expect(KnownReasoningEffortSchema.safeParse("beyond-ultra").success).toBe(false);
  });

  it("preserves detailed reasoning effort metadata", () => {
    expect(
      CodexModelSchema.parse({
        id: "gpt-5.6-sol",
        model: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: ["low", "max", "ultra"],
        reasoningEffortOptions: [
          { reasoningEffort: "low", description: "Fast responses" },
          { reasoningEffort: "max", description: "Maximum reasoning depth" },
          {
            reasoningEffort: "ultra",
            description: "Maximum reasoning with automatic task delegation",
          },
        ],
      }),
    ).toMatchObject({
      supportedReasoningEfforts: ["low", "max", "ultra"],
      reasoningEffortOptions: [
        { reasoningEffort: "low", description: "Fast responses" },
        { reasoningEffort: "max", description: "Maximum reasoning depth" },
        {
          reasoningEffort: "ultra",
          description: "Maximum reasoning with automatic task delegation",
        },
      ],
    });
  });

  it("declares every reasoning effort used by OpenAPI thread references", () => {
    expect(createOpenApiDocument().components.schemas.ReasoningEffort).toEqual({
      type: "string",
      minLength: 1,
    });
  });
});

describe("prompt attachment schemas", () => {
  it("keeps image input compatible and accepts materialized documents additively", () => {
    expect(
      PromptAttachmentSchema.parse({
        mimeType: "image/png",
        path: "/tmp/photo.png",
        type: "image",
      }),
    ).toMatchObject({ type: "image" });
    expect(
      PromptAttachmentSchema.parse({
        mimeType: "application/pdf",
        name: "requirements.pdf",
        path: "/tmp/requirements.pdf",
        type: "document",
      }),
    ).toMatchObject({ type: "document" });
  });

  it("requires document uploads to be materialized on the relay host", () => {
    expect(
      PromptAttachmentSchema.safeParse({
        name: "remote.pdf",
        type: "document",
        url: "https://example.com/remote.pdf",
      }).success,
    ).toBe(false);
    expect(
      FileAttachmentUploadResponseSchema.parse({
        attachments: [
          {
            mimeType: "application/pdf",
            name: "requirements.pdf",
            path: "/tmp/requirements.pdf",
            type: "document",
          },
        ],
      }).attachments[0]?.type,
    ).toBe("document");
  });

  it("publishes both attachment kinds without changing the image discriminator", () => {
    expect(createOpenApiDocument().components.schemas.PromptAttachment).toMatchObject({
      properties: {
        type: { enum: ["image", "document"], type: "string" },
      },
    });
  });
});

describe("promptMarkdownWithSkills", () => {
  it("preserves a skill mention before text", () => {
    expect(
      promptMarkdownWithSkills(`[$github](${githubSkill.path}) summarize this`, [githubSkill]),
    ).toBe(`[$github](${githubSkill.path}) summarize this`);
  });

  it("preserves multiple skill mentions in prompt order", () => {
    expect(
      promptMarkdownWithSkills(
        `[$github](${githubSkill.path}) hello [$documents](${documentsSkill.path})`,
        [githubSkill, documentsSkill],
      ),
    ).toBe(`[$github](${githubSkill.path}) hello [$documents](${documentsSkill.path})`);
  });

  it("converts plain selected skill tokens in place", () => {
    expect(promptMarkdownWithSkills("$github investigate", [githubSkill])).toBe(
      `[$github](${githubSkill.path}) investigate`,
    );
  });

  it("appends selected skills only when the prompt has no inline mention", () => {
    expect(promptMarkdownWithSkills("investigate", [githubSkill])).toBe(
      `investigate [$github](${githubSkill.path})`,
    );
  });
});

describe("WorkspacePreviewNavigationRequestSchema", () => {
  it("accepts a workspace preview markdown open request", () => {
    expect(
      WorkspacePreviewNavigationRequestSchema.parse({
        protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
        tab: "markdown",
        target: {
          name: "README.md",
          path: "README.md",
        },
        workspacePath: "/workspace/project",
      }),
    ).toEqual({
      protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
      tab: "markdown",
      target: {
        name: "README.md",
        path: "README.md",
      },
      workspacePath: "/workspace/project",
    });
  });

  it("rejects markdown open requests without a target", () => {
    expect(() =>
      WorkspacePreviewNavigationRequestSchema.parse({
        protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
        tab: "markdown",
      }),
    ).toThrow(/Invalid input/);
  });

  it("accepts a workspace preview SSH open request", () => {
    expect(
      WorkspacePreviewNavigationRequestSchema.parse({
        protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
        tab: "ssh",
        workspacePath: "/workspace/project",
      }),
    ).toEqual({
      protocol: WORKSPACE_PREVIEW_OPEN_PROTOCOL,
      tab: "ssh",
      workspacePath: "/workspace/project",
    });
  });
});

describe("WorkspaceTailscaleServe schemas", () => {
  it("exposes the workspace Tailscale Serve endpoint path", () => {
    expect(apiPaths.workspaceTailscaleServe).toBe("/v1/workspace/tailscale/serve");
  });

  it("accepts a request containing the workspace preview URL", () => {
    expect(
      apiSchema.WorkspaceTailscaleServeRequestSchema.parse({
        url: "http://100.64.0.11:3000/",
      }),
    ).toEqual({
      url: "http://100.64.0.11:3000/",
    });
  });

  it("accepts a response containing the Serve URL and preview port", () => {
    expect(
      apiSchema.WorkspaceTailscaleServeResponseSchema.parse({
        port: 3000,
        url: "https://device.tailnet.ts.net",
      }),
    ).toEqual({
      port: 3000,
      url: "https://device.tailnet.ts.net",
    });
  });
});

describe("push notification schemas", () => {
  it("exposes the paired-device push notification endpoint", () => {
    expect(apiPaths.pushNotifications).toBe("/v1/notifications/push");
    expect(createOpenApiDocument().paths[apiPaths.pushNotifications]).toMatchObject({
      delete: expect.any(Object),
      get: expect.any(Object),
      put: expect.any(Object),
    });
  });

  it("accepts a generic Expo push registration without chat content", () => {
    expect(
      apiSchema.RegisterPushNotificationRequestSchema.parse({
        expoPushToken: "ExponentPushToken[phone-token]",
        platform: "ios",
        preferences: { actionRequired: true, turnTerminal: false },
      }),
    ).toEqual({
      expoPushToken: "ExponentPushToken[phone-token]",
      platform: "ios",
      preferences: { actionRequired: true, turnTerminal: false },
    });
  });
});

describe("provider doctor schemas", () => {
  it("separates provider realtime from Desktop task sync", () => {
    const report = apiSchema.ProviderDoctorResponseSchema.parse({
      checkedAt: new Date().toISOString(),
      desktopSync: {
        canaryStatus: "verified",
        daemonRunning: true,
        desktopConnected: true,
        legacyOverridePresent: false,
        localDaemonEnabled: true,
        message: "Shared runtime is live.",
        relayConnected: true,
        runtimeMode: "shared_live",
        socketAvailable: true,
        status: "ready",
      },
      ok: true,
      providerRealtime: {
        featureEnabled: false,
        message: "Normal streamed turns remain available.",
        provider: "proxy",
        status: "unavailable",
      },
      providers: [
        { message: "Ready.", provider: "codex", status: "ready" },
        { message: "Ready.", provider: "claude", status: "ready" },
        { message: "Ready.", provider: "cursor", status: "ready" },
      ],
    });

    expect(report.desktopSync?.runtimeMode).toBe("shared_live");
    expect(report.providerRealtime?.provider).toBe("proxy");
    expect(
      createOpenApiDocument().components.schemas.ProviderDoctorResponse.properties,
    ).toMatchObject({
      desktopSync: { $ref: "#/components/schemas/DesktopSyncDoctorCheck" },
      providerRealtime: { $ref: "#/components/schemas/CodexRealtimeDoctorCheck" },
    });
  });
});

describe("stream snapshot protocol schemas", () => {
  it("keeps legacy stream requests valid and accepts protocol v1 additively", () => {
    expect(apiSchema.StreamThreadRunRequestSchema.parse({})).toMatchObject({
      attachments: [],
      skills: [],
    });
    expect(apiSchema.StreamThreadRunRequestSchema.parse({ syncProtocol: 1 })).toMatchObject({
      attachments: [],
      skills: [],
      syncProtocol: 1,
    });
    expect(apiSchema.StreamThreadRunRequestSchema.safeParse({ syncProtocol: 2 }).success).toBe(
      false,
    );
  });

  it("accepts attachment barriers and UTF-16 delta offsets", () => {
    expect(
      apiSchema.StreamThreadRunEventSchema.parse({
        barrierSeq: 12,
        runtimeId: "runtime-1",
        threadId: "thread-1",
        type: "thread.sync.attached",
      }),
    ).toMatchObject({ barrierSeq: 12, runtimeId: "runtime-1" });
    expect(
      apiSchema.StreamThreadRunEventSchema.parse({
        delta: " world",
        messageId: "assistant-1",
        offset: 5,
        threadId: "thread-1",
        type: "thread.message.delta",
      }),
    ).toMatchObject({ offset: 5 });
  });

  it("publishes the capability and protocol fields in OpenAPI", () => {
    const document = createOpenApiDocument();
    const schemas = document.components.schemas;
    expect(schemas.VersionResponse.properties.capabilities.properties).toMatchObject({
      streamSnapshotV1: { type: "boolean" },
    });
    expect(schemas.StreamThreadRunRequest.properties).toMatchObject({
      syncProtocol: { const: 1, type: "integer" },
    });
    expect(schemas.StreamThreadRunEvent.oneOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({ type: { const: "thread.sync.attached" } }),
        }),
      ]),
    );
    expect(document.paths["/v1/threads/{threadId}"].get.responses).toMatchObject({
      "200": expect.any(Object),
      "400": expect.any(Object),
      "404": expect.any(Object),
      "409": expect.any(Object),
      "502": expect.any(Object),
    });
    expect(document.paths["/v1/threads/{threadId}/runs/stream"].post.responses).toMatchObject({
      "200": expect.any(Object),
      "400": expect.any(Object),
      "404": expect.any(Object),
      "409": expect.any(Object),
    });
  });
});

describe("worktree lifecycle schemas", () => {
  it("requires explicit confirmation for removal and exposes remove/prune paths", () => {
    expect(
      apiSchema.RemoveWorkspaceWorktreeRequestSchema.parse({
        confirmed: true,
        path: "/tmp/linked-worktree",
        workspacePath: "/tmp/repository",
      }),
    ).toMatchObject({ confirmed: true, path: "/tmp/linked-worktree" });
    expect(
      apiSchema.RemoveWorkspaceWorktreeRequestSchema.safeParse({
        confirmed: false,
        path: "/tmp/linked-worktree",
      }).success,
    ).toBe(false);
    expect(apiPaths.workspaceWorktreeRemove).toBe("/v1/workspace/worktrees/remove");
    expect(apiPaths.workspaceWorktreesPrune).toBe("/v1/workspace/worktrees/prune");
  });
});
