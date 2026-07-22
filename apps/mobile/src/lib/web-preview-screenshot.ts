export type WebPreviewScreenshotCapture = {
  sourceUrl: string;
  uri: string;
};

export type WebPreviewScreenshotUpload = {
  mimeType?: string;
  name?: string;
  path?: string;
  url?: string;
};

export type WebPreviewScreenshotAttachment = {
  id: string;
  mimeType: string;
  name: string;
  path: string;
  type: "image";
  uri: string;
  url?: string;
};

export function webPreviewScreenshotCapacity(
  attachments: ReadonlyArray<{ type?: "document" | "image" }>,
  limits: { maxImages: number; maxTotal: number },
) {
  if (attachments.length >= limits.maxTotal) {
    return {
      ok: false as const,
      message: `Attach up to ${limits.maxTotal} items at a time.`,
    };
  }
  const imageCount = attachments.filter((attachment) => attachment.type !== "document").length;
  if (imageCount >= limits.maxImages) {
    return {
      ok: false as const,
      message: `Attach up to ${limits.maxImages} images at a time.`,
    };
  }
  return { ok: true as const };
}

export function webPreviewScreenshotName(sourceUrl: string, capturedAt = new Date()) {
  const host = safeScreenshotHost(sourceUrl);
  const timestamp = capturedAt
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `web-preview-${host}-${timestamp}.png`;
}

export function webPreviewScreenshotAttachment(input: {
  capture: WebPreviewScreenshotCapture;
  capturedAt?: Date;
  id: string;
  upload: WebPreviewScreenshotUpload;
}): WebPreviewScreenshotAttachment {
  const path = input.upload.path?.trim();
  if (!path) {
    throw new Error("Screenshot upload did not return an attachment path.");
  }
  const name =
    input.upload.name?.trim() ||
    webPreviewScreenshotName(input.capture.sourceUrl, input.capturedAt);
  return {
    id: input.id,
    mimeType: input.upload.mimeType?.trim() || "image/png",
    name,
    path,
    type: "image",
    uri: input.capture.uri,
    ...(input.upload.url ? { url: input.upload.url } : {}),
  };
}

function safeScreenshotHost(sourceUrl: string) {
  try {
    const host = new URL(sourceUrl).hostname;
    return sanitizeNamePart(host) || "preview";
  } catch {
    return "preview";
  }
}

function sanitizeNamePart(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}
